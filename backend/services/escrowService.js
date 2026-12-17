const { AppError } = require('../utils/errorHandler');
const mongoose = require('mongoose');
const { Job, Transaction, Wallet } = require('../models');

// Round monetary amounts to two decimal places.
const roundMoney = (amount) => Math.round(Number(amount) * 100) / 100;

// Create errors that controllers can identify.
function escrowError(code, message) {
  return new AppError(code, message);
}

/**
 * Perform the escrow release inside an existing MongoDB transaction.
 *
 * The wallet, payment transaction and job are updated together.
 * If any update fails, the database transaction must be aborted.
 */
async function releaseEscrowInTransaction({
  jobId,
  session,
  allowDisputedJob
}) {
  // 1. Find the job.
  const job = await Job.findById(jobId).session(session);

    if (!job) {
      throw escrowError('JOB_NOT_FOUND', 'Job not found.');
    }
  // Milestone jobs must use individual milestone releases.
  // Never release their entire escrow through this service.
  if (job.hasMilestones) {
    throw escrowError(
      'MILESTONE_RELEASE_REQUIRED',
      'This job uses milestone payments. Funds must be released through the milestone approval process.'
    );
  }
  const transactionQuery = job.transactionId
    ? { _id: job.transactionId }
    : {
        jobId: job._id,
        type: 'payment',
        status: { $in: ['success', 'released'] }
      };

  const transaction = await Transaction.findOne(transactionQuery)
    .sort({ createdAt: -1 })
    .session(session);

  if (!transaction || transaction.type !== 'payment') {
    throw escrowError(
      'TRANSACTION_NOT_FOUND',
      'The original payment transaction could not be found.'
    );
  }

  if (transaction.jobId.toString() !== job._id.toString()) {
    throw escrowError(
      'TRANSACTION_MISMATCH',
      'The payment transaction does not belong to this job.'
    );
  }

  if (
    job.transactionId &&
    transaction._id.toString() !== job.transactionId.toString()
  ) {
    throw escrowError(
      'TRANSACTION_MISMATCH',
      'The payment does not match the job transaction.'
    );
  }

  // 3. Confirm that the payment belongs to this job's artisan.
  if (
    !job.artisanId ||
    !transaction.payeeId ||
    job.artisanId.toString() !== transaction.payeeId.toString()
  ) {
    throw escrowError(
      'ARTISAN_MISMATCH',
      'The payment recipient does not match the job artisan.'
    );
  }

  // 4. Find the artisan wallet.
  const wallet = await Wallet.findOne({
    artisanId: transaction.payeeId
  }).session(session);

  if (!wallet) {
    throw escrowError(
      'WALLET_NOT_FOUND',
      'Artisan wallet not found. Escrow cannot be released.'
    );
  }

  // 5. Handle an already completed release safely.
  // Never credit the wallet again for an already released payment.
  if (
    job.paymentStatus === 'released' &&
    transaction.status === 'released'
  ) {
    const confirmedReleaseDebit = (wallet.transactions || []).some(
      (entry) =>
        entry.transaction &&
        entry.transaction.toString() === transaction._id.toString() &&
        entry.type === 'debit'
    );

    if (!confirmedReleaseDebit) {
      throw escrowError(
        'ESCROW_STATE_INCONSISTENT',
        'Payment is marked released, but the wallet release debit is missing. Manual reconciliation is required.'
      );
    }

    return {
      alreadyReleased: true,
      job,
      transaction,
      wallet
    };
  }

  // One record says released while the other does not.
  // Stop rather than risk paying twice or concealing inconsistent records.
  if (
    job.paymentStatus === 'released' ||
    transaction.status === 'released'
  ) {
    throw escrowError(
      'ESCROW_STATE_INCONSISTENT',
      'Job and payment release statuses do not match. Manual reconciliation is required.'
    );
  }

  // 6. Check that the payment is eligible for release.
  if (job.paymentStatus !== 'paid') {
    throw escrowError(
      'INVALID_PAYMENT_STATUS',
      `Job payment status is ${job.paymentStatus}, not paid.`
    );
  }

  if (transaction.status !== 'success') {
    throw escrowError(
      'INVALID_TRANSACTION_STATUS',
      `Payment transaction status is ${transaction.status}, not success.`
    );
  }

  // Customers can release only completed jobs.
  // An authorised administrator resolving a dispute can also release
  // a non-cancelled job.
  if (allowDisputedJob) {
    if (job.status === 'cancelled') {
      throw escrowError(
        'JOB_CANCELLED',
        'A cancelled job cannot have its escrow released.'
      );
    }
  } else if (job.status !== 'completed') {
    throw escrowError(
      'JOB_NOT_COMPLETED',
      'The job must be completed before escrow can be released.'
    );
  }

  // 7. Calculate the exact artisan amount.
  const amount = roundMoney(transaction.artisanAmount);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw escrowError(
      'INVALID_RELEASE_AMOUNT',
      'The artisan payment amount is invalid.'
    );
  }

  // 8. Check whether this payment already has a release debit.
  const existingDebit = (wallet.transactions || []).some((entry) => (
    entry.transaction &&
    entry.transaction.toString() === transaction._id.toString() &&
    entry.type === 'debit'
  ));

  if (existingDebit) {
    throw escrowError(
      'ESCROW_STATE_INCONSISTENT',
      'A release debit already exists, but the payment is not marked as released.'
    );
  }

  if (Number(wallet.pendingBalance || 0) < amount) {
    throw escrowError(
      'INSUFFICIENT_PENDING_BALANCE',
      'The artisan wallet does not have sufficient pending balance.'
    );
  }

  const releasedAt = new Date();

  // 9. Move the money from pending to available balance.
  // The database filter independently protects against duplicate releases.
  const updatedWallet = await Wallet.findOneAndUpdate(
    {
      _id: wallet._id,
      pendingBalance: { $gte: amount },
      transactions: {
        $not: {
          $elemMatch: {
            transaction: transaction._id,
            type: 'debit'
          }
        }
      }
    },
    {
      $inc: {
        pendingBalance: -amount,
        balance: amount
      },
      $push: {
        transactions: {
          transaction: transaction._id,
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
    throw escrowError(
      'WALLET_RELEASE_FAILED',
      'The wallet could not be safely updated. No release was completed.'
    );
  }

  // 10. Mark the original payment as released.
  const releasedTransaction = await Transaction.findOneAndUpdate(
    {
      _id: transaction._id,
      jobId: job._id,
      type: 'payment',
      status: 'success'
    },
    {
      $set: {
        status: 'released',
        releasedAt
      }
    },
    {
      new: true,
      session
    }
  );

  if (!releasedTransaction) {
    throw escrowError(
      'TRANSACTION_RELEASE_FAILED',
      'The payment transaction could not be marked as released.'
    );
  }

  // 11. Mark the job as released.
  const jobFilter = {
    _id: job._id,
    paymentStatus: 'paid'
  };

  if (job.transactionId) {
    jobFilter.transactionId = transaction._id;
  }

  if (allowDisputedJob) {
    jobFilter.status = { $ne: 'cancelled' };
  } else {
    jobFilter.status = 'completed';
  }

  const updatedJob = await Job.findOneAndUpdate(
    jobFilter,
    {
      $set: {
        paymentStatus: 'released',
        transactionId: transaction._id,
        releasedAt,
        ...(allowDisputedJob ? { status: 'completed' } : {})
      }
    },
    {
      new: true,
      session,
      runValidators: true
    }
  );

  if (!updatedJob) {
    throw escrowError(
      'JOB_RELEASE_FAILED',
      'The job could not be marked as released.'
    );
  }

  return {
    alreadyReleased: false,
    job: updatedJob,
    transaction: releasedTransaction,
    wallet: updatedWallet
  };
}

/**
 * Public escrow release function.
 *
 * If a controller supplies a session, it must already be inside
 * a MongoDB transaction. Otherwise, this service creates and manages
 * its own transaction.
 */
async function releaseEscrow({
  jobId,
  session = null,
  allowDisputedJob = false
}) {
  if (!jobId) {
    throw escrowError('INVALID_JOB_ID', 'A job ID is required.');
  }

  if (session) {
    if (!session.inTransaction()) {
      throw escrowError(
        'INVALID_SESSION',
        'The supplied database session must already have an active transaction.'
      );
    }

    return releaseEscrowInTransaction({
      jobId,
      session,
      allowDisputedJob
    });
  }

  const ownSession = await mongoose.startSession();

  try {
    let result;

    await ownSession.withTransaction(async () => {
      result = await releaseEscrowInTransaction({
        jobId,
        session: ownSession,
        allowDisputedJob
      });
    });

    return result;
  } finally {
    await ownSession.endSession();
  }
}

module.exports = {
  releaseEscrow
};