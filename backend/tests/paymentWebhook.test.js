const crypto = require('crypto');

jest.mock('../models', () => ({}));
jest.mock('../services/notificationService', () => ({}));
jest.mock('../services/escrowService', () => ({
  releaseEscrow: jest.fn()
}));
jest.mock('axios', () => ({}));

const paymentController = require('../controllers/paymentController');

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
});
