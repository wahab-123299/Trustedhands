const mongoose = require('mongoose');

jest.mock('../models/Job', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Transaction', () => {
  const MockTransaction = jest.fn(function (data) {
    Object.assign(this, data);
    this._id = 'payout-tx-test-1';
    this.save = jest.fn().mockResolvedValue(undefined);
  });

  MockTransaction.findById = jest.fn();

  return MockTransaction;
});

jest.mock('../models/Wallet', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn()
}));

jest.mock('../models/User', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Favorite', () => ({
  findOneAndUpdate: jest.fn().mockResolvedValue({})
}));

jest.mock('../models/Milestone', () => ({
  findById: jest.fn(),
  find: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  send: jest.fn()
}));

const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');
const User = require('../models/User');
const Milestone = require('../models/Milestone');
const notificationService = require('../services/notificationService');
const milestoneController = require('../controllers/milestoneController');

describe('Successful milestone payout', () => {
  let session;

  beforeEach(() => {
    session = {
      withTransaction: jest.fn(async callback => callback()),
      endSession: jest.fn().mockResolvedValue(undefined)
    };

    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  });

  test('releases the artisan amount and completes the fully funded job', async () => {
    const milestone = {
      _id: 'milestone-100',
      jobId: 'job-100',
      fundingTransactionId: 'funding-100',
      status: 'completed',
      amount: 10000,
      artisanAmount: 9000,
      title: 'First phase',
      order: 1,
      save: jest.fn().mockResolvedValue(undefined)
    };

    const job = {
      _id: 'job-100',
      customerId: 'customer-100',
      artisanId: 'artisan-100',
      transactionId: 'funding-100',
      hasMilestones: true,
      status: 'in_progress',
      paymentStatus: 'paid',
      budget: 10000,
      save: jest.fn().mockResolvedValue(undefined)
    };

    const originalFunding = {
      _id: 'funding-100',
      type: 'payment',
      jobId: 'job-100',
      payerId: 'customer-100',
      payeeId: 'artisan-100',
      status: 'success',
      currency: 'NGN',
      save: jest.fn().mockResolvedValue(undefined)
    };

    const wallet = {
      _id: 'wallet-100',
      pendingBalance: 9000,
      balance: 0
    };

    const updatedWallet = {
      _id: 'wallet-100',
      pendingBalance: 0,
      balance: 9000
    };

    Milestone.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(milestone)
    });

    Job.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(job)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalFunding)
    });

    Wallet.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(wallet)
    });

    Wallet.findOneAndUpdate.mockResolvedValue(updatedWallet);

    Milestone.find.mockReturnValue({
      session: jest.fn().mockResolvedValue([milestone])
    });

    User.findById.mockResolvedValue({ _id: 'test-user' });
    notificationService.send.mockResolvedValue(undefined);

    const req = {
      params: { milestoneId: 'milestone-100' },
      body: { approvalNote: 'Work approved' },
      user: { _id: 'customer-100' }
    };

    const res = {
      json: jest.fn()
    };

    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(Transaction).toHaveBeenCalledTimes(1);

    expect(Transaction.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        jobId: 'job-100',
        payerId: 'customer-100',
        payeeId: 'artisan-100',
        amount: 9000,
        type: 'payout',
        status: 'released',
        paymentMethod: 'none',
        currency: 'NGN'
      })
    );

    expect(Wallet.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: 'wallet-100',
        pendingBalance: { $gte: 9000 }
      }),
      expect.objectContaining({
        $inc: {
          pendingBalance: -9000,
          balance: 9000
        }
      }),
      expect.objectContaining({
        new: true,
        session,
        runValidators: true
      })
    );

    expect(milestone.status).toBe('released');
    expect(milestone.releasedAmount).toBe(10000);
    expect(milestone.approvalNote).toBe('Work approved');

    expect(job.paymentStatus).toBe('released');
    expect(job.status).toBe('completed');
    expect(originalFunding.status).toBe('released');

    expect(milestone.save).toHaveBeenCalledTimes(1);
    expect(job.save).toHaveBeenCalledTimes(1);
    expect(originalFunding.save).toHaveBeenCalledTimes(1);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        message: 'Milestone approved and payment released',
        data: expect.objectContaining({
          paymentReleased: true,
          payoutTransactionId: 'payout-tx-test-1',
          jobCompleted: true
        })
      })
    );

    expect(session.endSession).toHaveBeenCalledTimes(1);
  });
});
describe('Duplicate milestone approval', () => {
  let duplicateSession;

  beforeEach(() => {
    duplicateSession = {
      withTransaction: jest.fn(async callback => callback()),
      endSession: jest.fn().mockResolvedValue(undefined)
    };

    jest.spyOn(mongoose, 'startSession').mockResolvedValue(duplicateSession);
  });

  test('does not create another payout for an already released milestone', async () => {
    const milestone = {
      _id: 'milestone-200',
      jobId: 'job-200',
      fundingTransactionId: 'funding-200',
      releaseTransactionId: 'payout-200',
      status: 'released',
      amount: 10000,
      artisanAmount: 9000,
      releasedAmount: 10000
    };

    const job = {
      _id: 'job-200',
      customerId: 'customer-200',
      artisanId: 'artisan-200',
      transactionId: 'funding-200',
      hasMilestones: true,
      status: 'in_progress',
      paymentStatus: 'partially_released'
    };

    const originalFunding = {
      _id: 'funding-200',
      type: 'payment',
      jobId: 'job-200',
      payerId: 'customer-200',
      payeeId: 'artisan-200',
      status: 'success'
    };

    const existingPayout = {
      _id: 'payout-200',
      type: 'payout',
      status: 'released',
      jobId: 'job-200',
      payeeId: 'artisan-200',
      amount: 9000,
      metadata: {
        milestoneId: 'milestone-200'
      }
    };

    const wallet = {
      artisanId: 'artisan-200',
      transactions: [
        {
          transaction: 'payout-200',
          type: 'debit'
        }
      ]
    };

    Milestone.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(milestone)
    });

    Job.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(job)
    });

    Transaction.findById
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue(originalFunding)
      })
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue(existingPayout)
      });

    Wallet.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(wallet)
    });

    const req = {
      params: { milestoneId: 'milestone-200' },
      body: {},
      user: { _id: 'customer-200' }
    };

    const res = {
      json: jest.fn()
    };

    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    expect(next).not.toHaveBeenCalled();

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        message: 'This milestone payment has already been released',
        data: expect.objectContaining({
          paymentReleased: true,
          alreadyReleased: true,
          jobCompleted: false
        })
      })
    );

    expect(Transaction).not.toHaveBeenCalled();
    expect(Transaction.findById).toHaveBeenCalledTimes(2);
    expect(Wallet.findOne).toHaveBeenCalledTimes(1);
    expect(Wallet.findOneAndUpdate).not.toHaveBeenCalled();

    expect(duplicateSession.endSession).toHaveBeenCalledTimes(1);
  });
});

describe('Milestone payout wallet-update failure', () => {
  let failureSession;

  beforeEach(() => {
    failureSession = {
      withTransaction: jest.fn(async callback => callback()),
      endSession: jest.fn().mockResolvedValue(undefined)
    };

    jest.spyOn(mongoose, 'startSession').mockResolvedValue(failureSession);
  });

  test('does not report a successful release when the wallet update fails', async () => {
    const milestone = {
      _id: 'milestone-300',
      jobId: 'job-300',
      fundingTransactionId: 'funding-300',
      status: 'completed',
      amount: 10000,
      artisanAmount: 9000,
      title: 'Second phase',
      order: 1,
      save: jest.fn().mockResolvedValue(undefined)
    };

    const job = {
      _id: 'job-300',
      customerId: 'customer-300',
      artisanId: 'artisan-300',
      transactionId: 'funding-300',
      hasMilestones: true,
      status: 'in_progress',
      paymentStatus: 'paid',
      budget: 10000,
      save: jest.fn().mockResolvedValue(undefined)
    };

    const originalFunding = {
      _id: 'funding-300',
      type: 'payment',
      jobId: 'job-300',
      payerId: 'customer-300',
      payeeId: 'artisan-300',
      status: 'success',
      currency: 'NGN',
      save: jest.fn().mockResolvedValue(undefined)
    };

    const wallet = {
      _id: 'wallet-300',
      pendingBalance: 9000,
      balance: 0
    };

    Milestone.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(milestone)
    });

    Job.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(job)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalFunding)
    });

    Wallet.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(wallet)
    });

    Wallet.findOneAndUpdate.mockResolvedValue(null);

    const req = {
      params: { milestoneId: 'milestone-300' },
      body: {},
      user: { _id: 'customer-300' }
    };

    const res = {
      json: jest.fn()
    };

    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe(
      'Wallet balance could not be released safely'
    );

    expect(res.json).not.toHaveBeenCalled();
    expect(milestone.save).not.toHaveBeenCalled();
    expect(job.save).not.toHaveBeenCalled();
    expect(originalFunding.save).not.toHaveBeenCalled();

    expect(notificationService.send).not.toHaveBeenCalled();
    expect(failureSession.endSession).toHaveBeenCalledTimes(1);
  });
});
describe('Partial milestone payout', () => {
  let partialSession;

  beforeEach(() => {
    partialSession = {
      withTransaction: jest.fn(async callback => callback()),
      endSession: jest.fn().mockResolvedValue(undefined)
    };

    jest.spyOn(mongoose, 'startSession').mockResolvedValue(partialSession);
  });

  test('keeps the job partially released until every milestone is released', async () => {
    const milestone = {
      _id: 'milestone-400',
      jobId: 'job-400',
      fundingTransactionId: 'funding-400',
      status: 'completed',
      amount: 10000,
      artisanAmount: 9000,
      title: 'First phase',
      order: 1,
      save: jest.fn().mockResolvedValue(undefined)
    };

    const remainingMilestone = {
      _id: 'milestone-401',
      jobId: 'job-400',
      status: 'pending',
      amount: 10000,
      releasedAmount: 0
    };

    const job = {
      _id: 'job-400',
      customerId: 'customer-400',
      artisanId: 'artisan-400',
      transactionId: 'funding-400',
      hasMilestones: true,
      status: 'in_progress',
      paymentStatus: 'paid',
      budget: 20000,
      save: jest.fn().mockResolvedValue(undefined)
    };

    const originalFunding = {
      _id: 'funding-400',
      type: 'payment',
      jobId: 'job-400',
      payerId: 'customer-400',
      payeeId: 'artisan-400',
      status: 'success',
      currency: 'NGN',
      save: jest.fn().mockResolvedValue(undefined)
    };

    const wallet = {
      _id: 'wallet-400',
      pendingBalance: 9000,
      balance: 0
    };

    Milestone.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(milestone)
    });

    Job.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(job)
    });

    Transaction.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(originalFunding)
    });

    Wallet.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue(wallet)
    });

    Wallet.findOneAndUpdate.mockResolvedValue({
      _id: 'wallet-400',
      pendingBalance: 0,
      balance: 9000
    });

    Milestone.find.mockReturnValue({
      session: jest.fn().mockResolvedValue([
        milestone,
        remainingMilestone
      ])
    });

    User.findById.mockResolvedValue({ _id: 'test-user' });
    notificationService.send.mockResolvedValue(undefined);

    const req = {
      params: { milestoneId: 'milestone-400' },
      body: {},
      user: { _id: 'customer-400' }
    };

    const res = {
      json: jest.fn()
    };

    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    expect(next).not.toHaveBeenCalled();

    expect(milestone.status).toBe('released');
    expect(milestone.releasedAmount).toBe(10000);

    expect(job.paymentStatus).toBe('partially_released');
    expect(job.status).toBe('in_progress');

    expect(originalFunding.status).toBe('success');
    expect(originalFunding.save).not.toHaveBeenCalled();

    expect(job.save).toHaveBeenCalledTimes(1);
    expect(milestone.save).toHaveBeenCalledTimes(1);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          paymentReleased: true,
          jobCompleted: false
        })
      })
    );

    expect(partialSession.endSession).toHaveBeenCalledTimes(1);
  });
});
