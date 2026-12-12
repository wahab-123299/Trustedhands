const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../services/notificationService', () => ({
  send: jest.fn().mockResolvedValue(undefined)
}));

const User = require('../models/User');
const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');
const Milestone = require('../models/Milestone');
const notificationService = require('../services/notificationService');
const milestoneController = require('../controllers/milestoneController');
const Favorite = require('../models/Favorite');

const TEST_DATABASE = 'trustedhand_test';

const models = [User, Job, Transaction, Wallet, Milestone, Favorite];

let replicaSet;

jest.setTimeout(120000);

beforeAll(async () => {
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

  console.log('Isolated MongoDB integration database ready:', TEST_DATABASE);
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});

  if (replicaSet) {
    await replicaSet.stop().catch(() => {});
  }
}, 120000);

beforeEach(async () => {
  await Promise.all(models.map(model => model.deleteMany({})));
  jest.clearAllMocks();
});

async function createTestScenario() {
  const [customer, artisan] = await User.create([
    {
      email: 'customer.integration@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Integration Customer',
      phone: '08020000001',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'artisan.integration@example.com',
      password: 'TestPassword123!',
      role: 'artisan',
      fullName: 'Integration Artisan',
      phone: '08020000002',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  const job = await Job.create({
    customerId: customer._id,
    artisanId: artisan._id,
    title: 'Integration test job',
    description: 'Test job for milestone transaction verification',
    category: 'Home Repairs',
    location: { state: 'Lagos', city: 'Ikeja' },
    budget: 10000,
    scheduledDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    status: 'in_progress',
    paymentStatus: 'paid',
    hasMilestones: true
  });

  const funding = await Transaction.create({
    jobId: job._id,
    payerId: customer._id,
    payeeId: artisan._id,
    amount: 10000,
    platformFee: 1000,
    artisanAmount: 9000,
    type: 'payment',
    status: 'success',
    paymentMethod: 'card',
    currency: 'NGN'
  });

  job.transactionId = funding._id;
  await job.save();

  const milestone = await Milestone.create({
    jobId: job._id,
    createdBy: customer._id,
    title: 'Integration test milestone',
    amount: 10000,
    platformFee: 1000,
    artisanAmount: 9000,
    fundingTransactionId: funding._id,
    status: 'completed',
    order: 1
  });

  const wallet = await Wallet.create({
    artisanId: artisan._id,
    balance: 0,
    pendingBalance: 9000
  });

  return { customer, artisan, job, funding, milestone, wallet };
}

function createApprovalRequest(scenario) {
  return {
    params: {
      milestoneId: scenario.milestone._id.toString()
    },
    body: {
      approvalNote: 'Integration test approval'
    },
    user: {
      _id: scenario.customer._id
    }
  };
}

function createResponse() {
  return {
    json: jest.fn()
  };
}

describe('Real MongoDB milestone transaction integration', () => {
  test('commits a successful payout and all related database changes', async () => {
    const scenario = await createTestScenario();

    const req = createApprovalRequest(scenario);
    const res = createResponse();
    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    expect(next).not.toHaveBeenCalled();

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        message: 'Milestone approved and payment released'
      })
    );

    const payout = await Transaction.findOne({
      jobId: scenario.job._id,
      type: 'payout'
    });

    expect(payout).not.toBeNull();
    expect(payout.amount).toBe(9000);
    expect(payout.status).toBe('released');

    const wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet.pendingBalance).toBe(0);
    expect(wallet.balance).toBe(9000);
    expect(wallet.transactions).toHaveLength(1);

    const favorite = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favorite).not.toBeNull();
    expect(favorite.hireCount).toBe(1);
    expect(wallet.transactions[0].type).toBe('debit');
    expect(wallet.transactions[0].transaction.toString()).toBe(
      payout._id.toString()
    );

    const milestone = await Milestone.findById(scenario.milestone._id);
    expect(milestone.status).toBe('released');
    expect(milestone.releasedAmount).toBe(10000);
    expect(milestone.releaseTransactionId.toString()).toBe(
      payout._id.toString()
    );

    const job = await Job.findById(scenario.job._id);
    expect(job.paymentStatus).toBe('released');
    expect(job.status).toBe('completed');


    const funding = await Transaction.findById(scenario.funding._id);
    expect(funding.status).toBe('released');
  });

  test('rolls back payout, wallet, milestone and funding changes when job save fails', async () => {
    const scenario = await createTestScenario();

    const originalSave = Job.prototype.save;

    const saveSpy = jest
      .spyOn(Job.prototype, 'save')
      .mockImplementation(function (...args) {
        if (
          this._id.toString() === scenario.job._id.toString() &&
          this.status === 'completed' &&
          this.paymentStatus === 'released'
        ) {
          return Promise.reject(
            new Error('Forced job save failure for rollback test')
          );
        }

        return originalSave.apply(this, args);
      });

    const req = createApprovalRequest(scenario);
    const res = createResponse();
    const next = jest.fn();

    try {
      await milestoneController.approveMilestone(req, res, next);
    } finally {
      saveSpy.mockRestore();
    }

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe(
      'Forced job save failure for rollback test'
    );
    expect(res.json).not.toHaveBeenCalled();

    const payoutCount = await Transaction.countDocuments({
      jobId: scenario.job._id,
      type: 'payout'
    });

    expect(payoutCount).toBe(0);

    const wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet.pendingBalance).toBe(9000);
    expect(wallet.balance).toBe(0);
    expect(wallet.transactions).toHaveLength(0);

    const milestone = await Milestone.findById(scenario.milestone._id);
    expect(milestone.status).toBe('completed');
    expect(milestone.releaseTransactionId).toBeNull();
    expect(milestone.releasedAmount).toBe(0);

    const job = await Job.findById(scenario.job._id);
    expect(job.status).toBe('in_progress');
    expect(job.paymentStatus).toBe('paid');

    const favoriteCount = await Favorite.countDocuments({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favoriteCount).toBe(0);

    const funding = await Transaction.findById(scenario.funding._id);
    expect(funding.status).toBe('success');
  });

  test('does not create a second payout after repeated approval', async () => {
    const scenario = await createTestScenario();

    const req = createApprovalRequest(scenario);

    const firstResponse = createResponse();
    const firstNext = jest.fn();

    await milestoneController.approveMilestone(
      req,
      firstResponse,
      firstNext
    );

    expect(firstNext).not.toHaveBeenCalled();

    const secondResponse = createResponse();
    const secondNext = jest.fn();

    await milestoneController.approveMilestone(
      req,
      secondResponse,
      secondNext
    );

    expect(secondNext).not.toHaveBeenCalled();

    expect(secondResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        message: 'This milestone payment has already been released',
        data: expect.objectContaining({
          paymentReleased: true,
          alreadyReleased: true
        })
      })
    );

    const payoutCount = await Transaction.countDocuments({
      jobId: scenario.job._id,
      type: 'payout'
    });

    expect(payoutCount).toBe(1);

    const wallet = await Wallet.findOne({
      artisanId: scenario.artisan._id
    });

    expect(wallet.pendingBalance).toBe(0);
    expect(wallet.balance).toBe(9000);
    expect(wallet.transactions).toHaveLength(1);
    const favorite = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favorite).not.toBeNull();
    expect(favorite.hireCount).toBe(1);
  });
});
