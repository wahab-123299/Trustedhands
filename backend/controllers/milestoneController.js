const mongoose = require('mongoose');
const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');
const User = require('../models/User');
const Favorite = require('../models/Favorite');
const notificationService = require('../services/notificationService');
const { AppError } = require('../utils/errorHandler');
const Milestone = require('../models/Milestone');

const PLATFORM_COMMISSION = 0.10;

// ==========================================
// CREATE MILESTONES FOR A JOB
// ==========================================
exports.createMilestones = async (req, res, next) => {
  let session;

  try {
    const { jobId } = req.params;
    const { milestones } = req.body;
    const userId = req.user._id;

    if (!milestones || !Array.isArray(milestones) || milestones.length === 0) {
      throw new AppError('VALIDATION_ERROR', 'At least one milestone is required');
    }

    for (let i = 0; i < milestones.length; i++) {
      const m = milestones[i];

      if (
        !m ||
        typeof m.title !== 'string' ||
        !m.title.trim() ||
        m.title.trim().length > 200 ||
        typeof m.amount !== 'number' ||
        !Number.isFinite(m.amount) ||
        !Number.isInteger(m.amount) ||
        m.amount < 1000 ||
        !m.dueDate ||
        Number.isNaN(new Date(m.dueDate).getTime()) ||
        new Date(m.dueDate) <= new Date() ||
        (m.description !== undefined &&
          (typeof m.description !== 'string' || m.description.length > 1000))
      ) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Milestone ${i + 1} has invalid or missing fields`
        );
      }
    }

    const totalMilestoneAmount = milestones.reduce(
      (sum, m) => sum + m.amount,
      0
    );

    session = await mongoose.startSession();

    let createdMilestones = [];
    let jobForNotification = null;

    await session.withTransaction(async () => {
      const job = await Job.findById(jobId).session(session);

      if (!job) {
        throw new AppError('NOT_FOUND', 'Job not found');
      }

      if (job.customerId.toString() !== userId.toString()) {
        throw new AppError('FORBIDDEN', 'Only the customer can create milestones');
      }

      if (job.status !== 'pending') {
        throw new AppError(
          'INVALID_STATUS',
          'Milestones can only be created for pending jobs'
        );
      }

      if (job.hasMilestones) {
        throw new AppError(
          'INVALID_STATUS',
          'Milestones have already been created for this job and cannot be replaced'
        );
      }

      const existingMilestones = await Milestone.exists({ jobId }).session(session);

      if (existingMilestones) {
        throw new AppError(
          'INVALID_STATUS',
          'Milestones have already been created for this job and cannot be replaced'
        );
      }

      if (Math.abs(totalMilestoneAmount - job.budget) > 1) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Milestone amounts (${totalMilestoneAmount.toLocaleString()}) must equal job budget (${job.budget.toLocaleString()})`
        );
      }

      const documents = milestones.map((m, i) => {
        const platformFee =
          Math.round(m.amount * PLATFORM_COMMISSION * 100) / 100;

        return {
          jobId,
          createdBy: userId,
          title: m.title.trim(),
          description: m.description?.trim(),
          amount: m.amount,
          platformFee,
          artisanAmount: m.amount - platformFee,
          dueDate: new Date(m.dueDate),
          order: i + 1
        };
      });

      createdMilestones = await Milestone.create(documents, { session });

      job.hasMilestones = true;
      await job.save({ session });

      jobForNotification = job;
    });

    try {
      const artisan = await User.findById(jobForNotification.artisanId);

      if (artisan) {
        await notificationService.send({
          user: artisan,
          type: 'milestones_created',
          channels: ['in_app'],
          data: {
            jobTitle: jobForNotification.title,
            jobId: jobForNotification._id,
            milestoneCount: createdMilestones.length,
            totalAmount: jobForNotification.budget
          }
        });
      }
    } catch (notificationError) {
      console.error(
        '[createMilestones] Notification failed:',
        notificationError.message
      );
    }

    return res.status(201).json({
      success: true,
      message: `${createdMilestones.length} milestone(s) created`,
      data: { milestones: createdMilestones }
    });

  } catch (error) {
    next(error);
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

// ==========================================
// GET MILESTONES FOR A JOB
// ==========================================
exports.getMilestones = async (req, res, next) => {
  try {
    const { jobId } = req.params;

    const job = await Job.findById(jobId);
    if (!job) {
      throw new AppError('NOT_FOUND', 'Job not found');
    }

    // Authorization: customer, artisan, or admin
    const isAuthorized = 
      job.customerId.toString() === req.user._id.toString() ||
      job.artisanId?.toString() === req.user._id.toString();

    if (!isAuthorized) {
      throw new AppError('FORBIDDEN', 'Not authorized to view these milestones');
    }

    const milestones = await Milestone.find({ jobId })
      .sort({ order: 1 })
      .lean();

    const progress = await Milestone.calculateProgress(jobId);
    const totalReleased = await Milestone.getTotalReleased(jobId);

    res.json({
      success: true,
      data: {
        milestones,
        progress,
        totalReleased,
        totalBudget: job.budget,
        remainingBudget: job.budget - totalReleased
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// ARTISAN MARKS MILESTONE AS COMPLETED
// ==========================================
exports.completeMilestone = async (req, res, next) => {
  try {
    const { milestoneId } = req.params;
    const { completionNote, deliverables } = req.body;
    const userId = req.user._id;

    const milestone = await Milestone.findById(milestoneId);
    if (!milestone) {
      throw new AppError('NOT_FOUND', 'Milestone not found');
    }

    const job = await Job.findById(milestone.jobId);
    if (!job) {
      throw new AppError('NOT_FOUND', 'Job not found');
    }

    if (job.artisanId?.toString() !== userId.toString()) {
      throw new AppError('FORBIDDEN', 'Only the assigned artisan can complete milestones');
    }

    if (!['pending', 'in_progress', 'revision_requested'].includes(milestone.status)) {
      throw new AppError('INVALID_STATUS', `Cannot complete milestone with status: ${milestone.status}`);
    }

    // Check if previous milestone is completed
    if (milestone.order > 1) {
      const prevMilestone = await Milestone.findOne({
        jobId: milestone.jobId,
        order: milestone.order - 1
      });
      if (prevMilestone && !['approved', 'released'].includes(prevMilestone.status)) {
        throw new AppError('INVALID_STATUS', 'Previous milestone must be approved first');
      }
    }

    milestone.status = 'completed';
    milestone.completedAt = new Date();
    milestone.completedBy = userId;
    milestone.completionNote = completionNote?.trim();
    if (deliverables) {
      milestone.deliverables = deliverables.map(d => ({
        url: d.url,
        description: d.description,
        uploadedAt: new Date()
      }));
    }
    milestone.updatedAt = new Date();
    await milestone.save();

    // Update job status if first milestone
    if (milestone.order === 1 && job.status === 'assigned') {
      job.status = 'in_progress';
      job.startedAt = new Date();
      await job.save();
    }

  // Notify customer that this milestone is ready for review
  try {
    const customer = await User.findById(job.customerId);
    const artisan = await User.findById(userId);

    if (customer) {
      await notificationService.send({
        user: customer,
        type: 'milestone_submitted',
        channels: ['in_app'],
        data: {
          milestoneTitle: milestone.title,
          jobTitle: job.title,
          jobId: job._id,
          artisanId: userId,
          artisanName: artisan?.fullName || 'The artisan'
        }
      });
    }
  } catch (e) {
    console.error('[completeMilestone] Notification failed:', e.message);
  }
  return res.json({
    success: true,
    message: 'Milestone submitted for customer review',
    data: { milestone }
  });

  } catch (error) {
    next(error);
  }
};

// ==========================================
// CUSTOMER APPROVES MILESTONE
// ==========================================

exports.approveMilestone = async (req, res, next) => {
  let session;

  try {
    const { milestoneId } = req.params;
    const { approvalNote } = req.body;
    const userId = req.user._id;

    session = await mongoose.startSession();

    let releaseResult;

    await session.withTransaction(async () => {
      const milestone = await Milestone.findById(milestoneId).session(session);

      if (!milestone) {
        throw new AppError('NOT_FOUND', 'Milestone not found');
      }

      const job = await Job.findById(milestone.jobId).session(session);

      if (!job) {
        throw new AppError('NOT_FOUND', 'Job not found');
      }

      if (job.customerId.toString() !== userId.toString()) {
        throw new AppError('FORBIDDEN', 'Only the customer can approve milestones');
      }

      releaseResult = await releaseMilestonePaymentInTransaction(
        milestone,
        job,
        userId,
        approvalNote,
        session
      );
    });

    if (releaseResult.alreadyReleased) {
      return res.json({
        success: true,
        message: 'This milestone payment has already been released',
        data: {
          milestone: releaseResult.milestone,
          paymentReleased: true,
          alreadyReleased: true,
          jobCompleted: releaseResult.jobCompleted
        }
      });
    }
    // Send notifications only after the database transaction commits.
    try {
      const artisan = await User.findById(releaseResult.job.artisanId);
      const customer = await User.findById(releaseResult.job.customerId);

      if (artisan) {
        await notificationService.send({
          user: artisan,
          type: 'payment_received',
          channels: ['in_app'],
          data: {
            amount: releaseResult.payout.amount,
            jobTitle: releaseResult.job.title,
            jobId: releaseResult.job._id
          }
        });
      }

      if (releaseResult.jobCompleted && customer) {
        await notificationService.send({
          user: customer,
          type: 'job_completed',
          channels: ['in_app'],
          data: {
            jobTitle: releaseResult.job.title,
            jobId: releaseResult.job._id
          }
        });
      }
    } catch (notificationError) {
      console.error(
        '[approveMilestone] Notification failed:',
        notificationError.message
      );
    }

    return res.json({
      success: true,
      message: 'Milestone approved and payment released',
      data: {
        milestone: releaseResult.milestone,
        paymentReleased: true,
        payoutTransactionId: releaseResult.payout._id,
        jobCompleted: releaseResult.jobCompleted
      }
    });

  } catch (error) {
    next(error);
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};
// ==========================================
// CUSTOMER REQUESTS REVISION
// ==========================================
exports.requestRevision = async (req, res, next) => {
  try {
    const { milestoneId } = req.params;
    const { reason } = req.body;
    const userId = req.user._id;

    const milestone = await Milestone.findById(milestoneId);
    if (!milestone) {
      throw new AppError('NOT_FOUND', 'Milestone not found');
    }

    const job = await Job.findById(milestone.jobId);
    if (!job) {
      throw new AppError('NOT_FOUND', 'Job not found');
    }

    if (job.customerId.toString() !== userId.toString()) {
      throw new AppError('FORBIDDEN', 'Only the customer can request revisions');
    }

    if (milestone.status !== 'completed') {
      throw new AppError('INVALID_STATUS', 'Can only request revision for completed milestones');
    }

    milestone.status = 'revision_requested';
    milestone.revisionRequest = {
      requestedAt: new Date(),
      requestedBy: userId,
      reason: reason?.trim()
    };
    milestone.updatedAt = new Date();
    await milestone.save();

    // Notify artisan
    try {
      const artisan = await User.findById(job.artisanId);
      const customer = await User.findById(userId);
      if (artisan) {
        await notificationService.send({
          user: artisan,
          type: 'milestone_revision',
          channels: ['in_app'],
          data: {
            milestoneTitle: milestone.title,
            jobTitle: job.title,
            jobId: job._id,
            reason: reason,
            customerId: userId,
            customerName: customer?.fullName
          }
        });
      }
    } catch (e) {
      console.error('[requestRevision] Notification failed:', e.message);
    }

    res.json({
      success: true,
      message: 'Revision requested',
      data: { milestone }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// GET MILESTONE PROGRESS
// ==========================================
exports.getMilestoneProgress = async (req, res, next) => {
  try {
    const { jobId } = req.params;

    const job = await Job.findById(jobId);
    if (!job) {
      throw new AppError('NOT_FOUND', 'Job not found');
    }

    const milestones = await Milestone.find({ jobId }).sort({ order: 1 });
    const progress = await Milestone.calculateProgress(jobId);
    const totalReleased = await Milestone.getTotalReleased(jobId);

    // Determine current active milestone
    let currentMilestone = null;
    for (const m of milestones) {
      if (['pending', 'in_progress', 'completed', 'revision_requested'].includes(m.status)) {
        currentMilestone = m;
        break;
      }
    }

    res.json({
      success: true,
      data: {
        milestones,
        progress,
        totalReleased,
        totalBudget: job.budget,
        remainingBudget: job.budget - totalReleased,
        currentMilestone,
        isComplete: progress === 100
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// HELPER: Release milestone payment safely
// ==========================================
async function releaseMilestonePaymentInTransaction(
  milestone,
  job,
  userId,
  approvalNote,
  session
) {
  const now = new Date();

  // Confirm this is a milestone-based job.
  if (!job.hasMilestones) {
    throw new AppError(
      'INVALID_STATUS',
      'This job is not configured for milestone payments'
    );
  }

  // Confirm the milestone belongs to this job.
  if (milestone.jobId.toString() !== job._id.toString()) {
    throw new AppError('INVALID_STATUS', 'Milestone does not belong to this job');
  }

  // Verify the original funding transaction.
  if (
    !milestone.fundingTransactionId ||
    !job.transactionId ||
    milestone.fundingTransactionId.toString() !== job.transactionId.toString()
  ) {
    throw new AppError(
      'INVALID_STATUS',
      'Milestone funding transaction does not match the job payment'
    );
  }

  const originalFunding = await Transaction.findById(
    job.transactionId
  ).session(session);

  if (
    !originalFunding ||
    originalFunding.type !== 'payment' ||
    originalFunding.jobId.toString() !== job._id.toString() ||
    originalFunding.payerId.toString() !== job.customerId.toString() ||
    originalFunding.payeeId.toString() !== job.artisanId.toString()
  ) {
    throw new AppError(
      'INVALID_STATUS',
      'Original milestone funding transaction is invalid'
    );
  }

  // Handle repeated requests safely.
  // A released milestone must have a matching payout and wallet debit.
  if (milestone.status === 'released' || milestone.releaseTransactionId) {
    if (!milestone.releaseTransactionId) {
      throw new AppError(
        'INVALID_STATUS',
        'Milestone is marked released but has no release transaction'
      );
    }

    const existingPayout = await Transaction.findById(
      milestone.releaseTransactionId
    ).session(session);

    if (
      !existingPayout ||
      existingPayout.type !== 'payout' ||
      existingPayout.status !== 'released' ||
      existingPayout.jobId.toString() !== job._id.toString() ||
      existingPayout.payeeId.toString() !== job.artisanId.toString() ||
      existingPayout.metadata?.milestoneId !== milestone._id.toString() ||
      Math.abs(Number(existingPayout.amount) - Number(milestone.artisanAmount)) > 0.01
    ) {
      throw new AppError(
        'INVALID_STATUS',
        'Milestone release transaction is missing or inconsistent'
      );
    }

    const existingWallet = await Wallet.findOne({
      artisanId: job.artisanId
    }).session(session);

    const hasDebit = existingWallet?.transactions?.some(
      item =>
        item.transaction.toString() === existingPayout._id.toString() &&
        item.type === 'debit'
    );

    if (!hasDebit) {
      throw new AppError(
        'INVALID_STATUS',
        'Milestone payout exists but the wallet debit is missing'
      );
    }

    if (
      milestone.status !== 'released' ||
      Math.abs(Number(milestone.releasedAmount) - Number(milestone.amount)) > 0.01
    ) {
      throw new AppError(
        'INVALID_STATUS',
        'Milestone release records are inconsistent'
      );
    }

    return {
      alreadyReleased: true,
      milestone,
      jobCompleted: job.status === 'completed'
    };
  }

  // Block new milestone payouts for cancelled jobs.
  if (job.status === 'cancelled') {
    throw new AppError(
      'INVALID_STATUS',
      'Milestone payment cannot be released for a cancelled job'
    );
  }

  // Block new milestone payouts whenever a dispute exists.
  // Dispute settlement for milestone jobs is not yet implemented.
  if (job.dispute && job.dispute.status) {
    throw new AppError(
      'INVALID_STATUS',
      'Milestone payment is blocked because this job has a dispute record'
    );
  }

  // Only release funds while the job has an eligible payment state.
  if (!['paid', 'partially_released'].includes(job.paymentStatus)) {
    throw new AppError(
      'INVALID_STATUS',
      `Job payment status does not allow milestone release: ${job.paymentStatus}`
    );
  }

  // Allow recovery of an older approved milestone that was not actually paid.
  if (!['completed', 'approved'].includes(milestone.status)) {
    throw new AppError(
      'INVALID_STATUS',
      `Cannot release payment for a milestone with status: ${milestone.status}`
    );
  }

  // A new payout requires the original funding payment to remain successful.
  if (originalFunding.status !== 'success') {
    throw new AppError(
      'INVALID_STATUS',
      'Original funding payment is not in a releasable state'
    );
  }

  const grossAmount = Number(milestone.amount);
  const artisanAmount = Number(milestone.artisanAmount);

  if (
    !Number.isFinite(grossAmount) ||
    !Number.isFinite(artisanAmount) ||
    grossAmount <= 0 ||
    artisanAmount <= 0 ||
    artisanAmount > grossAmount
  ) {
    throw new AppError(
      'INVALID_STATUS',
      'Milestone payment amounts are invalid'
    );
  }

  // The artisan's pending wallet balance must already contain this amount.
  const wallet = await Wallet.findOne({
    artisanId: job.artisanId
  }).session(session);

  if (!wallet) {
    throw new AppError('NOT_FOUND', 'Artisan wallet not found');
  }

  if (Number(wallet.pendingBalance) + 0.001 < artisanAmount) {
    throw new AppError(
      'INVALID_STATUS',
      'Insufficient pending wallet balance for this milestone payout'
    );
  }

  // Create a separate payout transaction for this milestone.
  const payout = new Transaction({
    jobId: job._id,
    payerId: job.customerId,
    payeeId: job.artisanId,
    amount: artisanAmount,
    platformFee: 0,
    artisanAmount,
    netAmount: artisanAmount,
    type: 'payout',
    status: 'released',
    paymentMethod: 'none',
    currency: originalFunding.currency || 'NGN',
    description: `Milestone payout: ${milestone.title}`,
    metadata: {
      milestoneId: milestone._id.toString(),
      fundingTransactionId: originalFunding._id.toString(),
      milestoneTitle: milestone.title,
      milestoneOrder: milestone.order,
      grossMilestoneAmount: grossAmount
    },
    releasedAt: now
  });

  await payout.save({ session });

  // Atomically move the artisan's share from pending to available balance.
  // The payout transaction ID makes this debit unique to this milestone.
  const updatedWallet = await Wallet.findOneAndUpdate(
    {
      _id: wallet._id,
      pendingBalance: { $gte: artisanAmount },
      transactions: {
        $not: {
          $elemMatch: {
            transaction: payout._id,
            type: 'debit'
          }
        }
      }
    },
    {
      $inc: {
        pendingBalance: -artisanAmount,
        balance: artisanAmount
      },
      $push: {
        transactions: {
          transaction: payout._id,
          type: 'debit'
        }
      }
    },
    {
      new: true,
      session,
      runValidators: true
    }
  );

  if (!updatedWallet) {
    throw new AppError(
      'INVALID_STATUS',
      'Wallet balance could not be released safely'
    );
  }

  // Record the milestone's release.
  milestone.status = 'released';
  milestone.approvedAt = milestone.approvedAt || now;
  milestone.approvedBy = milestone.approvedBy || userId;

  if (typeof approvalNote === 'string' && approvalNote.trim()) {
    milestone.approvalNote = approvalNote.trim();
  }

  milestone.releaseTransactionId = payout._id;
  milestone.releasedAmount = grossAmount;
  milestone.releasedAt = now;
  milestone.updatedAt = now;

  await milestone.save({ session });

  // Check whether every milestone for this job has now been released.
  const allMilestones = await Milestone.find({
    jobId: job._id
  }).session(session);

  const allReleased =
    allMilestones.length > 0 &&
    allMilestones.every(item => item.status === 'released');

  const totalReleased = allMilestones.reduce(
    (sum, item) => sum + Number(item.releasedAmount || 0),
    0
  );

  if (totalReleased > Number(job.budget) + 0.01) {
    throw new AppError(
      'INVALID_STATUS',
      'Released milestone total exceeds the job budget'
    );
  }

  const jobWasAlreadyCompleted = job.status === 'completed';
  const jobJustCompleted = allReleased && !jobWasAlreadyCompleted;

  if (allReleased && Math.abs(totalReleased - Number(job.budget)) > 0.01) {
    throw new AppError(
      'INVALID_STATUS',
      'All milestones are marked released but their total does not match the job budget'
    );
  }

  // Update job and original funding payment only when appropriate.
  if (allReleased) {
    job.paymentStatus = 'released';

    if (job.status !== 'completed') {
      job.status = 'completed';
      job.completedAt = now;
    }

    job.releasedAt = now;

    originalFunding.status = 'released';
    originalFunding.releasedAt = now;

    await originalFunding.save({ session });

    if (jobJustCompleted) {
      await Favorite.findOneAndUpdate(
        {
          customerId: job.customerId,
          artisanId: job.artisanId
        },
        {
          $set: {
            hiredBefore: true,
            lastInteractedAt: now
          },
          $inc: {
            hireCount: 1
          }
        },
        {
          upsert: true,
          runValidators: true,
          session
        }
      );
    }
  } else {
    job.paymentStatus = 'partially_released';
  }

  await job.save({ session });

  return {
    alreadyReleased: false,
    milestone,
    payout,
    job,
    jobCompleted: jobJustCompleted
  };
}

// ==========================================
// STEP 3: Create routes/milestoneRoutes.js
// ==========================================
/*
const express = require('express');
const router = express.Router();
const milestoneController = require('../controllers/milestoneController');
const { authenticate } = require('../middleware/auth');

router.post('/job/:jobId', authenticate, milestoneController.createMilestones);
router.get('/job/:jobId', authenticate, milestoneController.getMilestones);
router.get('/job/:jobId/progress', authenticate, milestoneController.getMilestoneProgress);
router.post('/:milestoneId/complete', authenticate, milestoneController.completeMilestone);
router.post('/:milestoneId/approve', authenticate, milestoneController.approveMilestone);
router.post('/:milestoneId/revision', authenticate, milestoneController.requestRevision);

module.exports = router;
*/

// ==========================================
// STEP 4: Add to app.js
// ==========================================
/*
// Add this line with other routes:
app.use('/api/milestones', require('./routes/milestoneRoutes'));
*/

// ==========================================
// STEP 5: Add to models/index.js
// ==========================================
/*
const Milestone = require('./Milestone');

module.exports = {
  // ... existing exports ...
  Milestone
};
*/

// ==========================================
// STEP 6: Add hasMilestones field to Job model
// In models/Job.js, add inside schema:
// ==========================================
/*
hasMilestones: {
  type: Boolean,
  default: false
},
*/

// ==========================================
// STEP 7: Modify payment flow for milestone jobs
// In paymentController.js initializePayment(), check if job has milestones:
// ==========================================
/*
// ADD at start of initializePayment:
if (job.hasMilestones) {
  throw new AppError(
    'JOB_HAS_MILESTONES',
    'This job uses milestone-based payments. Please use the milestone payment endpoints.'
  );
}
*/

module.exports = {
  createMilestones: exports.createMilestones,
  getMilestones: exports.getMilestones,
  completeMilestone: exports.completeMilestone,
  approveMilestone: exports.approveMilestone,
  requestRevision: exports.requestRevision,
  getMilestoneProgress: exports.getMilestoneProgress
};
