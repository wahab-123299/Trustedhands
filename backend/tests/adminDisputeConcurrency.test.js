
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

// Mock external side effects, but keep the REAL escrow service.
jest.mock('../services/refundService', () => ({
  processRefund: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  send: jest.fn().mockResolvedValue(undefined)
}));

const User = require('../models/User');
const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');
const Favorite = require('../models/Favorite');
const AuditLog = require('../models/AuditLog');

const adminController = require('../controllers/adminController');

const TEST_DATABASE = 'trustedhand_admin_concurrency_test';

const models = [
  User,
  Job,
  Transaction,
  Wallet,
  Favorite,
  AuditLog
];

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

  if (
    !['127.0.0.1', 'localhost'].includes(parsedUri.hostname) ||
    parsedUri.pathname.replace(/^\/+/, '') !== TEST_DATABASE
  ) {
    throw new Error(
      'Refusing to connect to a non-test MongoDB database'
    );
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000
  });

  await Promise.all(models.map(model => model.init()));

  console.log(
    'Admin dispute concurrency test database ready:',
    TEST_DATABASE
  );
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});

  if (replicaSet) {
    await replicaSet.stop().catch(() => {});
  }
}, 120000);

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Job.deleteMany({}),
    Transaction.deleteMany({}),
    Wallet.deleteMany({}),
    Favorite.deleteMany({}),
    AuditLog.collection.deleteMany({})
  ]);
});

async function createTestScenario() {
  const [customer, artisan, admin] = await User.create([
    {
      email: 'customer.concurrent@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Concurrency Customer',
      phone: '08020000001',
      location: {
        state: 'Lagos',
        city: 'Ikeja'
      }
    },
    {
      email: 'artisan.concurrent@example.com',
      password: 'TestPassword123!',
      role: 'artisan',
      fullName: 'Concurrency Artisan',
      phone: '08020000002',
      location: {
        state: 'Lagos',
        city: 'Ikeja'
      }
    },
    {
      email: 'admin.concurrent@example.com',
      password: 'TestPassword123!',
      role: 'admin',
      fullName: 'Concurrency Admin',
      phone: '08020000003',
      location: {
        state: 'Lagos',
        city: 'Ikeja'
      }
    }
  ]);

  const job = await Job.create({
    customerId: customer._id,
    artisanId: artisan._id,
    title: 'Concurrent dispute test job',
    description: 'Testing simultaneous dispute resolution',
    category: 'Home Repairs',
    location: {
      state: 'Lagos',
      city: 'Ikeja'
    },
    budget: 10000,
    scheduledDate: new Date(Date.now() + 86400000),
    status: 'disputed',
    paymentStatus: 'paid',
    hasMilestones: false,
    dispute: {
      filedBy: customer._id,
      filedByRole: 'customer',
      reason: 'Incomplete work',
      description: 'Concurrency test dispute',
      status: 'pending',
      filedAt: new Date()
    }
  });

  const payment = await Transaction.create({
    jobId: job._id,
    payerId: customer._id,
    payeeId: artisan._id,
    amount: 10000,
    platformFee: 1000,
    artisanAmount: 9000,
    type: 'payment',
    status: 'success',
    paymentMethod: 'card',
    currency: 'NGN',
    paystackReference: 'concurrency-test-payment'
  });

  job.transactionId = payment._id;
  await job.save();

  const wallet = await Wallet.create({
    artisanId: artisan._id,
    balance: 0,
    pendingBalance: 9000,
    transactions: []
  });

  return {
    customer,
    artisan,
    admin,
    job,
    payment,
    wallet
  };
}

function createRequest(scenario) {
  return {
    params: {
      jobId: scenario.job._id.toString()
    },
    body: {
      resolution: 'artisan_favor',
      refundAmount: 0,
      notes: 'Concurrent resolution test'
    },
    user: {
      _id: scenario.admin._id
    }
  };
}

function createResponse() {
  return {
    json: jest.fn()
  };
}

async function resolveDispute(scenario) {
  const req = createRequest(scenario);
  const res = createResponse();
  const next = jest.fn();

  await adminController.resolveDispute(req, res, next);

  return { res, next };
}

describe('Admin dispute resolution concurrency with real escrow', () => {
  test(
    'simultaneous resolutions release escrow and increment hireCount only once',
    async () => {
      const scenario = await createTestScenario();

      // Two administrators requests target the same pending dispute.
      const results = await Promise.all([
        resolveDispute(scenario),
        resolveDispute(scenario)
      ]);

      const successfulRequests = results.filter(({ res }) =>
        res.json.mock.calls.some(
          ([payload]) => payload?.success === true
        )
      );

      const failedRequests = results.filter(({ next }) =>
        next.mock.calls.length > 0
      );

      // Exactly one request must resolve the dispute successfully.
      expect(successfulRequests).toHaveLength(1);
      expect(failedRequests).toHaveLength(1);

      // Check the final job state.
      const finalJob = await Job.findById(scenario.job._id);

      expect(finalJob.status).toBe('completed');
      expect(finalJob.paymentStatus).toBe('released');
      expect(finalJob.dispute.status).toBe('resolved');

      // Check that the original payment was released only once.
      const finalPayment = await Transaction.findById(
        scenario.payment._id
      );

      expect(finalPayment.status).toBe('released');

      // Check the artisan wallet.
      const finalWallet = await Wallet.findOne({
        artisanId: scenario.artisan._id
      });

      expect(finalWallet.balance).toBe(9000);
      expect(finalWallet.pendingBalance).toBe(0);

      const releaseDebits = finalWallet.transactions.filter(
        entry =>
          entry.transaction.toString() ===
            scenario.payment._id.toString() &&
          entry.type === 'debit'
      );

      expect(releaseDebits).toHaveLength(1);

      // Check that Favorite was incremented exactly once.
      const favorite = await Favorite.findOne({
        customerId: scenario.customer._id,
        artisanId: scenario.artisan._id
      });

      expect(favorite).not.toBeNull();
      expect(favorite.hiredBefore).toBe(true);
      expect(favorite.hireCount).toBe(1);

      // Only one dispute-resolution audit record should exist.
      const auditCount = await AuditLog.countDocuments({
        action: 'dispute_resolved',
        targetId: scenario.job._id
      });

      expect(auditCount).toBe(1);
    }
  );
});
