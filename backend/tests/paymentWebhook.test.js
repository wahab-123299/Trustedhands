const crypto = require('crypto');

jest.mock('../models', () => ({
  Transaction: {
    findOne: jest.fn(),
    findById: jest.fn()
  }
}));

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
        paystackRefundReference: 'THR-refund-123'
      },
      save: jest.fn().mockResolvedValue(true)
    };

    const originalTransaction = {
      _id: 'payment-123',
      type: 'payment',
      paystackReference: 'TH-payment-123'
    };

    Transaction.findOne.mockResolvedValue(refundTransaction);
    Transaction.findById.mockResolvedValue(originalTransaction);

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
      'metadata.paystackRefundReference': 'THR-refund-123'
    });
    expect(refundTransaction.status).toBe('success');
    expect(refundTransaction.save).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});