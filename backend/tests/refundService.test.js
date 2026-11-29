jest.mock('axios', () => ({
  post: jest.fn(),
  get: jest.fn()
}));

jest.mock('../models/Transaction', () => ({
  findById: jest.fn(),
  find: jest.fn()
}));

const axios = require('axios');
const Transaction = require('../models/Transaction');
const { processRefund } = require('../services/refundService');

describe('Refund service', () => {
  const originalSecret = process.env.PAYSTACK_SECRET_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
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
      paystackReference: 'TH-payment-123'
    };

    Transaction.findById
      .mockResolvedValueOnce(refund)
      .mockResolvedValueOnce(originalPayment);

    Transaction.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([])
    });

    axios.post.mockResolvedValue({
      data: {
        status: true,
        data: {
          id: 98765,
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

    expect(refund.status).toBe('processing');
    expect(refund.save).toHaveBeenCalled();
    expect(result.refundTransactionId).toBe('refund-123');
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
      paystackReference: 'TH-payment-456'
    };

    Transaction.findById
      .mockResolvedValueOnce(refund)
      .mockResolvedValueOnce(originalPayment);

    Transaction.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([
        { amount: 450 }
      ])
    });

    await expect(
      processRefund('refund-456')
    ).rejects.toThrow('Refund exceeds remaining refundable amount');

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
      paystackReference: 'TH-payment-789'
    };

    Transaction.findById
      .mockResolvedValueOnce(refund)
      .mockResolvedValueOnce(originalPayment);

    Transaction.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([])
    });

    axios.post.mockRejectedValue(new Error('Paystack request failed'));

    await expect(
      processRefund('refund-789')
    ).rejects.toThrow('Paystack request failed');

    expect(refund.status).toBe('pending');
    expect(refund.save).not.toHaveBeenCalled();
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
      paystackReference: 'TH-payment-999'
    };

    Transaction.findById
      .mockResolvedValueOnce(refund)
      .mockResolvedValueOnce(originalPayment);

    Transaction.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([])
    });

    axios.post.mockRejectedValue({
      response: { status: 409 }
    });

    axios.get.mockResolvedValue({
      data: {
        data: [{
          id: 456,
          reference: 'THR-refund-999',
          status: 'pending'
        }]
      }
    });

    const result = await processRefund('refund-999');

    expect(axios.get).toHaveBeenCalled();
    expect(result.paystackRefund.id).toBe(456);
    expect(refund.status).toBe('processing');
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
      paystackReference: 'TH-payment-timeout'
    };

    Transaction.findById
      .mockResolvedValueOnce(refund)
      .mockResolvedValueOnce(originalPayment);

    Transaction.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([])
    });

    axios.post.mockRejectedValue({
      code: 'ECONNABORTED',
      message: 'Request timed out'
    });

    axios.get.mockResolvedValue({
      data: {
        data: [{
          id: 789,
          reference: 'THR-refund-timeout',
          status: 'pending'
        }]
      }
    });

    const result = await processRefund('refund-timeout');

    expect(axios.get).toHaveBeenCalled();
    expect(result.paystackRefund.id).toBe(789);
  });
});

