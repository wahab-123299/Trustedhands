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

jest.mock('../models/User', () => ({
  findById: jest.fn()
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

describe('Milestone release cancellation and dispute protections', () => {
  let session;

  beforeEach(() => {
    session = {
      withTransaction: jest.fn(async callback => callback()),
      endSession: jest.fn().mockResolvedValue(undefined)
    };

    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  });

  async function attemptApproval(jobOverrides = {}) {
    const milestone = {
      _id: 'milestone-block-1',
      jobId: 'job-block-1',
      fundingTransactionId: 'funding-block-1',
      status: 'completed',
      amount: 10000,
      artisanAmount: 9000,
      title: 'Protected milestone',
      order: 1
    };

    const job = {
      _id: 'job-block-1',
      customerId: 'customer-block-1',
      artisanId: 'artisan-block-1',
      transactionId: 'funding-block-1',
      hasMilestones: true,
      status: 'in_progress',
      paymentStatus: 'paid',
      budget: 10000,
      ...jobOverrides
    };

    const originalFunding = {
      _id: 'funding-block-1',
      type: 'payment',
      jobId: 'job-block-1',
      payerId: 'customer-block-1',
      payeeId: 'artisan-block-1',
      status: 'success',
      currency: 'NGN'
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

    const req = {
      params: { milestoneId: 'milestone-block-1' },
      body: {},
      user: { _id: 'customer-block-1' }
    };

    const res = {
      json: jest.fn()
    };

    const next = jest.fn();

    await milestoneController.approveMilestone(req, res, next);

    return { next, res };
  }

  test('blocks milestone payout when the job is cancelled', async () => {
    const { next, res } = await attemptApproval({
      status: 'cancelled'
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe(
      'Milestone payment cannot be released for a cancelled job'
    );

    expect(res.json).not.toHaveBeenCalled();
    expect(Wallet.findOne).not.toHaveBeenCalled();
    expect(Wallet.findOneAndUpdate).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  test('blocks milestone payout when the job has a pending dispute', async () => {
    const { next, res } = await attemptApproval({
      dispute: { status: 'pending' }
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe(
      'Milestone payment is blocked because this job has a dispute record'
    );

    expect(res.json).not.toHaveBeenCalled();
    expect(Wallet.findOne).not.toHaveBeenCalled();
    expect(Wallet.findOneAndUpdate).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });
});
