const mongoose = require('mongoose');
const crypto = require('crypto');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../services/notificationService', () => ({
  send: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../services/escrowService', () => ({
  releaseEscrow: jest.fn()
}));

const User = require('../models/User');
const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');
const Milestone = require('../models/Milestone');
const NotificationService = require('../services/notificationService');
const paymentController = require('../controllers/paymentController');

const TEST_DATABASE = 'trustedhand_payment_test';
const TEST_SECRET = 'trustedhand-payment-integration-test-secret';

const models = [User, Job, Transaction, Wallet, Milestone];

let replicaSet;
const originalSecret = process.env.PAYSTACK_SECRET_KEY;

jest.setTimeout(120000);

beforeAll(async () => {
  process.env.PAYSTACK_SECRET_KEY = TEST_SECRET;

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

  console.log('Isolated payment integration database ready:', TEST_DATABASE);
});

afterAll(async () => {
  try {
    await mongoose.disconnect().catch(() => {});

    if (replicaSet) {
      await replicaSet.stop().catch(() => {});
    }
  } finally {
    if (originalSecret === undefined) {
      delete process.env.PAYSTACK_SECRET_KEY;
    } else {
      process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  }
}, 120000);

beforeEach(async () => {
  await Promise.all(models.map(model => model.deleteMany({})));
  jest.clearAllMocks();
});

async function createFundingScenario({ conflictingMilestone = false } = {}) {
  const [customer, artisan] = await User.create([
    {
      email: 'customer.payment@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Payment Test Customer',
      phone: '08020000001',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'artisan.payment@example.com',
      password: 'TestPassword123!',
      role: 'artisan',
      fullName: 'Payment Test Artisan',
      phone: '08020000002',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  const job = await Job.create({
    customerId: customer._id,
    artisanId: artisan._id,
    title: 'Payment integration test job',
    description: 'Testing customer payment funding',
    category: 'Home Repairs',
    location: { state: 'Lagos', city: 'Ikeja' },
    budget: 10000,
    scheduledDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    status: 'pending',
    paymentStatus: 'pending',
    hasMilestones: true
  });

  const reference = `TH_TEST_${new mongoose.Types.ObjectId().toString()}`;

  const funding = await Transaction.create({
    jobId: job._id,
    payerId: customer._id,
    payeeId: artisan._id,
    amount: 10000,
    type: 'payment',
    status: 'pending',
    paystackReference: reference,
    paymentMethod: 'card',
    currency: 'NGN'
  });

  const milestone = await Milestone.create({
    jobId: job._id,
    createdBy: customer._id,
    title: 'Payment test milestone',
    amount: 10000,
    platformFee: 1000,
    artisanAmount: 9000,
    fundingTransactionId: conflictingMilestone
      ? new mongoose.Types.ObjectId()
      : null,
    status: 'pending',
    order: 1
  });

  return {
    customer,
    artisan,
    job,
    funding,
    milestone,
    reference
  };
}

async function sendChargeSuccess(reference, amount = 1000000) {
  const body = Buffer.from(JSON.stringify({
    event: 'charge.success',
    data: {
      reference,
      amount,
      currency: 'NGN',
      status: 'success',
      id: 987654321,
      channel: 'card',
      paid_at: new Date().toISOString()
    }
  }));

  const signature = crypto
    .createHmac('sha512', TEST_SECRET)
    .update(body)
    .digest('hex');

  const req = {
    headers: {
      'x-paystack-signature': signature
    },
    body
  };

  const res = {
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  };

  await paymentController.webhook(req, res);

  return res;
}

describe('Real MongoDB customer payment funding', () => {
  test('credits pending wallet balance and links all milestones after successful payment', async () => {
    const scenario = await createFundingScenario();

    const res = await sendChargeSuccess(scenario.reference);

    expect(res.status).toHaveBeenCalledWith(200);

    expect(res.json).toHaveBeenCalledWith({ received: true });

    const transaction = await Transaction.findById(scenario.funding._id);
    expect(transaction.status).toBe('success');
    expect(transaction.paystackTransactionId).toBe('987654321');

    const job = await Job.findById(scenario.job._id);
    expect(job.paymentStatus).toBe('paid');
    expect(job.status).toBe('accepted');
    expect(job.transactionId.toString()).toBe(
      scenario.funding._id.toString()
    );

    const wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet).not.toBeNull();
    expect(wallet.pendingBalance).toBe(9000);
    expect(wallet.balance).toBe(0);
    expect(wallet.transactions).toHaveLength(1);
    expect(wallet.transactions[0].type).toBe('credit');
    expect(wallet.transactions[0].transaction.toString()).toBe(
      scenario.funding._id.toString()
    );

    const milestone = await Milestone.findById(scenario.milestone._id);

    expect(milestone.fundingTransactionId.toString()).toBe(
      scenario.funding._id.toString()
    );

    expect(NotificationService.send).toHaveBeenCalledTimes(2);
  });

  test('rejects an incorrect Paystack amount without crediting the wallet', async () => {
    const scenario = await createFundingScenario();

    const res = await sendChargeSuccess(scenario.reference, 999999);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        received: false,
        error: 'Webhook processing failed; retry required'
      })
    );

    const transaction = await Transaction.findById(scenario.funding._id);
    expect(transaction.status).toBe('pending');

    const job = await Job.findById(scenario.job._id);
    expect(job.paymentStatus).toBe('pending');

    const wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet).toBeNull();
    expect(NotificationService.send).not.toHaveBeenCalled();
  });

  test('does not credit the artisan twice when the same webhook is delivered twice', async () => {
    const scenario = await createFundingScenario();

    const firstResponse = await sendChargeSuccess(scenario.reference);
    const secondResponse = await sendChargeSuccess(scenario.reference);

    expect(firstResponse.status).toHaveBeenCalledWith(200);
    expect(secondResponse.status).toHaveBeenCalledWith(200);

    const wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet.pendingBalance).toBe(9000);
    expect(wallet.balance).toBe(0);
    expect(wallet.transactions).toHaveLength(1);

    const transaction = await Transaction.findById(scenario.funding._id);
    expect(transaction.status).toBe('success');

    expect(NotificationService.send).toHaveBeenCalledTimes(2);
  });

  test('recovers after milestone-linking failure without crediting the wallet twice', async () => {
    const scenario = await createFundingScenario({
      conflictingMilestone: true
    });

    const firstResponse = await sendChargeSuccess(scenario.reference);

    expect(firstResponse.status).toHaveBeenCalledWith(500);

    let wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet.pendingBalance).toBe(9000);
    expect(wallet.transactions).toHaveLength(1);

    let transaction = await Transaction.findById(scenario.funding._id);
    expect(transaction.status).toBe('pending');

    // Repair the deliberately conflicting test record, then retry.
    await Milestone.updateOne(
      { _id: scenario.milestone._id },
      { $set: { fundingTransactionId: null } }
    );

    const retryResponse = await sendChargeSuccess(scenario.reference);

    expect(retryResponse.status).toHaveBeenCalledWith(200);
    expect(retryResponse.json).toHaveBeenCalledWith({ received: true });

    wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet.pendingBalance).toBe(9000);
    expect(wallet.balance).toBe(0);
    expect(wallet.transactions).toHaveLength(1);

    transaction = await Transaction.findById(scenario.funding._id);
    expect(transaction.status).toBe('success');

    const milestone = await Milestone.findById(scenario.milestone._id);
    expect(milestone.fundingTransactionId.toString()).toBe(
      scenario.funding._id.toString()
    );

    const job = await Job.findById(scenario.job._id);
    expect(job.paymentStatus).toBe('paid');
    expect(job.status).toBe('accepted');
  });
});
