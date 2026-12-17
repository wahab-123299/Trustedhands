jest.mock('axios', () => ({
  post: jest.fn(),
  get: jest.fn()
}));

jest.mock('../models/Transaction', () => {
  const session = {
    withTransaction: jest.fn(async callback => callback()),
    endSession: jest.fn().mockResolvedValue(undefined)
  };

  return {
    db: {
      startSession: jest.fn().mockResolvedValue(session)
    },
    findById: jest.fn(),
    find: jest.fn(),
    updateOne: jest.fn(),
    findOneAndUpdate: jest.fn()
  };
});

const axios = require('axios');
const Transaction = require('../models/Transaction');
const { processRefund } = require('../services/refundService');

function setupRefundMocks(refund, originalPayment) {
  Transaction.findById
    .mockImplementationOnce(() => ({
      session: jest.fn().mockResolvedValue(refund)
    }))
    .mockImplementationOnce(() => ({
      session: jest.fn().mockResolvedValue(originalPayment)
    }));

  Transaction.updateOne.mockResolvedValue({
    modifiedCount: 1
  });

  const claimedRefund = {
    ...refund,
    status: 'processing',
    paystackRefundReference: `THR-${refund._id}`
  };

  Transaction.findOneAndUpdate
    .mockResolvedValueOnce(claimedRefund)
    .mockResolvedValueOnce(claimedRefund);
}

describe('Refund service', () => {
  const originalSecret = process.env.PAYSTACK_SECRET_KEY;

  beforeEach(() => {
    jest.clearAllMocks();

    Transaction.findById.mockReset();
    Transaction.updateOne.mockReset();
    Transaction.findOneAndUpdate.mockReset();

    axios.post.mockReset();
    axios.get.mockReset();

    process.env.PAYSTACK_SECRET_KEY = 'test-secret-only';
  });

  afterAll(() => {
    if (originalSecret === undefined) {
      delete process.env.PAYSTACK_SECRET_KEY;
    } else {
      process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });

  test('submits a valid refund using a mocked Paystack response', async () => {
    const refund = {
      _id: 'refund-123',
      type: 'refund',
      status: 'pending',
      amount: 100,
      metadata: {
        originalTransactionId: 'payment-123'
      },
      save: jest.fn().mockResolvedValue(true)
    };

    const originalPayment = {
      _id: 'payment-123',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-123',
      refundAccountingVersion: 1,
      refundReservedKobo: 0,
      refundedKobo: 0
    };

    setupRefundMocks(refund, originalPayment);

    axios.post.mockResolvedValue({
      data: {
        status: true,
        data: {
          id: 98765,
          reference: 'THR-refund-123',
          amount: 10000,
          status: 'pending'
        }
      }
    });

    const result = await processRefund('refund-123');

    expect(axios.post).toHaveBeenCalledWith(
      'https://api.paystack.co/refund',
      expect.objectContaining({
        transaction: 'TH-payment-123',
        amount: 10000,
        reference: 'THR-refund-123'
      }),
      expect.any(Object)
    );

    expect(Transaction.findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(result.refundTransactionId).toBe('refund-123');
  });
  test('reconciles an existing processing refund without resubmitting it', async () => {
    const refund = {
      _id: 'refund-recovery',
      type: 'refund',
      status: 'processing',
      amount: 100,
      paystackRefundReference: 'THR-refund-recovery',
      metadata: {
        originalTransactionId: 'payment-recovery',
        paystackRefundReference: 'THR-refund-recovery',
        refundAmountKobo: 10000
      }
    };

    const originalPayment = {
      _id: 'payment-recovery',
      type: 'payment',
      status: 'success',
      amount: 500,
      refundAccountingVersion: 1,
      refundReservedKobo: 10000,
      refundedKobo: 0
    };

    const activeRefund = {
      _id: 'refund-recovery',
      metadata: { refundAmountKobo: 10000 }
    };

    Transaction.findById
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(refund)
      }))
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(originalPayment)
      }));

    Transaction.find.mockReturnValue({
      session: jest.fn().mockResolvedValue([activeRefund])
    });

    axios.get.mockResolvedValue({
      data: {
        data: [{
          id: 789,
          reference: 'THR-refund-recovery',
          amount: 10000,
          status: 'pending'
        }]
      }
    });

    Transaction.findOneAndUpdate.mockResolvedValue({
      ...refund,
      metadata: refund.metadata
    });

    const result = await processRefund('refund-recovery');

    expect(axios.get).toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(result.refundTransactionId).toBe('refund-recovery');
    expect(result.paystackRefund.id).toBe(789);
  });

  test('rejects active refund reservations whose total exceeds the safe integer range', async () => {
    const refund = {
      _id: 'refund-overflow',
      type: 'refund',
      status: 'processing',
      amount: 100,
      paystackRefundReference: 'THR-refund-overflow',
      metadata: {
        originalTransactionId: 'payment-overflow',
        paystackRefundReference: 'THR-refund-overflow',
        refundAmountKobo: 10000
      }
    };

    const originalPayment = {
      _id: 'payment-overflow',
      type: 'payment',
      status: 'success',
      amount: Number.MAX_SAFE_INTEGER / 100,
      refundAccountingVersion: 1,
      refundReservedKobo: Number.MAX_SAFE_INTEGER,
      refundedKobo: 0
    };

    const activeRefunds = [
      {
        _id: 'refund-overflow',
        metadata: { refundAmountKobo: 10000 }
      },
      {
        _id: 'refund-other',
        metadata: { refundAmountKobo: Number.MAX_SAFE_INTEGER }
      }
    ];

    Transaction.findById
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(refund)
      }))
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(originalPayment)
      }));

    Transaction.find.mockReturnValue({
      session: jest.fn().mockResolvedValue(activeRefunds)
    });

    await expect(
      processRefund('refund-overflow')
    ).rejects.toThrow(
      'Active refund reservations exceed the safe accounting range'
    );

    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });
  test('rejects a refund that exceeds the remaining refundable amount', async () => {
    const refund = {
      _id: 'refund-456',
      type: 'refund',
      status: 'pending',
      amount: 100,
      metadata: {
        originalTransactionId: 'payment-456'
      }
    };

    const originalPayment = {
      _id: 'payment-456',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-456',
      refundAccountingVersion: 1,
      refundReservedKobo: 0,
      refundedKobo: 0
    };

    Transaction.findById
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(refund)
      }))
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(originalPayment)
     }));

    Transaction.updateOne.mockResolvedValue({
      modifiedCount: 0
    });
    Transaction.find.mockReturnValue({
      session: jest.fn().mockResolvedValue([])
    });
    await expect(
      processRefund('refund-456')
    ).rejects.toThrow(
      'Refund exceeds the remaining refundable balance or the payment changed'
    );

    expect(axios.post).not.toHaveBeenCalled();
  });
    test('does not mark a refund successful when Paystack rejects it', async () => {
    const refund = {
      _id: 'refund-789',
      type: 'refund',
      status: 'pending',
      amount: 100,
      metadata: {
        originalTransactionId: 'payment-789'
      },
      save: jest.fn().mockResolvedValue(true)
    };

    const originalPayment = {
      _id: 'payment-789',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-789',
      refundAccountingVersion: 1,
      refundReservedKobo: 0,
      refundedKobo: 0
    };

    setupRefundMocks(refund, originalPayment);

    axios.post.mockRejectedValue(new Error('Paystack request failed'));

    await expect(
      processRefund('refund-789')
    ).rejects.toThrow('Paystack request failed');

    expect(Transaction.findOneAndUpdate).toHaveBeenCalledTimes(1);
expect(axios.post).toHaveBeenCalledTimes(1);
  });
    test('retrieves an existing Paystack refund after a duplicate reference response', async () => {
    const refund = {
      _id: 'refund-999',
      type: 'refund',
      status: 'pending',
      amount: 100,
      metadata: {
        originalTransactionId: 'payment-999'
      },
      save: jest.fn().mockResolvedValue(true)
    };

    const originalPayment = {
      _id: 'payment-999',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-999',
      refundAccountingVersion: 1,
      refundReservedKobo: 0,
      refundedKobo: 0
    };

    setupRefundMocks(refund, originalPayment);

    axios.post.mockRejectedValue({
      response: { status: 409 }
    });

    axios.get.mockResolvedValue({
      data: {
        data: [{
          id: 456,
          reference: 'THR-refund-999',
          amount: 10000,
          status: 'pending'
        }]
      }
    });

    const result = await processRefund('refund-999');

    expect(axios.get).toHaveBeenCalled();
    expect(result.paystackRefund.id).toBe(456);
    expect(Transaction.findOneAndUpdate).toHaveBeenCalledTimes(2);
  });
    test('checks Paystack for an existing refund after a network timeout', async () => {
    const refund = {
      _id: 'refund-timeout',
      type: 'refund',
      status: 'pending',
      amount: 100,
      metadata: {
        originalTransactionId: 'payment-timeout'
      },
      save: jest.fn().mockResolvedValue(true)
    };

    const originalPayment = {
      _id: 'payment-timeout',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-timeout',
      refundAccountingVersion: 1,
      refundReservedKobo: 0,
      refundedKobo: 0
    };

    setupRefundMocks(refund, originalPayment);

    axios.post.mockRejectedValue({
      code: 'ECONNABORTED',
      message: 'Request timed out'
    });

    axios.get.mockResolvedValue({
      data: {
        data: [{
          id: 789,
          reference: 'THR-refund-timeout',
          amount: 10000,
          status: 'pending'
        }]
      }
    });

    const result = await processRefund('refund-timeout');

    expect(axios.get).toHaveBeenCalled();
    expect(result.paystackRefund.id).toBe(789);
  });
});

  test('rejects an existing processing refund without a valid reservation', async () => {
    const refund = {
      _id: 'refund-processing',
      type: 'refund',
      status: 'processing',
      amount: 100,
      paystackRefundReference: 'THR-refund-processing',
      metadata: {
        originalTransactionId: 'payment-processing',
        paystackRefundReference: 'THR-refund-processing',
        refundAmountKobo: 10000
      }
    };

    const originalPayment = {
      _id: 'payment-processing',
      type: 'payment',
      status: 'success',
      amount: 500,
      refundAccountingVersion: 1,
      refundReservedKobo: 0,
      refundedKobo: 0
    };

    Transaction.findById
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(refund)
      }))
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(originalPayment)
      }));

    Transaction.find.mockReturnValue({
      session: jest.fn().mockResolvedValue([])
    });
    await expect(
      processRefund('refund-processing')
    ).rejects.toThrow(
      'Existing refund reservation is missing or invalid'
    );

    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });
