
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('axios', () => ({
  post: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  send: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../services/escrowService', () => ({
  releaseEscrow: jest.fn()
}));

const axios = require('axios');
const User = require('../models/User');
const ArtisanProfile = require('../models/ArtisanProfile');
const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');
const Milestone = require('../models/Milestone');

const paymentController = require('../controllers/paymentController');

const TEST_DATABASE = 'trustedhand_init_test';

const models = [
  User,
  ArtisanProfile,
  Job,
  Transaction,
  Wallet,
  Milestone
];

let replicaSet;

const originalFrontendUrl = process.env.FRONTEND_URL;
const originalPaystackSecret = process.env.PAYSTACK_SECRET_KEY;

jest.setTimeout(120000);

beforeAll(async () => {
  process.env.FRONTEND_URL = 'https://trustedhand-test.example';
  process.env.PAYSTACK_SECRET_KEY = 'trustedhand-init-test-secret';

  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const uri = replicaSet.getUri(TEST_DATABASE);
  const parsedUri = new URL(uri);
  const databaseName = parsedUri.pathname.replace(/^\/+/, '');

  if (
    !['127.0.0.1', 'localhost'].includes(parsedUri.hostname) ||
    databaseName !== TEST_DATABASE
  ) {
    throw new Error('Refusing to connect to a non-test MongoDB database');
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000
  });

  await Promise.all(models.map(model => model.init()));

  console.log(
    'Isolated initialization test database ready:',
    TEST_DATABASE
  );
});

afterAll(async () => {
  try {
    await mongoose.disconnect().catch(() => {});

    if (replicaSet) {
      await replicaSet.stop().catch(() => {});
    }
  } finally {
    if (originalFrontendUrl === undefined) {
      delete process.env.FRONTEND_URL;
    } else {
      process.env.FRONTEND_URL = originalFrontendUrl;
    }

    if (originalPaystackSecret === undefined) {
      delete process.env.PAYSTACK_SECRET_KEY;
    } else {
      process.env.PAYSTACK_SECRET_KEY = originalPaystackSecret;
    }
  }
}, 120000);

beforeEach(async () => {
  await Promise.all(models.map(model => model.deleteMany({})));
  jest.clearAllMocks();
});

async function createPaymentJob() {
  const customer = await User.create({
    email: 'customer.init@example.com',
    password: 'TestPassword123!',
    role: 'customer',
    fullName: 'Initialization Test Customer',
    phone: '08020000011',
    location: {
      state: 'Lagos',
      city: 'Ikeja'
    }
  });

  const artisan = await User.create({
    email: 'artisan.init@example.com',
    password: 'TestPassword123!',
    role: 'artisan',
    fullName: 'Initialization Test Artisan',
    phone: '08020000012',
    location: {
      state: 'Lagos',
      city: 'Ikeja'
    }
  });

  await ArtisanProfile.create({
    userId: artisan._id,
    profession: 'Plumber',
    experienceYears: '3-5',
    rate: {
      amount: 10000,
      period: 'job'
    }
  });

  const job = await Job.create({
    customerId: customer._id,
    artisanId: artisan._id,
    title: 'Payment initialization test',
    description: 'Testing Paystack payment session initialization',
    category: 'Plumbing',
    location: {
      state: 'Lagos',
      city: 'Ikeja'
    },
    budget: 10000,
    scheduledDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    status: 'pending',
    paymentStatus: 'pending',
    hasMilestones: false
  });

  return { customer, artisan, job };
}

function mockPaystackInitialization() {
  axios.post.mockImplementation(async (_url, payload) => ({
    data: {
      data: {
        authorization_url:
          'https://checkout.paystack.com/exact-test-session',
        access_code: 'exact-test-access-code',
        reference: payload.reference
      }
    }
  }));
}

async function callInitializePayment(scenario) {
  const req = {
    body: {
      jobId: scenario.job._id,
      email: scenario.customer.email
    },
    user: {
      _id: scenario.customer._id,
      email: scenario.customer.email
    }
  };

  const res = {
    json: jest.fn()
  };

  const next = jest.fn();

  await paymentController.initializePayment(req, res, next);

  return { res, next };
}

async function callInitializeWalletDeposit(artisan, amount = 5000) {
  const req = {
    body: { amount },
    user: {
      _id: artisan._id,
      email: artisan.email
    }
  };

  const res = {
    json: jest.fn()
  };

  const next = jest.fn();

  await paymentController.initializeWalletDeposit(req, res, next);

  return { res, next };
}

describe('Real MongoDB payment initialization', () => {

  test('stores the actual Paystack authorization URL and access code', async () => {
    const scenario = await createPaymentJob();
    mockPaystackInitialization();

    const { res, next } = await callInitializePayment(scenario);

    expect(next).not.toHaveBeenCalled();
    expect(axios.post).toHaveBeenCalledTimes(1);

    const responseBody = res.json.mock.calls[0][0];

    expect(responseBody.data.authorization_url).toBe(
      'https://checkout.paystack.com/exact-test-session'
    );

    expect(responseBody.data.access_code).toBe(
      'exact-test-access-code'
    );

    const transaction = await Transaction.findById(
      responseBody.data.transactionId
    );

    expect(transaction).not.toBeNull();
    expect(transaction.paystackReference).toBe(
      responseBody.data.reference
    );
    expect(transaction.authorizationUrl).toBe(
      'https://checkout.paystack.com/exact-test-session'
    );
    expect(transaction.accessCode).toBe('exact-test-access-code');
    expect(transaction.refundReservedKobo).toBe(0);
    expect(transaction.refundedKobo).toBe(0);
    expect(transaction.refundAccountingVersion).toBe(1);
  });




  test('reuses the original Paystack authorization URL without creating another session', async () => {
    const scenario = await createPaymentJob();
    mockPaystackInitialization();

    const firstCall = await callInitializePayment(scenario);

    expect(firstCall.next).not.toHaveBeenCalled();

    const firstResponse = firstCall.res.json.mock.calls[0][0];

    const secondCall = await callInitializePayment(scenario);

    expect(secondCall.next).not.toHaveBeenCalled();
    expect(axios.post).toHaveBeenCalledTimes(1);

    const secondResponse = secondCall.res.json.mock.calls[0][0];

    expect(secondResponse.data.authorization_url).toBe(
      firstResponse.data.authorization_url
    );

    expect(secondResponse.data.access_code).toBe(
      firstResponse.data.access_code
    );

    expect(secondResponse.data.transactionId.toString()).toBe(
      firstResponse.data.transactionId.toString()
    );
  });

  test('stores the actual Paystack wallet deposit session', async () => {
    const scenario = await createPaymentJob();
    mockPaystackInitialization();

    const { res, next } = await callInitializeWalletDeposit(
      scenario.artisan,
      5000
    );

    expect(next).not.toHaveBeenCalled();
    expect(axios.post).toHaveBeenCalledTimes(1);

    const [url, payload] = axios.post.mock.calls[0];

    expect(url).toContain('/transaction/initialize');
    expect(payload.amount).toBe(500000);
    expect(payload.reference).toMatch(/^TH-WD-/);

    const responseBody = res.json.mock.calls[0][0];

    expect(responseBody.success).toBe(true);
    expect(responseBody.data.authorization_url).toBe(
      'https://checkout.paystack.com/exact-test-session'
    );
    expect(responseBody.data.access_code).toBe(
      'exact-test-access-code'
    );

    const transaction = await Transaction.findById(
      responseBody.data.transactionId
    );

    expect(transaction).not.toBeNull();
    expect(transaction.type).toBe('deposit');
    expect(transaction.status).toBe('pending');
    expect(transaction.amount).toBe(5000);
    expect(transaction.paystackReference).toBe(payload.reference);
    expect(transaction.authorizationUrl).toBe(
      'https://checkout.paystack.com/exact-test-session'
    );
    expect(transaction.accessCode).toBe('exact-test-access-code');
  });

  test('rejects incomplete Paystack wallet deposit session details', async () => {
    const scenario = await createPaymentJob();

    axios.post.mockResolvedValue({
      data: {
        data: {
          authorization_url:
            'https://checkout.paystack.com/test-session',
          access_code: 'test-access-code',
          reference: 'WRONG-REFERENCE'
        }
      }
    });

    const { res, next } = await callInitializeWalletDeposit(
      scenario.artisan,
      5000
    );

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);

    const transaction = await Transaction.findOne({
      type: 'deposit',
      payerId: scenario.artisan._id
    });

    expect(transaction).not.toBeNull();
    expect(transaction.paystackReference).toBeUndefined();
    expect(transaction.authorizationUrl).toBeUndefined();
    expect(transaction.accessCode).toBeUndefined();
  });

});
