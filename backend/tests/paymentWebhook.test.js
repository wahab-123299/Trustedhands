const crypto = require('crypto');

jest.mock('../models', () => {
  const session = {
    withTransaction: jest.fn(async callback => callback()),
    endSession: jest.fn().mockResolvedValue(undefined)
  };

  return {
    Transaction: {
      db: {
        startSession: jest.fn().mockResolvedValue(session)
      },
      findOne: jest.fn(),
      findById: jest.fn(),
      findOneAndUpdate: jest.fn(),
      updateOne: jest.fn()
    }
  };
});

jest.mock('../services/notificationService', () => ({}));
jest.mock('../services/escrowService', () => ({
  releaseEscrow: jest.fn()
}));
jest.mock('axios', () => ({}));

const paymentController = require('../controllers/paymentController');
const { Transaction } = require('../models');

const TEST_SECRET = 'trustedhand-jest-test-secret-only';

const createResponse = () => ({
  status: jest.fn().mockReturnThis(),
  send: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

describe('Paystack webhook signature validation', () => {
  const originalSecret = process.env.PAYSTACK_SECRET_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PAYSTACK_SECRET_KEY = TEST_SECRET;
  });

  afterAll(() => {
    if (originalSecret === undefined) {
      delete process.env.PAYSTACK_SECRET_KEY;
    } else {
      process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });

  test('rejects a missing signature', async () => {
    const req = {
      headers: {},
      body: Buffer.from('{"event":"test.event"}')
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('rejects a malformed signature', async () => {
    const req = {
      headers: { 'x-paystack-signature': 'not-a-valid-signature' },
      body: Buffer.from('{"event":"test.event"}')
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('rejects a request with an invalid signature', async () => {
    const req = {
      headers: { 'x-paystack-signature': 'a'.repeat(128) },
      body: Buffer.from('{"event":"test.event"}')
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('rejects a body that is not a raw Buffer', async () => {
    const req = {
      headers: { 'x-paystack-signature': 'a'.repeat(128) },
      body: { event: 'test.event' }
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('accepts a valid signature for an unhandled test event', async () => {
    const body = Buffer.from(JSON.stringify({
      event: 'test.event',
      data: { reference: 'test-reference' }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ received: true });
  });


  test('processes a confirmed Paystack refund event', async () => {
    const refundTransaction = {
      _id: 'refund-123',
      type: 'refund',
      status: 'processing',
      metadata: {
        originalTransactionId: 'payment-123',
        paystackRefundReference: 'THR-refund-123',
        refundAmountKobo: 10000
      },
      save: jest.fn().mockResolvedValue(true)
    };

    const originalTransaction = {
      _id: 'payment-123',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-123',
      refundAccountingVersion: 1,
      refundReservedKobo: 10000,
      refundedKobo: 0
    };
    Transaction.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(refundTransaction)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalTransaction)
    });

    Transaction.updateOne
      .mockResolvedValueOnce({ modifiedCount: 1 })
      .mockResolvedValueOnce({ modifiedCount: 1 });

    const body = Buffer.from(JSON.stringify({
      event: 'refund.processed',
      data: {
        id: 98765,
        refund_reference: 'THR-refund-123',
        transaction_reference: 'TH-payment-123',
        status: 'processed'
      }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(Transaction.findOne).toHaveBeenCalledWith({
      type: 'refund',
      $or: [
        { paystackRefundReference: 'THR-refund-123' },
        { 'metadata.paystackRefundReference': 'THR-refund-123' }
      ]
    });

    expect(Transaction.updateOne).toHaveBeenCalledTimes(2);

    expect(Transaction.updateOne).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        _id: 'payment-123',
        refundAccountingVersion: 1,
        refundReservedKobo: { $gte: 10000 }
      }),
      {
        $inc: {
          refundReservedKobo: -10000,
          refundedKobo: 10000
        }
      },
      expect.objectContaining({ session: expect.any(Object) })
    );

    expect(Transaction.updateOne).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        _id: 'refund-123',
        type: 'refund',
        status: { $in: ['pending', 'processing'] }
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'success'
        })
      }),
      expect.objectContaining({ session: expect.any(Object) })
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });
  test('rejects a refund webhook when the original payment has insufficient reserved funds', async () => {
    const refundTransaction = {
      _id: 'refund-invalid-123',
      type: 'refund',
      status: 'processing',
      metadata: {
        originalTransactionId: 'payment-invalid-123',
        paystackRefundReference: 'THR-refund-invalid-123',
        refundAmountKobo: 10000
      }
    };

    const originalTransaction = {
      _id: 'payment-invalid-123',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-invalid-123',
      refundAccountingVersion: 1,
      refundReservedKobo: 5000,
      refundedKobo: 0
    };

    Transaction.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(refundTransaction)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalTransaction)
    });

    const body = Buffer.from(JSON.stringify({
      event: 'refund.processed',
      data: {
        id: 98767,
        refund_reference: 'THR-refund-invalid-123',
        transaction_reference: 'TH-payment-invalid-123',
        status: 'processed'
      }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(Transaction.updateOne).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
  test('rejects a refund webhook when the original payment has no accounting version', async () => {
    const refundTransaction = {
      _id: 'refund-no-version-123',
      type: 'refund',
      status: 'processing',
      metadata: {
        originalTransactionId: 'payment-no-version-123',
        paystackRefundReference: 'THR-refund-no-version-123',
        refundAmountKobo: 10000
      }
    };

    const originalTransaction = {
      _id: 'payment-no-version-123',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-no-version-123',
      refundReservedKobo: 10000,
      refundedKobo: 0
    };

    Transaction.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(refundTransaction)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalTransaction)
    });

    const body = Buffer.from(JSON.stringify({
      event: 'refund.processed',
      data: {
        id: 98768,
        refund_reference: 'THR-refund-no-version-123',
        transaction_reference: 'TH-payment-no-version-123',
        status: 'processed'
      }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(Transaction.updateOne).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
  test('rejects a refund webhook when combined reserved and refunded amounts exceed the original payment', async () => {
    const refundTransaction = {
      _id: 'refund-overlimit-123',
      type: 'refund',
      status: 'processing',
      metadata: {
        originalTransactionId: 'payment-overlimit-123',
        paystackRefundReference: 'THR-refund-overlimit-123',
        refundAmountKobo: 10000
      }
    };

    const originalTransaction = {
      _id: 'payment-overlimit-123',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-overlimit-123',
      refundAccountingVersion: 1,
      refundReservedKobo: 45000,
      refundedKobo: 10000
    };

    Transaction.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(refundTransaction)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalTransaction)
    });

    const body = Buffer.from(JSON.stringify({
      event: 'refund.processed',
      data: {
        id: 98769,
        refund_reference: 'THR-refund-overlimit-123',
        transaction_reference: 'TH-payment-overlimit-123',
        status: 'processed'
      }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(Transaction.updateOne).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
  test('releases the refund reservation when Paystack confirms a refund failure', async () => {
    const refundTransaction = {
      _id: 'refund-failed-123',
      type: 'refund',
      status: 'processing',
      metadata: {
        originalTransactionId: 'payment-failed-123',
        paystackRefundReference: 'THR-refund-failed-123',
        refundAmountKobo: 10000
      }
    };

    const originalTransaction = {
      _id: 'payment-failed-123',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-failed-123',
      refundAccountingVersion: 1,
      refundReservedKobo: 10000,
      refundedKobo: 0
    };

    Transaction.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(refundTransaction)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalTransaction)
    });

    Transaction.updateOne
      .mockResolvedValueOnce({ modifiedCount: 1 })
      .mockResolvedValueOnce({ modifiedCount: 1 });

    const body = Buffer.from(JSON.stringify({
      event: 'refund.failed',
      data: {
        id: 98766,
        refund_reference: 'THR-refund-failed-123',
        transaction_reference: 'TH-payment-failed-123',
        status: 'failed',
        failure_reason: 'Paystack refund failed'
      }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    await paymentController.webhook(req, res);

    expect(Transaction.updateOne).toHaveBeenCalledTimes(2);

    expect(Transaction.updateOne).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        _id: 'payment-failed-123',
        refundAccountingVersion: 1,
        refundReservedKobo: { $gte: 10000 }
      }),
      {
        $inc: {
          refundReservedKobo: -10000
        }
      },
      expect.objectContaining({ session: expect.any(Object) })
    );

    expect(Transaction.updateOne).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        _id: 'refund-failed-123',
        type: 'refund',
        status: { $in: ['pending', 'processing'] }
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'failed',
          failureReason: 'Paystack refund failed'
        })
      }),
      expect.objectContaining({ session: expect.any(Object) })
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });
  test('ignores a duplicate successful refund webhook without changing accounting', async () => {
    const refundTransaction = {
      _id: 'refund-123',
      type: 'refund',
      status: 'success',
      metadata: {
        originalTransactionId: 'payment-123',
        paystackRefundReference: 'THR-refund-123',
        refundAmountKobo: 10000
      }
    };

    const originalTransaction = {
      _id: 'payment-123',
      type: 'payment',
      status: 'success',
      amount: 500,
      paystackReference: 'TH-payment-123',
      refundAccountingVersion: 1,
      refundReservedKobo: 0,
      refundedKobo: 10000
    };

    Transaction.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(refundTransaction)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalTransaction)
    });

    const body = Buffer.from(JSON.stringify({
      event: 'refund.processed',
      data: {
        id: 98765,
        refund_reference: 'THR-refund-123',
        transaction_reference: 'TH-payment-123',
        status: 'processed'
      }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    process.env.PAYSTACK_SECRET_KEY = TEST_SECRET;

    await paymentController.webhook(req, res);

    expect(Transaction.updateOne).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
  test('ignores an outdated pending refund webhook when refund is already processing', async () => {
    const refundTransaction = {
      _id: 'refund-processing-123',
      type: 'refund',
      status: 'processing',
      metadata: {
        originalTransactionId: 'payment-123',
        paystackRefundReference: 'THR-refund-processing-123',
        refundAmountKobo: 10000
      }
    };

    Transaction.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(refundTransaction)
    });

    const body = Buffer.from(JSON.stringify({
      event: 'refund.pending',
      data: {
        id: 98766,
        refund_reference: 'THR-refund-processing-123',
        status: 'pending'
      }
    }));

    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(body)
      .digest('hex');

    const req = {
      headers: { 'x-paystack-signature': signature },
      body
    };
    const res = createResponse();

    process.env.PAYSTACK_SECRET_KEY = TEST_SECRET;

    await paymentController.webhook(req, res);

    expect(Transaction.updateOne).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(refundTransaction.status).toBe('processing');
  });
});