const mongoose = require('mongoose');

jest.mock('../models/Job', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Transaction', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Wallet', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn()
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
const Milestone = require('../models/Milestone');
const milestoneController = require('../controllers/milestoneController');

describe('Milestone approval authorization and payout safeguards', () => {
  let session;

  beforeEach(() => {
    session = {
      withTransaction: jest.fn(async callback => callback()),
      endSession: jest.fn().mockResolvedValue(undefined)
    };

    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  });

  test('rejects approval when the requester is not the job customer', async () => {
    const milestone = {
      _id: 'milestone-test-1',
      jobId: 'job-test-1'
    };

    const job = {
      _id: 'job-test-1',
      customerId: 'customer-123',
      artisanId: 'artisan-456'
    };

    Milestone.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(milestone)
    });

    Job.findById.mockReturnValue({
      session: jest.fn().mockResolvedValue(job)
    });

    const req = {
      params: { milestoneId: 'milestone-test-1' },
      body: {},
      user: { _id: 'different-user-789' }
    };

    const res = {
      json: jest.fn()
    };

    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe(
      'Only the customer can approve milestones'
    );

    expect(res.json).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  test('blocks payout when the artisan pending balance is insufficient', async () => {
    const milestone = {
      _id: 'milestone-test-1',
      jobId: 'job-test-1',
      fundingTransactionId: 'funding-tx-1',
      status: 'completed',
      amount: 10000,
      artisanAmount: 9000,
      title: 'Test milestone',
      order: 1
    };

    const job = {
      _id: 'job-test-1',
      customerId: 'customer-123',
      artisanId: 'artisan-456',
      transactionId: 'funding-tx-1',
      hasMilestones: true,
      status: 'in_progress',
      paymentStatus: 'paid',
      budget: 10000
    };

    const originalFunding = {
      _id: 'funding-tx-1',
      type: 'payment',
      jobId: 'job-test-1',
      payerId: 'customer-123',
      payeeId: 'artisan-456',
      status: 'success',
      currency: 'NGN'
    };

    const wallet = {
      _id: 'wallet-test-1',
      pendingBalance: 1000,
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

    const req = {
      params: { milestoneId: 'milestone-test-1' },
      body: {},
      user: { _id: 'customer-123' }
    };

    const res = {
      json: jest.fn()
    };

    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe(
      'Insufficient pending wallet balance for this milestone payout'
    );

    expect(Wallet.findOneAndUpdate).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });
});
