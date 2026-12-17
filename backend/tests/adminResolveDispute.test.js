const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../services/refundService', () => ({
  processRefund: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  send: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../services/escrowService', () => ({
  releaseEscrow: jest.fn()
}));

const User = require('../models/User');
const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const AuditLog = require('../models/AuditLog');
const Favorite = require('../models/Favorite');

const adminController = require('../controllers/adminController');
const { processRefund } = require('../services/refundService');

const TEST_DATABASE = 'trustedhand_admin_dispute_test';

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
    throw new Error('Refusing to connect to a non-test MongoDB database');
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000
  });

 await Promise.all([
    User.init(),
    Job.init(),
    Transaction.init(),
    Favorite.init(),
    AuditLog.init()
  ]);
});
afterAll(async () => {
  await mongoose.disconnect().catch(() => {});

  if (replicaSet) {
    await replicaSet.stop().catch(() => {});
  }
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Job.deleteMany({}),
    Transaction.deleteMany({}),
    Favorite.deleteMany({}),
    AuditLog.collection.deleteMany({})
  ]);

  jest.clearAllMocks();
  processRefund.mockResolvedValue(undefined);
});



async function createTestScenario() {
  const [customer, artisan, admin] = await User.create([
    {
      email: 'customer.dispute@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Test Customer',
      phone: '08020000001',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'artisan.dispute@example.com',
      password: 'TestPassword123!',
      role: 'artisan',
      fullName: 'Test Artisan',
      phone: '08020000002',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'admin.dispute@example.com',
      password: 'TestPassword123!',
      role: 'admin',
      fullName: 'Test Admin',
      phone: '08020000003',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  const job = await Job.create({
    customerId: customer._id,
    artisanId: artisan._id,
    title: 'Dispute integration test job',
    description: 'Testing dispute resolution and refunds',
    category: 'Home Repairs',
    location: { state: 'Lagos', city: 'Ikeja' },
    budget: 10000,
    scheduledDate: new Date(Date.now() + 86400000),
    status: 'disputed',
    paymentStatus: 'paid',
    dispute: {
      filedBy: customer._id,
      filedByRole: 'customer',
      reason: 'Incomplete work',
      description: 'Testing dispute resolution',
      status: 'pending',
      filedAt: new Date()
    }
  });

  const originalPayment = await Transaction.create({
    jobId: job._id,
    payerId: customer._id,
    payeeId: artisan._id,
    amount: 10000,
    type: 'payment',
    status: 'success',
    paymentMethod: 'card',
    currency: 'NGN',
    paystackReference: 'test-original-payment-reference',
    paystackTransactionId: '123456789'
  });

  return { customer, artisan, admin, job, originalPayment };
}

function createRequest(scenario, resolution, refundAmount = 0) {
  return {
    params: {
      jobId: scenario.job._id.toString()
    },
    body: {
      resolution,
      refundAmount,
      notes: 'Integration test resolution'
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

describe('Admin dispute resolution and refund integration', () => {
  test('creates a refund and submits it after dispute resolution commits', async () => {
    const scenario = await createTestScenario();

    const req = createRequest(scenario, 'customer_favor', 5000);
    const res = createResponse();
    const next = jest.fn();

    await adminController.resolveDispute(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const refund = await Transaction.findOne({
      jobId: scenario.job._id,
      type: 'refund'
    });

    expect(refund).not.toBeNull();
    expect(refund.amount).toBe(5000);
    expect(refund.status).toBe('pending');
    expect(refund.payerId.toString()).toBe(scenario.artisan._id.toString());
    expect(refund.payeeId.toString()).toBe(scenario.customer._id.toString());

    expect(processRefund).toHaveBeenCalledWith(refund._id);

    const updatedJob = await Job.findById(scenario.job._id);

    expect(updatedJob.dispute.status).toBe('resolved');
    expect(updatedJob.status).toBe('cancelled');

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          refundProcessingStatus: 'processing'
        })
      })
    );
  });

  test('keeps dispute resolution committed when Paystack refund submission fails', async () => {
    const scenario = await createTestScenario();

    processRefund.mockRejectedValue(
      new Error('Simulated Paystack submission failure')
    );

    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const req = createRequest(scenario, 'customer_favor', 5000);
    const res = createResponse();
    const next = jest.fn();

    try {
      await adminController.resolveDispute(req, res, next);

      expect(next).not.toHaveBeenCalled();

      const auditLog = await AuditLog.findOne({
        adminId: scenario.admin._id,
        targetId: scenario.job._id,
        action: 'dispute_resolved'
      });

      expect(auditLog).not.toBeNull();
      expect(auditLog.targetType).toBe('dispute');
      expect(auditLog.details.resolution).toBe('customer_favor');
      expect(auditLog.details.refundAmount).toBe(5000);

      const refund = await Transaction.findOne({
        jobId: scenario.job._id,
        type: 'refund'
      });

      expect(refund).not.toBeNull();
      expect(refund.status).toBe('pending');

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            refundProcessingStatus: 'pending_reconciliation'
          })
        })
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  test('does not create or submit a refund for a dismissed dispute', async () => {
    const scenario = await createTestScenario();

    const req = createRequest(scenario, 'dismissed', 0);
    const res = createResponse();
    const next = jest.fn();

    await adminController.resolveDispute(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(processRefund).not.toHaveBeenCalled();

    const refund = await Transaction.findOne({
      jobId: scenario.job._id,
      type: 'refund'
    });

    expect(refund).toBeNull();

    const updatedJob = await Job.findById(scenario.job._id);

    expect(updatedJob.dispute.status).toBe('resolved');

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          refundProcessingStatus: 'not_required'
        })
      })
    );
  });
  test('increments Favorite hireCount when admin resolves dispute in artisan favor', async () => {
    const scenario = await createTestScenario();

    const req = createRequest(scenario, 'artisan_favor');
    const res = createResponse();
    const next = jest.fn();

    require('../services/escrowService').releaseEscrow.mockResolvedValue({
      job: {
        paymentStatus: 'released',
        releasedAt: new Date()
      }
    });

    await adminController.resolveDispute(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const updatedJob = await Job.findById(scenario.job._id);
    expect(updatedJob.status).toBe('completed');

    const favorite = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favorite).not.toBeNull();
    expect(favorite.hiredBefore).toBe(true);
    expect(favorite.hireCount).toBe(1);

        // A second resolution attempt must not increment hireCount again.
    const secondReq = createRequest(scenario, 'artisan_favor');
    const secondRes = createResponse();
    const secondNext = jest.fn();

    await adminController.resolveDispute(
      secondReq,
      secondRes,
      secondNext
    );

    expect(secondNext).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'INVALID_STATUS'
      })
    );

    expect(secondRes.json).not.toHaveBeenCalled();

    const favoriteAfterRepeat = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favoriteAfterRepeat.hireCount).toBe(1);

    expect(
      require('../services/escrowService').releaseEscrow
    ).toHaveBeenCalledTimes(1);
  });
});