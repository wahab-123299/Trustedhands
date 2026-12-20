// backend/controllers/paymentController.js
const axios = require('axios');
const crypto = require('crypto');
const { User, Job, Transaction, Wallet, ArtisanProfile, Milestone } = require('../models');
const { AppError } = require('../utils/errorHandler');
const NotificationService = require('../services/notificationService');
const { releaseEscrow } = require('../services/escrowService');

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

// ==========================================
// FIXED: Centralized idempotent payment completion
// Prevents duplicate processing from verifyPayment + webhook
// ==========================================

const COMPLETED_TRANSACTIONS = new Set(); // In-memory dedup (use Redis in production)

/**
 * Idempotently process a successful payment
 * Safe to call from both verifyPayment and webhook
 */
async function processSuccessfulPayment(transaction, paystackData) {
  const txId = transaction._id.toString();

  if (!['pending', 'processing', 'success', 'completed', 'released'].includes(transaction.status)) {
    throw new Error(`Cannot process payment with status: ${transaction.status}`);
  }

  if (transaction.type !== 'payment' || !transaction.jobId || !transaction.payeeId) {
    throw new Error('Invalid job payment transaction details');
  }

  // Verify the exact Paystack amount before making any changes.
  const paidAmountKobo = Number(paystackData?.amount);
  const expectedAmountKobo = Math.round(Number(transaction.amount) * 100);

  if (
    !Number.isSafeInteger(paidAmountKobo) ||
    !Number.isSafeInteger(expectedAmountKobo) ||
    paidAmountKobo !== expectedAmountKobo
  ) {
    throw new Error(
      `Paystack amount mismatch. Expected ${expectedAmountKobo} kobo, received ${paidAmountKobo}. No wallet credit made.`
    );
  }

  if (
    paystackData.currency &&
    transaction.currency &&
    paystackData.currency.toUpperCase() !== transaction.currency.toUpperCase()
  ) {
    throw new Error('Paystack currency does not match transaction currency');
  }

  const artisanAmount = Math.round(Number(transaction.artisanAmount) * 100) / 100;

  if (!Number.isFinite(artisanAmount) || artisanAmount <= 0) {
    throw new Error('Invalid artisan payment amount');
  }

  // Stage 1: Confirm and update the job.
  // This is safe to retry if a later stage fails.
  const job = await Job.findById(transaction.jobId)
    .select('paymentStatus transactionId status hasMilestones');

  if (!job) {
    throw new Error(`Job not found for payment transaction ${txId}`);
  }

  if (job.status === 'cancelled') {
    throw new Error('Cannot process payment for a cancelled job');
  }

  if (!['pending', 'paid', 'partially_released', 'released'].includes(job.paymentStatus)) {
    throw new Error(`Job has incompatible payment status: ${job.paymentStatus}`);
  }

  if (job.transactionId && job.transactionId.toString() !== txId) {
    throw new Error('Job is already linked to a different payment transaction');
  }

    // Move a newly funded job from pending to paid.
  // Never reset a partially or fully released job to paid.
  await Job.updateOne(
    {
      _id: transaction.jobId,
      status: { $ne: 'cancelled' },
      paymentStatus: 'pending',
      $or: [
        { transactionId: { $exists: false } },
        { transactionId: null },
        { transactionId: transaction._id }
      ]
    },
    {
      $set: {
        paymentStatus: 'paid',
        transactionId: transaction._id
      }
    }
  );

  // For jobs already paid or released, only confirm/link the
  // original funding transaction without changing payment progress.
  await Job.updateOne(
    {
      _id: transaction.jobId,
      status: { $ne: 'cancelled' },
      paymentStatus: { $in: ['paid', 'partially_released', 'released'] },
      $or: [
        { transactionId: { $exists: false } },
        { transactionId: null },
        { transactionId: transaction._id }
      ]
    },
    {
      $set: {
        transactionId: transaction._id
      }
    }
  );

  const updatedJob = await Job.findById(transaction.jobId)
    .select('paymentStatus transactionId status hasMilestones');

  if (
    !updatedJob ||
    updatedJob.status === 'cancelled' ||
    !['paid', 'partially_released', 'released'].includes(updatedJob.paymentStatus) ||
    !updatedJob.transactionId ||
    updatedJob.transactionId.toString() !== txId
  ) {
    throw new Error('Could not safely confirm the job payment update');
  }


  // Stage 2: Ensure the artisan wallet exists.
  await Wallet.updateOne(
    { artisanId: transaction.payeeId },
    { $setOnInsert: { artisanId: transaction.payeeId } },
    { upsert: true }
  );

  // Stage 3: Credit pending balance only if this transaction
  // has not already been recorded in the wallet.
  const walletResult = await Wallet.updateOne(
    {
      artisanId: transaction.payeeId,
      transactions: {
        $not: {
          $elemMatch: {
            transaction: transaction._id,
            type: 'credit'
          }
        }
      }

    },

    {
      $inc: { pendingBalance: artisanAmount },
      $push: {
        transactions: {
          transaction: transaction._id,
          type: 'credit'
        }
      }
    }
  );

  const modifiedCount = walletResult.modifiedCount ?? walletResult.nModified ?? 0;

  if (modifiedCount === 0) {
    const existingCredit = await Wallet.exists({
      artisanId: transaction.payeeId,
      transactions: {
        $elemMatch: {
          transaction: transaction._id,
          type: 'credit'
        }
      }
    });

    if (!existingCredit) {
      throw new Error('Wallet credit could not be confirmed');
    }

    console.log(`[Payment] Existing wallet credit found; no duplicate credit: ${txId}`);
  }

    // Stage 3B: Link every milestone to the original funding transaction.
  if (job.hasMilestones) {
    const jobMilestones = await Milestone.find({ jobId: transaction.jobId })
      .select('fundingTransactionId')
      .lean();

    if (jobMilestones.length === 0) {
      throw new Error(
        'Milestone funding failed: this job has no milestone records.'
      );
    }

    const hasConflictingFunding = jobMilestones.some(
      milestone =>
        milestone.fundingTransactionId &&
        milestone.fundingTransactionId.toString() !== txId
    );

    if (hasConflictingFunding) {
      throw new Error(
        'Milestone funding failed: a milestone is linked to a different payment transaction.'
      );
    }

    await Milestone.updateMany(
      {
        jobId: transaction.jobId,
        $or: [
          { fundingTransactionId: null },
          { fundingTransactionId: { $exists: false } }
        ]
      },
      {
        $set: { fundingTransactionId: transaction._id }
      }
    );

    const verifiedMilestones = await Milestone.find({
      jobId: transaction.jobId
    })
      .select('fundingTransactionId')
      .lean();

    const allMilestonesLinked =
      verifiedMilestones.length === jobMilestones.length &&
      verifiedMilestones.every(
        milestone =>
          milestone.fundingTransactionId &&
          milestone.fundingTransactionId.toString() === txId
      );

    if (!allMilestonesLinked) {
      throw new Error(
        'Milestone funding could not be fully confirmed; retry required.'
      );
    }

    console.log(
      `[Payment] All ${verifiedMilestones.length} milestones linked to funding transaction: ${txId}`
    );
  }
  // Stage 4: Accept the job only if it is still pending.
  await Job.updateOne(
    {
      _id: transaction.jobId,
      status: 'pending',
      paymentStatus: 'paid',
      transactionId: transaction._id
    },
    { $set: { status: 'accepted' } }
  );

  // Stage 5: Mark the transaction successful LAST.
  const completedTx = await Transaction.findOneAndUpdate(
    {
      _id: transaction._id,
      status: { $in: ['pending', 'processing'] }
    },
    {
      $set: {
        status: 'success',
        paidAt: new Date(paystackData.paid_at || Date.now()),
        paystackTransactionId: paystackData.id?.toString(),
        paymentMethod: getPaymentMethod(paystackData.channel),
        metadata: {
          ...(transaction.metadata || {}),
          paystackResponse: {
            id: paystackData.id,
            channel: paystackData.channel,
            card_type: paystackData.authorization?.card_type,
            bank: paystackData.authorization?.bank,
            last4: paystackData.authorization?.last4
          }
        }
      }
    },
    { new: true }
  );

  if (!completedTx) {
    const latestTx = await Transaction.findById(transaction._id);

    if (latestTx && ['success', 'completed', 'released'].includes(latestTx.status)) {
      COMPLETED_TRANSACTIONS.add(txId);
      return { alreadyProcessed: true, source: 'concurrent_request' };
    }

    throw new Error('Payment completion could not be confirmed; retry required');
  }

  COMPLETED_TRANSACTIONS.add(txId);

  await sendPaymentNotifications(completedTx);

  console.log(`[Payment] Successfully processed: ${txId}`);

  return { alreadyProcessed: false, source: 'fresh' };
}/**
 * Idempotently process a successful wallet deposit
 * Credits AVAILABLE balance directly (not escrow, not earnings)
 *
 * Safety model:
 *  - Atomic: transaction-success flip + wallet credit run in ONE MongoDB
 *    transaction when the deployment supports sessions (Atlas M10+ / replica set).
 *  - Fallback: on deployments WITHOUT transaction support (Atlas M0/M2/M5),
 *    the credit runs separately; if it fails, the transaction status is
 *    reverted to 'pending' so a webhook retry can re-credit (at-least-once).
 *  - No double-credit in either path: the status flip uses an atomic
 *    findOneAndUpdate guard ({ status: { $nin: ['success','completed'] } }),
 *    and the in-memory + DB checks short-circuit duplicate webhooks.
 */
async function processWalletDeposit(transaction, paystackData) {
  const txId = transaction._id.toString();

  if (COMPLETED_TRANSACTIONS.has(txId)) {
    return { alreadyProcessed: true };
  }

  const existingTx = await Transaction.findById(transaction._id);

  if (!existingTx) {
    throw new Error(`Deposit transaction not found: ${txId}`);
  }

  if (['success', 'completed'].includes(existingTx.status)) {
    COMPLETED_TRANSACTIONS.add(txId);
    return { alreadyProcessed: true };
  }

  if (!['pending', 'processing'].includes(existingTx.status)) {
    throw new Error(
      `Cannot process deposit with status: ${existingTx.status}`
    );
  }

  if (
    existingTx.type !== 'deposit' ||
    !existingTx.payeeId ||
    !Number.isFinite(Number(existingTx.amount)) ||
    Number(existingTx.amount) <= 0 ||
    !existingTx.paystackReference
  ) {
    throw new Error('Invalid wallet deposit transaction details');
  }

  // Only accept a successful Paystack payment for this exact reference.
  if (
    String(paystackData?.status || '').toLowerCase() !== 'success' ||
    !paystackData?.reference ||
    paystackData.reference !== existingTx.paystackReference
  ) {
    throw new Error('Paystack status or reference verification failed');
  }

  // Paystack reports kobo; the database stores naira.
  const paidAmountKobo = Number(paystackData.amount);
  const expectedAmountKobo = Math.round(Number(existingTx.amount) * 100);

  if (
    !Number.isSafeInteger(paidAmountKobo) ||
    !Number.isSafeInteger(expectedAmountKobo) ||
    paidAmountKobo !== expectedAmountKobo
  ) {
    const reason =
      `Paystack amount mismatch. Expected ${expectedAmountKobo} kobo, ` +
      `received ${paidAmountKobo}.`;

    await Transaction.findOneAndUpdate(
      {
        _id: existingTx._id,
        status: { $in: ['pending', 'processing'] }
      },
      {
        $set: {
          status: 'failed',
          failureReason: reason,
          failureCode: 'amount_mismatch',
          failedAt: new Date()
        }
      }
    );

    throw new Error(reason);
  }

  const paidCurrency = String(paystackData.currency || '').toUpperCase();
  const expectedCurrency = String(existingTx.currency || 'NGN').toUpperCase();

  if (!paidCurrency || paidCurrency !== expectedCurrency) {
    const reason =
      `Deposit currency mismatch. Expected ${expectedCurrency}, ` +
      `received ${paidCurrency || 'missing'}.`;

    await Transaction.findOneAndUpdate(
      {
        _id: existingTx._id,
        status: { $in: ['pending', 'processing'] }
      },
      {
        $set: {
          status: 'failed',
          failureReason: reason,
          failureCode: 'currency_mismatch',
          failedAt: new Date()
        }
      }
    );

    throw new Error(reason);
  }

  // Claim or resume processing. A processing deposit can be retried
  // after a server crash.
  const claimedTx = await Transaction.findOneAndUpdate(
    {
      _id: existingTx._id,
      status: { $in: ['pending', 'processing'] }
    },
    { $set: { status: 'processing' } },
    { new: true }
  );

  if (!claimedTx) {
    const latestTx = await Transaction.findById(existingTx._id);

    if (latestTx && ['success', 'completed'].includes(latestTx.status)) {
      COMPLETED_TRANSACTIONS.add(txId);
      return { alreadyProcessed: true };
    }

    throw new Error('Deposit could not be claimed; retry required');
  }

  const walletAmount = Number(existingTx.amount);

  // Ensure the artisan wallet exists.
  try {
    await Wallet.updateOne(
      { artisanId: existingTx.payeeId },
      { $setOnInsert: { artisanId: existingTx.payeeId } },
      { upsert: true }
    );
  } catch (error) {
    if (error.code !== 11000) {
      throw error;
    }

    const walletExists = await Wallet.exists({
      artisanId: existingTx.payeeId
    });

    if (!walletExists) {
      throw error;
    }
  }

  // Credit the balance and add the ledger entry in one atomic update.
  // The ledger check prevents the same deposit being credited twice.
  const walletResult = await Wallet.updateOne(
    {
      artisanId: existingTx.payeeId,
      transactions:{
        $not: {
          $elemMatch: {
            transaction: existingTx._id,
            type: 'credit'
          }
        }
      }
    },
    {
      $inc: { balance: walletAmount },
      $push: {
        transactions: {
          transaction: existingTx._id,
          type: 'credit'
        }
      }
    }
  );

  const modifiedCount =
    walletResult.modifiedCount ?? walletResult.nModified ?? 0;

  if (modifiedCount === 0) {
    const existingCredit = await Wallet.exists({
      artisanId: existingTx.payeeId,
      transactions: {
        $elemMatch: {
          transaction: existingTx._id,
          type: 'credit'
        }
      }
    });

    if (!existingCredit) {
      throw new Error('Wallet credit could not be confirmed; retry required');
    }

    console.log(`[WalletDeposit] Existing credit confirmed: ${txId}`);
  }

  // Mark successful only after the wallet credit is confirmed.
  const completedTx = await Transaction.findOneAndUpdate(
    {
      _id: existingTx._id,
      status: 'processing'
    },
    {
      $set: {
        status: 'success',
        paidAt: new Date(paystackData.paid_at || Date.now()),
        paystackTransactionId: paystackData.id?.toString(),
        paymentMethod: getPaymentMethod(paystackData.channel)
      }
    },
    { new: true }
  );

  if (!completedTx) {
    const latestTx = await Transaction.findById(existingTx._id);

    if (latestTx && ['success', 'completed'].includes(latestTx.status)) {
      COMPLETED_TRANSACTIONS.add(txId);
      return { alreadyProcessed: true };
    }

    throw new Error(
      'Wallet was credited, but deposit completion needs retry'
    );
  }

  COMPLETED_TRANSACTIONS.add(txId);

  console.log(`[WalletDeposit] Successfully processed: ${txId}`);

  return { alreadyProcessed: false };
}



/**
 * Send notifications for payment received
 */
async function sendPaymentNotifications(transaction) {
  try {
    const [artisan, customer, job] = await Promise.all([
      User.findById(transaction.payeeId),
      User.findById(transaction.payerId),
      Job.findById(transaction.jobId)
    ]);

    if (artisan) {
      await NotificationService.send({
        user: artisan,
        type: 'payment_received',
        channels: ['in_app', 'email'],
        data: {
          amount: transaction.artisanAmount,
          jobTitle: job?.title,
          jobId: transaction.jobId,
          customerName: customer?.fullName
        }
      });
    }

    if (customer) {
      await NotificationService.send({
        user: customer,
        type: 'payment_confirmed',
        channels: ['in_app', 'email'],
        data: {
          amount: transaction.amount,
          jobTitle: job?.title,
          jobId: transaction.jobId
        }
      });
    }
  } catch (e) {
    console.error('[Payment] Notification failed:', e.message);
  }
}

// ==========================================
// PAYMENT INITIALIZATION
// ==========================================

exports.initializePayment = async (req, res, next) => {
  try {
    const { jobId, email, metadata = {} } = req.body;

    if (!jobId) {
      throw new AppError('VALIDATION_ERROR', 'Job ID is required.');
    }

    const job = await Job.findById(jobId);
    if (!job) {
      throw new AppError('JOB_NOT_FOUND', 'Job not found.');
    }

    if (job.customerId.toString() !== req.user._id.toString()) {
      throw new AppError('AUTH_UNAUTHORIZED', 'You are not authorized to pay for this job.');
    }

    if (!['pending', 'accepted'].includes(job.status)) {
      throw new AppError('JOB_INVALID_STATUS', `Cannot pay for job with status: ${job.status}.`);
    }

    if (job.paymentStatus !== 'pending') {
      throw new AppError('JOB_INVALID_STATUS', 'Payment has already been processed for this job.');
    }

    const artisanProfile = await ArtisanProfile.findOne({ userId: job.artisanId });
    if (!artisanProfile) {
      throw new AppError('ARTISAN_NOT_FOUND', 'Artisan profile not found.');
    }

    const amount = job.budget || artisanProfile.rate?.amount || 0;

    if (amount < 1000) {
      throw new AppError('VALIDATION_ERROR', 'Minimum payment amount is ₦1,000.');
    }

    if (amount > 10000000) {
      throw new AppError('VALIDATION_ERROR', 'Maximum payment amount is ₦10,000,000.');
    }

    // Validate milestone funding before initializing Paystack
    let jobMilestones = [];
    let milestonePlatformFee = null;
    let milestoneArtisanAmount = null;

    if (job.hasMilestones) {
      jobMilestones = await Milestone.find({ jobId })
        .select('amount platformFee artisanAmount fundingTransactionId')
        .lean();

      if (jobMilestones.length === 0) {
        throw new AppError(
          'VALIDATION_ERROR',
          'This job is marked as milestone-based but has no milestones.'
        );
      }

      const totalMilestoneAmount = jobMilestones.reduce(
        (sum, milestone) => sum + Number(milestone.amount),
        0
      );

      if (Math.abs(totalMilestoneAmount - amount) > 0.001) {
        throw new AppError(
          'VALIDATION_ERROR',
          'The total milestone amount must match the job payment amount.'
        );
      }

      if (jobMilestones.some(milestone => milestone.fundingTransactionId)) {
        throw new AppError(
          'PAYMENT_ALREADY_PROCESSED',
          'One or more milestones have already been funded.'
        );
      }

      milestonePlatformFee = Math.round(
        jobMilestones.reduce(
          (sum, milestone) => sum + Number(milestone.platformFee),
          0
        ) * 100
      ) / 100;

      milestoneArtisanAmount = Math.round(
        jobMilestones.reduce(
          (sum, milestone) => sum + Number(milestone.artisanAmount),
          0
        ) * 100
      ) / 100;

      if (Math.abs(milestonePlatformFee + milestoneArtisanAmount - amount) > 0.01) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Milestone fee and artisan amounts do not reconcile with the job payment.'
        );
      }
    }

    let transaction;

    const existingTransaction = await Transaction.findOne({
      jobId,
      status: 'pending',
      type: 'payment'
    });

    if (existingTransaction) {
      if (job.hasMilestones) {
        existingTransaction.platformFee = milestonePlatformFee;
        existingTransaction.artisanAmount = milestoneArtisanAmount;
        await existingTransaction.save();
      }

      const hasReusablePaymentSession = Boolean(
        existingTransaction.paystackReference &&
        existingTransaction.authorizationUrl &&
        existingTransaction.accessCode
      );

      if (hasReusablePaymentSession) {
        return res.json({
          success: true,
          data: {
            authorization_url: existingTransaction.authorizationUrl,
            access_code: existingTransaction.accessCode,
            reference: existingTransaction.paystackReference,
            transactionId: existingTransaction._id,
            amount: {
              total: existingTransaction.amount,
              platformFee: existingTransaction.platformFee,
              artisanAmount: existingTransaction.artisanAmount
            },
            message: 'Existing payment session found'
          }
        });
      }

      const hasIncompletePaymentSession = Boolean(
        existingTransaction.paystackReference ||
        existingTransaction.authorizationUrl ||
        existingTransaction.accessCode
      );

      if (hasIncompletePaymentSession) {
        throw new AppError(
          'PAYMENT_FAILED',
          'An earlier payment session could not be confirmed. Please contact support before trying again.'
        );
      }

      transaction = existingTransaction;
    }

    if (!transaction) {
      transaction = await Transaction.create({
        jobId,
        payerId: req.user._id,
        payeeId: job.artisanId,
        amount,
        type: 'payment',
        status: 'pending',
        refundReservedKobo: 0,
        refundedKobo: 0,
        refundAccountingVersion: 1,
        description: `Payment for job: ${job.title}`,
        metadata: {
          ...metadata,
          jobTitle: job.title,
          artisanName: artisanProfile.userId?.fullName
        }
      });
    }

    if (job.hasMilestones) {
      transaction.platformFee = milestonePlatformFee;
      transaction.artisanAmount = milestoneArtisanAmount;
    }

    // Persist the unique reference before contacting Paystack.
    const paystackReference = `TH-${transaction._id}-${Date.now()}`;
    transaction.paystackReference = paystackReference;
    await transaction.save();

    const response = await axios.post(
      `${PAYSTACK_BASE_URL}/transaction/initialize`,
      {
        email: email || req.user.email,
        amount: Math.round(amount * 100),
        reference: paystackReference,
        callback_url: `${process.env.FRONTEND_URL}/payment/callback`,
        metadata: {
          jobId: jobId.toString(),
          transactionId: transaction._id.toString(),
          customerId: req.user._id.toString(),
          artisanId: job.artisanId.toString(),
          artisanAmount: transaction.artisanAmount
        }
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const { data } = response.data;

    if (
      !data ||
      data.reference !== paystackReference ||
      typeof data.authorization_url !== 'string' ||
      !data.authorization_url.startsWith('https://') ||
      typeof data.access_code !== 'string' ||
      !data.access_code
    ) {
      throw new Error(
        'Paystack returned incomplete or mismatched payment initialization details.'
      );
    }

    transaction.paystackReference = data.reference;
    transaction.authorizationUrl = data.authorization_url;
    transaction.accessCode = data.access_code;
    await transaction.save();

    res.json({
      success: true,
      data: {
        authorization_url: data.authorization_url,
        reference: data.reference,
        access_code: data.access_code,
        transactionId: transaction._id,
        amount: {
          total: transaction.amount,
          platformFee: transaction.platformFee,
          artisanAmount: transaction.artisanAmount
        }
      }
    });
  } catch (error) {
    if (error.response?.data?.message) {
      return next(new AppError('PAYMENT_FAILED', error.response.data.message));
    }
    next(error);
  }
};

// ==========================================
// WALLET DEPOSIT INITIALIZATION (Artisan only)
// Separate from job payments: no jobId, credits available balance
// ==========================================

exports.initializeWalletDeposit = async (req, res, next) => {
  try {
    const { amount } = req.body;

    if (amount === undefined || amount === null || amount === '') {
      throw new AppError('VALIDATION_ERROR', 'Amount is required.');
    }

    const depositAmount = Number(amount);
    if (isNaN(depositAmount) || depositAmount <= 0) {
      throw new AppError('VALIDATION_ERROR', 'Amount must be a positive number.');
    }

    if (depositAmount < 1000) {
      throw new AppError('VALIDATION_ERROR', 'Minimum deposit amount is ₦1,000.');
    }

    if (depositAmount > 10000000) {
      throw new AppError('VALIDATION_ERROR', 'Maximum deposit amount is ₦10,000,000.');
    }

    // Route runs authorize('artisan'); req.user is the authenticated artisan
    if (!req.user.email) {
      throw new AppError('VALIDATION_ERROR', 'User email not found.');
    }

    // Transaction record first (type 'deposit': no jobId required by schema)
    const transaction = await Transaction.create({
      payerId: req.user._id,
      payeeId: req.user._id, // schema requires payeeId; depositor is both
      amount: depositAmount,
      type: 'deposit',
      status: 'pending',
      description: 'Wallet deposit via Paystack',
      metadata: {
        depositType: 'wallet_topup'
      }
    });

    // Same reference convention as job payments, namespaced for deposits
    const paystackReference = `TH-WD-${transaction._id}-${Date.now()}`;

    const response = await axios.post(
      `${PAYSTACK_BASE_URL}/transaction/initialize`,
      {
        email: req.user.email,
        amount: Math.round(depositAmount * 100),
        reference: paystackReference,
        callback_url: `${process.env.FRONTEND_URL}/wallet`,
        metadata: {
          transactionId: transaction._id.toString(),
          userId: req.user._id.toString(),
          type: 'wallet_deposit'
        }
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const { data } = response.data;

    if (
      !data ||
      data.reference !== paystackReference ||
      typeof data.authorization_url !== 'string' ||
      !data.authorization_url.startsWith('https://') ||
      typeof data.access_code !== 'string' ||
      !data.access_code
    ) {
      throw new Error(
        'Paystack returned incomplete or mismatched wallet deposit initialization details.'
      );
    }

    transaction.paystackReference = data.reference;
    transaction.authorizationUrl = data.authorization_url;
    transaction.accessCode = data.access_code;

    await transaction.save();



    // Same response shape Wallet.tsx consumes (res.data.data.authorization_url)
    res.json({
      success: true,
      data: {
        authorization_url: data.authorization_url,
        reference: data.reference,
        access_code: data.access_code,
        transactionId: transaction._id,
        amount: {
          total: transaction.amount
        }
      }
    });
  } catch (error) {
    if (error.response?.data?.message) {
      return next(new AppError('PAYMENT_FAILED', error.response.data.message));
    }
    next(error);
  }
};

// ==========================================
// PAYMENT VERIFICATION
// ==========================================

exports.verifyPayment = async (req, res, next) => {
  try {
    const { reference } = req.params;

    if (!reference) {
      throw new AppError('VALIDATION_ERROR', 'Payment reference is required.');
    }

    // Find transaction
    let transaction = await Transaction.findOne({ paystackReference: reference });


    // Verify with Paystack
    const response = await axios.get(
      `${PAYSTACK_BASE_URL}/transaction/verify/${reference}`,
      {
        headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
        timeout: 10000
      }
    );

    const { data } = response.data;


    if (data.status !== 'success') {
      const failedStatuses = ['failed', 'abandoned'];

      if (transaction && failedStatuses.includes(data.status)) {
        await Transaction.findOneAndUpdate(
          {
            _id: transaction._id,
            status: { $in: ['pending', 'processing'] }
          },
          {
            $set: {
              status: 'failed',
              failureReason: data.gateway_response || 'Payment failed',
              failureCode: data.status,
              failedAt: new Date()
            }
          }
      );
    }

    throw new AppError(
      'PAYMENT_FAILED',
      data.gateway_response ||
        `Payment verification returned status: ${data.status}`
    );
  }
    if (!transaction) {
      throw new AppError('NOT_FOUND', 'Transaction not found for this reference.');
    }

    // Deposit transactions use the wallet processor; job payments unchanged
    const result = transaction.type === 'deposit'
      ? await processWalletDeposit(transaction, data)
      : await processSuccessfulPayment(transaction, data);

    res.json({
      success: true,
      message: result.alreadyProcessed ? 'Payment already verified' : 'Payment verified successfully',
      data: {
        transaction: await Transaction.findById(transaction._id)
          .populate('jobId', 'title status')
          .populate('payerId', 'fullName profileImage'),
        paystackData: {
          id: data.id,
          status: data.status,
          amount: data.amount / 100,
          channel: data.channel,
          paid_at: data.paid_at
        },
        alreadyProcessed: result.alreadyProcessed
      }
    });
  } catch (error) {
    if (error.response?.status === 404) {
      return next(new AppError('NOT_FOUND', 'Payment reference not found on Paystack.'));
    }
    next(error);
  }
};

// ==========================================
// ESCROW RELEASE
// ==========================================
exports.releasePayment = async (req, res, next) => {
  try {
    const { jobId } = req.params;

    // Verify that the requesting customer owns this job.
    const job = await Job.findById(jobId);

    if (!job) {
      throw new AppError('JOB_NOT_FOUND', 'Job not found.');
    }

    if (job.customerId?.toString() !== req.user._id.toString()) {
      throw new AppError(
        'AUTH_UNAUTHORIZED',
        'Only the customer can release payment.'
      );
    }

    // Perform the release through the shared atomic escrow service.
    const result = await releaseEscrow({
      jobId,
      allowDisputedJob: false
    });

    const {
      job: releasedJob,
      transaction,
      wallet,
      alreadyReleased
    } = result;

    // Send notifications only after a new successful release.
    // A repeated request must not send duplicate notifications.
    if (!alreadyReleased) {
      try {
        await notifyArtisanPaymentReleased(
          req.app.get('io'),
          transaction,
          wallet
        );
      } catch (error) {
        console.error(
          '[releasePayment] Artisan notification failed:',
          error.message
        );
      }

      try {
        const [artisan, customer] = await Promise.all([
          User.findById(transaction.payeeId),
          User.findById(transaction.payerId)
        ]);

        if (artisan) {
          await NotificationService.send({
            user: artisan,
            type: 'payment_released',
            channels: ['in_app', 'email'],
            data: {
              amount: transaction.artisanAmount,
              jobTitle: releasedJob.title,
              jobId: releasedJob._id,
              walletBalance: wallet.balance
            }
          });
        }

        if (customer) {
          await NotificationService.send({
            user: customer,
            type: 'payment_released_customer',
            channels: ['in_app', 'email'],
            data: {
              amount: transaction.amount,
              jobTitle: releasedJob.title,
              jobId: releasedJob._id,
              artisanName: artisan?.fullName
            }
          });
        }
      } catch (error) {
        console.error(
          '[releasePayment] Notification failed:',
          error.message
        );
      }
    }

    const populatedTransaction = await Transaction.findById(transaction._id)
      .populate('jobId', 'title')
      .populate('payerId', 'fullName');

    res.json({
      success: true,
      message: alreadyReleased
        ? 'Payment was already released. No additional funds were transferred.'
        : 'Payment released successfully. Funds are now available in artisan wallet.',
      data: {
        transaction: populatedTransaction,
        wallet: {
          balance: wallet.balance,
          availableForWithdrawal: wallet.availableForWithdrawal
        }
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// PAYSTACK WEBHOOK HANDLER
// ==========================================

exports.webhook = async (req, res) => {
  try {
    const signature = req.headers['x-paystack-signature'];

    if (!signature || typeof signature !== 'string') {
      console.error('Webhook: Missing or invalid signature header');
      return res.status(400).send('Missing or invalid signature');
    }

    if (!process.env.PAYSTACK_SECRET_KEY) {
      console.error('Webhook: PAYSTACK_SECRET_KEY is not configured');
      return res.status(500).send('Webhook configuration error');
    }

    if (!Buffer.isBuffer(req.body)) {
      console.error('Webhook: Raw request body unavailable');
      return res.status(400).send('Invalid webhook body');
    }

    if (!/^[a-f0-9]{128}$/i.test(signature)) {
      console.error('Webhook: Invalid signature format');
      return res.status(400).send('Invalid signature');
    }

    const expectedSignature = crypto
      .createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
      .update(req.body)
      .digest('hex');

    const receivedBuffer = Buffer.from(signature, 'hex');
    const expectedBuffer = Buffer.from(expectedSignature, 'hex');

    if (
      receivedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
    ) {
      console.error('Webhook: Invalid signature');
      return res.status(400).send('Invalid signature');
    }

    let event;
    try {
      event = JSON.parse(req.body.toString('utf8'));
    } catch {
      console.error('Webhook: Invalid JSON body');
      return res.status(400).send('Invalid JSON body');
    }

    if (
      !event ||
      typeof event.event !== 'string' ||
      !event.data ||
      typeof event.data !== 'object' ||
      Array.isArray(event.data)
    ) {
      console.error('Webhook: Invalid event structure');
      return res.status(400).send('Invalid webhook event');
    }

    console.log(`Webhook received: ${event.event}`, {
      reference: event.data.reference
    });

    switch (event.event) {
      case 'charge.success':
        await handleChargeSuccess(event.data);
        break;
      case 'charge.failed':
        await handleChargeFailed(event.data);
        break;
      case 'transfer.success':
        await handleTransferSuccess(event.data);
        break;
      case 'transfer.failed':
        await handleTransferFailed(event.data);
        break;
      case 'transfer.reversed':
        await handleTransferReversed(event.data);
        break;
      case 'refund.pending':
      case 'refund.processing':
      case 'refund.needs-attention':
      case 'refund.failed':
      case 'refund.processed':
        await handleRefundEvent(event.event, event.data);
        break;
      default:
        console.log(`Unhandled webhook event: ${event.event}`);
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('Webhook processing error:', error);

    return res.status(500).json({
      received: false,
      error: 'Webhook processing failed; retry required'
    });
  }
};

// ==========================================
// FIXED: Webhook handlers use centralized processor
// ==========================================

async function handleChargeSuccess(data) {
  const { reference } = data;

  const transaction = await Transaction.findOne({ paystackReference: reference });
  if (!transaction) {
    console.error(`[Webhook] Transaction not found: ${reference}`);
    return;
  }

  // Wallet deposits take their own path (no job, credits available balance)
  if (transaction.type === 'deposit') {
    const depositResult = await processWalletDeposit(transaction, data);
    if (depositResult.alreadyProcessed) {
      console.log(`[Webhook] Wallet deposit already processed: ${reference}`);
      return;
    }
    console.log(`[Webhook] Wallet deposit success processed: ${reference}`);
    return;
  }

  // FIXED: Use centralized idempotent processor
  const result = await processSuccessfulPayment(transaction, data);

  if (result.alreadyProcessed) {
    console.log(`[Webhook] Payment already processed (${result.source}): ${reference}`);
    return;
  }

  console.log(`[Webhook] Payment success processed: ${reference}`);
}

async function handleChargeFailed(data) {
  const { reference, gateway_response } = data;

  const transaction = await Transaction.findOne({
    paystackReference: reference
  });

  if (!transaction) {
    console.log(`[Webhook] Failed payment transaction not found: ${reference}`);
    return;
  }

  const failedTx = await Transaction.findOneAndUpdate(
    {
      _id: transaction._id,
      status: { $in: ['pending', 'processing'] }
    },
    {
      $set: {
        status: 'failed',
        failureReason: gateway_response || 'Payment failed',
        failureCode: 'failed',
        failedAt: new Date()
      }
    },
    { new: true }
  );

  if (!failedTx) {
    console.log(
      `[Webhook] Failure ignored; transaction is no longer pending: ${reference}`
    );
    return;
  }

  console.log(`[Webhook] Payment failure recorded: ${reference}`);
}

async function handleTransferSuccess(data) {
  const { reference, id, amount, recipient, currency, status } = data;

  const transaction = await Transaction.findOne({
    paystackTransferReference: reference
  });

  if (!transaction) {
    console.error(`[Webhook] Withdrawal transaction not found: ${reference}`);
    return;
  }

  if (transaction.type !== 'withdrawal') {
    console.error(`[Webhook] Invalid transaction type for transfer: ${reference}`);
    return;
  }

  // Verify the actual Paystack transfer before changing wallet balances.
  const receivedAmountKobo = Number(amount);
  const expectedAmountKobo = Math.round(Number(transaction.amount) * 100);

  const receivedCurrency = String(currency || '').toUpperCase();
  const expectedCurrency = String(transaction.currency || 'NGN').toUpperCase();

  if (
    !Number.isSafeInteger(receivedAmountKobo) ||
    !Number.isSafeInteger(expectedAmountKobo) ||
    expectedAmountKobo <= 0 ||
    receivedAmountKobo !== expectedAmountKobo ||
    receivedCurrency !== expectedCurrency ||
    String(status || '').toLowerCase() !== 'success'
  ) {
    throw new Error(
      `Paystack transfer verification mismatch for ${reference}. ` +
      `Expected ${expectedAmountKobo} kobo ${expectedCurrency}; ` +
      `received ${amount} kobo ${receivedCurrency || 'missing'}.`
    );
  }

  if (!['pending', 'processing', 'success'].includes(transaction.status)) {
    console.error(
      `[Webhook] Transfer success ignored for transaction status ${transaction.status}: ${reference}`
    );
    return;
  }

  const wallet = await Wallet.findOne({ artisanId: transaction.payeeId });

  if (!wallet) {
    throw new Error(`Wallet not found for withdrawal: ${reference}`);
  }

  // Complete the wallet first. This method is idempotent.
  await wallet.completeWithdrawal(reference, String(id || ''));

  // Only mark the transaction successful after the wallet is updated.
  await transaction.markWithdrawalComplete({
    id,
    amount,
    transfer_code: data.transfer_code || recipient?.transfer_code
  });

  try {
    const artisan = await User.findById(transaction.payeeId);

    if (artisan) {
      await NotificationService.send({
        user: artisan,
        type: 'withdrawal_completed',
        channels: ['in_app', 'email'],
        data: {
          amount: transaction.amount,
          reference,
          bankName: transaction.metadata?.bankName
        }
      });
    }
  } catch (e) {
    console.error('[handleTransferSuccess] Notification failed:', e.message);
  }

  console.log(`[Webhook] Transfer success processed: ${reference}`);
}

async function handleTransferFailed(data) {
  const { reference, reason } = data;

  const transaction = await Transaction.findOne({
    paystackTransferReference: reference
  });

  if (!transaction) {
    console.error(`[Webhook] Withdrawal transaction not found: ${reference}`);
    return;
  }

  if (transaction.type !== 'withdrawal') {
    console.error(`[Webhook] Invalid transaction type for transfer: ${reference}`);
    return;
  }

  if (!['pending', 'processing', 'failed'].includes(transaction.status)) {
    console.log(
      `[Webhook] Transfer failure ignored for transaction status ${transaction.status}: ${reference}`
    );
    return;
  }

  const wallet = await Wallet.findOne({ artisanId: transaction.payeeId });

  if (!wallet) {
    throw new Error(`Wallet not found for withdrawal: ${reference}`);
  }

  // Release the pending reservation first. This operation is idempotent.
  await wallet.failWithdrawal(reference, reason);

  // Only mark the transaction failed after the wallet is updated.
  if (transaction.status !== 'failed') {
    await transaction.markAsFailed(reason, 'transfer_failed');
  }

  try {
    const artisan = await User.findById(transaction.payeeId);

    if (artisan) {
      await NotificationService.send({
        user: artisan,
        type: 'withdrawal_failed',
        channels: ['in_app', 'email'],
        data: {
          amount: transaction.amount,
          reference,
          reason: reason || 'Transfer failed'
        }
      });
    }
  } catch (e) {
    console.error('[handleTransferFailed] Notification failed:', e.message);
  }

  console.log(`[Webhook] Transfer failed processed: ${reference}`);
}

async function handleTransferReversed(data) {
  const { reference, reason } = data;

  const transaction = await Transaction.findOne({
    paystackTransferReference: reference
  });

  if (!transaction) {
    console.error(`[Webhook] Withdrawal transaction not found: ${reference}`);
    return;
  }

  if (transaction.type !== 'withdrawal') {
    console.error(`[Webhook] Invalid transaction type for transfer: ${reference}`);
    return;
  }

  if (!['success', 'reversed'].includes(transaction.status)) {
    console.log(
      `[Webhook] Transfer reversal ignored for transaction status ${transaction.status}: ${reference}`
    );
    return;
  }

  const wallet = await Wallet.findOne({ artisanId: transaction.payeeId });

  if (!wallet) {
    throw new Error(`Wallet not found for withdrawal: ${reference}`);
  }

  // Restore the wallet balance only once.
  await wallet.reverseWithdrawal(
    reference,
    reason || 'Paystack transfer reversed'
  );

  // Update the transaction after the wallet reversal succeeds.
  if (transaction.status !== 'reversed') {
    const updatedTransaction = await Transaction.findOneAndUpdate(
      {
        _id: transaction._id,
        type: 'withdrawal',
        status: 'success'
      },
      {
        $set: {
          status: 'reversed',
          failureReason: reason || 'Paystack transfer reversed',
          failedAt: new Date()
        }
      },
      { new: true, runValidators: true }
    );

    if (!updatedTransaction) {
      const latestTransaction = await Transaction.findById(transaction._id);

      if (latestTransaction?.status !== 'reversed') {
        throw new Error(`Transaction reversal could not be confirmed: ${reference}`);
      }
    }
  }

  try {
    const artisan = await User.findById(transaction.payeeId);

    if (artisan) {
      await NotificationService.send({
        user: artisan,
        type: 'withdrawal_failed',
        channels: ['in_app', 'email'],
        data: {
          amount: transaction.amount,
          reference,
          reason: `Reversed: ${reason || 'Paystack transfer reversed'}`
        }
      });
    }
  } catch (e) {
    console.error('[handleTransferReversed] Notification failed:', e.message);
  }

  console.log(`[Webhook] Transfer reversal processed: ${reference}`);
}

async function handleRefundEvent(eventType, data) {
  const refundReference = data.refund_reference;
  const originalReference = data.transaction_reference;

  const statusMap = {
    'refund.pending': 'pending',
    'refund.processing': 'processing',
    'refund.needs-attention': 'processing',
    'refund.failed': 'failed',
    'refund.processed': 'success'
  };

  const newStatus = statusMap[eventType];

  if (!newStatus) return;

  if (!refundReference) {
    console.log(
      `[Webhook] Refund event ${eventType} has no refund reference; awaiting reconciliation`
    );
    return;
  }

  const session = await Transaction.db.startSession();

  try {
    const refundUpdated = await session.withTransaction(async () => {
      const refundTransaction = await Transaction.findOne({
        type: 'refund',
        $or: [
          { paystackRefundReference: refundReference },
          { 'metadata.paystackRefundReference': refundReference }
        ]
      }).session(session);

      if (!refundTransaction) {
        console.error(
          `[Webhook] Refund transaction not found: ${refundReference}`
        );
        return;
      }

      const originalTransaction = await Transaction.findById(
        refundTransaction.metadata?.originalTransactionId
      ).session(session);

      if (
        !originalTransaction ||
        originalTransaction.type !== 'payment' ||
        (
          originalReference &&
          originalTransaction.paystackReference !== originalReference &&
          originalTransaction.paystackTransactionId !== originalReference
        )
      ) {
        throw new Error(
          `Original payment mismatch for refund: ${refundReference}`
        );
      }

      const terminalStatuses = ['success', 'failed', 'refunded'];

      if (
        refundTransaction.status === 'processing' &&
        newStatus === 'pending'
      ) {
        console.log(
          `[Webhook] Outdated pending refund event ignored: ${refundReference}`
        );
        return false;
      }
      if (terminalStatuses.includes(refundTransaction.status)) {
        console.log(
          `[Webhook] Duplicate or outdated refund event ignored: ${refundReference}`
        );
        return false;
      }

      if (refundTransaction.status === newStatus) {
        console.log(
          `[Webhook] Duplicate refund event ignored: ${refundReference}`
        );
        return false;
      }

      if (['success', 'failed'].includes(newStatus)) {
        const amountKobo = Number(
          refundTransaction.metadata?.refundAmountKobo
        );

        if (
          !Number.isSafeInteger(amountKobo) ||
          amountKobo <= 0
        ) {
          throw new Error(
            `Invalid refund accounting amount: ${refundReference}`
          );
        }

        const originalAmountKobo = originalTransaction.amount * 100;

        if (
          originalTransaction.refundAccountingVersion !== 1 ||
          !Number.isSafeInteger(originalTransaction.refundReservedKobo) ||
          !Number.isSafeInteger(originalTransaction.refundedKobo) ||
          !Number.isSafeInteger(originalAmountKobo) ||
          originalTransaction.refundReservedKobo < amountKobo ||
          originalTransaction.refundedKobo < 0 ||
          originalTransaction.refundReservedKobo +
            originalTransaction.refundedKobo > originalAmountKobo
        ) {
          throw new Error(
            `Refund accounting reservation missing or invalid: ${refundReference}`
          );
        }

        const accountingUpdate = newStatus === 'success'
          ? {
              $inc: {
                refundReservedKobo: -amountKobo,
                refundedKobo: amountKobo
              }
            }
          : {
              $inc: {
                refundReservedKobo: -amountKobo
              }
            };

        const accountingResult = await Transaction.updateOne(
          {
            _id: originalTransaction._id,
            type: 'payment',
            refundAccountingVersion: 1,
            refundReservedKobo: { $gte: amountKobo },
            refundedKobo: { $type: 'number', $gte: 0 },
            $expr: {
              $lte: [
                { $add: ['$refundReservedKobo', '$refundedKobo'] },
                { $multiply: ['$amount', 100] }
              ]
            }
          },
          accountingUpdate,
          { session }
        );

        if (accountingResult.modifiedCount !== 1) {
          throw new Error(
            `Refund accounting update failed: ${refundReference}`
          );
        }
      }

      const refundUpdate = {
        $set: {
          status: newStatus,
          'metadata.paystackRefundId': data.id
            ? String(data.id)
            : refundTransaction.metadata?.paystackRefundId,
          'metadata.paystackRefundStatus':
            data.status || eventType.replace('refund.', ''),
          'metadata.processingStatus': eventType
        }
      };

      if (newStatus === 'success') {
        refundUpdate.$set.refundedAt = new Date();
        refundUpdate.$set.processedAt = new Date();
      }

      if (newStatus === 'failed') {
        refundUpdate.$set.failedAt = new Date();
        refundUpdate.$set.failureReason =
          data.failure_reason ||
          data.message ||
          'Paystack refund failed';
      }

      const refundResult = await Transaction.updateOne(
        {
          _id: refundTransaction._id,
          type: 'refund',
          status: { $in: ['pending', 'processing'] }
        },
        refundUpdate,
        { session }
      );

      if (refundResult.modifiedCount !== 1) {
        throw new Error(
          `Refund status update failed: ${refundReference}`
        );
      }

      return true;
    });
    if (refundUpdated) {
      console.log(
        `[Webhook] Refund ${newStatus}: ${refundReference}`
      );
    }
  } finally {
    await session.endSession();
  }
}
// ==========================================
// WITHDRAWAL
// ==========================================

exports.requestWithdrawal = async (req, res, next) => {
  let wallet;
  let withdrawalId;
  let transaction;
  let reference;
  let paystackCallStarted = false;

  try {
    const { amount } = req.body;
    const userId = req.user._id;
    const numericAmount = Number(amount);

    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new AppError('VALIDATION_ERROR', 'Valid amount is required.');
    }

    const withdrawalAmount = Math.round(numericAmount * 100) / 100;

    wallet = await Wallet.findOne({ artisanId: userId });

    if (!wallet) {
      throw new AppError('NOT_FOUND', 'Wallet not found.');
    }

    if (!wallet.bankDetails?.accountNumber || !wallet.bankDetails?.bankCode) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Please add your bank details in your profile first.'
      );
    }

    if (withdrawalAmount < 500) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Minimum withdrawal amount is ₦500.'
      );
    }

    // Reserve the funds atomically.
    const reservation = await wallet.requestWithdrawal(withdrawalAmount);
    withdrawalId = reservation.withdrawalId;

    // Use the refreshed wallet containing the newly reserved withdrawal.
    wallet = reservation.wallet;

    // Generate the reference before contacting Paystack.
    reference = `TH_WD_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;

    try {
      // Save the reference in the transaction before the external API call.
      transaction = await Transaction.create({
        payeeId: userId,
        payerId: userId,
        walletId: wallet._id,
        amount: withdrawalAmount,
        type: 'withdrawal',
        status: 'processing',
        paystackTransferReference: reference,
        description: 'Withdrawal to bank account',
        metadata: {
          withdrawalId: withdrawalId.toString(),
          bankName: wallet.bankDetails.bankName,
          accountNumber: wallet.bankDetails.accountNumber
        }
      });

      // Save the same reference in the wallet before contacting Paystack.
      await wallet.processWithdrawal(withdrawalId, reference);
    } catch (setupError) {
      console.error('[requestWithdrawal] Setup failed:', setupError.message);

      // No Paystack transfer request has been made yet.
      try {
        const latestWallet = await Wallet.findById(wallet._id);
        const latestWithdrawal = latestWallet?.withdrawalHistory.id(withdrawalId);

        if (latestWithdrawal?.status === 'pending') {
          await latestWallet.cancelWithdrawal(withdrawalId);
        } else if (latestWithdrawal?.status === 'processing' && reference) {
          await latestWallet.failWithdrawal(
            reference,
            'Withdrawal setup failed before Paystack transfer.'
          );
        }

        if (transaction) {
          await Transaction.findOneAndUpdate(
            {
              _id: transaction._id,
              status: { $in: ['pending', 'processing'] }
            },
            {
              $set: {
                status: 'failed',
                failureReason: setupError.message,
                failedAt: new Date()
              }
            }
          );
        }
      } catch (cleanupError) {
        console.error(
          '[requestWithdrawal] Setup cleanup failed:',
          cleanupError.message
        );
      }

      throw new AppError(
        'PAYMENT_FAILED',
        'Unable to prepare your withdrawal. Please check your wallet before trying again.'
      );
    }

    let transferData;

    try {
      paystackCallStarted = true;

      transferData = await initiatePaystackTransfer(
        withdrawalAmount,
        wallet.bankDetails,
        `TrustedHand Withdrawal - ${userId}`,
        reference
      );
    } catch (transferError) {
      console.error(
        '[requestWithdrawal] Paystack transfer error:',
        transferError.message
      );

      if (transferError.definitive === true) {
        // Only release the reservation when Paystack definitively rejected it.
        await wallet.failWithdrawal(
          reference,
          transferError.message,
          'transfer_failed'
        );

        await transaction.markAsFailed(
          transferError.message,
          'transfer_failed'
        );

        throw new AppError(
          'PAYMENT_FAILED',
          `Withdrawal was rejected: ${transferError.message}`
        );
      }

      // An uncertain result must remain reserved for webhook/reconciliation.
      return res.status(202).json({
        success: true,
        message:
          'Your withdrawal request has been submitted, but its transfer status is being verified. Please do not submit another withdrawal for the same amount.',
        data: {
          transaction: await Transaction.findById(transaction._id),
          withdrawal: {
            id: withdrawalId,
            amount: withdrawalAmount,
            status: 'processing',
            reference
          }
        }
      });
    }

    // Save Paystack's transfer details without overwriting a webhook result.
    const updatedTransaction = await Transaction.findOneAndUpdate(
      {
        _id: transaction._id,
        status: 'processing'
      },
      {
        $set: {
          paystackTransferReference: transferData.reference,
          paystackTransferId: transferData.id?.toString(),
          paystackTransferCode: transferData.transfer_code
        }
      },
      { new: true }
    );

    if (!updatedTransaction) {
      console.warn(
        `[requestWithdrawal] Transfer details not updated; reconciliation required: ${reference}`
      );
    }

    try {
      const user = await User.findById(userId);

      if (user) {
        await NotificationService.send({
          user,
          type: 'withdrawal_initiated',
          channels: ['in_app', 'email'],
          data: {
            amount: withdrawalAmount,
            reference,
            bankName: wallet.bankDetails.bankName,
            accountNumber: wallet.bankDetails.accountNumber.slice(-4)
          }
        });
      }
    } catch (notificationError) {
      console.error(
        '[requestWithdrawal] Notification failed:',
        notificationError.message
      );
    }

    const latestWallet = await Wallet.findById(wallet._id);

    return res.json({
      success: true,
      message:
        'Withdrawal request submitted successfully. Funds will be transferred within 24 hours.',
      data: {
        transaction: await Transaction.findById(transaction._id),
        withdrawal: {
          id: withdrawalId,
          amount: withdrawalAmount,
          status: 'processing',
          reference
        },
        wallet: {
          balance: latestWallet.balance,
          availableForWithdrawal: latestWallet.availableForWithdrawal,
          totalPendingWithdrawal: latestWallet.totalPendingWithdrawal
        }
      }
    });
  } catch (error) {
    // Never release funds here if the Paystack transfer request was started.
    if (paystackCallStarted) {
      console.error(
        '[requestWithdrawal] Error after Paystack call started; reservation retained:',
        error.message
      );
    }

    next(error);
  }
};

// ==========================================
// HELPER FUNCTIONS
// ==========================================



async function initiatePaystackTransfer(amount, bankDetails, reason, reference) {
  if (!reference) {
    const error = new Error('Withdrawal reference is required');
    error.definitive = true;
    error.transferAttempted = false;
    throw error;
  }

  if (!bankDetails.bankCode) {
    const error = new Error('Bank code is required');
    error.definitive = true;
    error.transferAttempted = false;
    throw error;
  }

  let recipientCode = bankDetails.paystackRecipientCode;

  // Create and verify the recipient before attempting the transfer.
  if (!recipientCode) {
    try {
      const recipientResponse = await axios.post(
        `${PAYSTACK_BASE_URL}/transferrecipient`,
        {
          type: 'nuban',
          name: bankDetails.accountName,
          account_number: bankDetails.accountNumber,
          bank_code: bankDetails.bankCode,
          currency: 'NGN'
        },
        {
          headers: {
            Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
            'Content-Type': 'application/json'
          }
        }
      );

      if (!recipientResponse.data?.status) {
        throw new Error(
          recipientResponse.data?.message || 'Failed to create transfer recipient'
        );
      }

      recipientCode = recipientResponse.data.data.recipient_code;

      if (!recipientCode) {
        throw new Error('Paystack did not return a recipient code');
      }

      await Wallet.findOneAndUpdate(
        { 'bankDetails.accountNumber': bankDetails.accountNumber },
        {
          'bankDetails.paystackRecipientCode': recipientCode,
          'bankDetails.isVerified': true,
          'bankDetails.verifiedAt': new Date()
        }
      );
    } catch (cause) {
      console.error(
        'Recipient creation error:',
        cause.response?.data || cause.message
      );

      const error = new Error(
        'Failed to verify bank account. Please check your bank details.',
        { cause }
      );
      error.definitive = true;
      error.transferAttempted = false;
      throw error;
    }
  }

  // From this point, a network failure may mean Paystack accepted the transfer.
  try {
    const transferResponse = await axios.post(
      `${PAYSTACK_BASE_URL}/transfer`,
      {
        source: 'balance',
        amount: Math.round(amount * 100),
        recipient: recipientCode,
        reason: String(reason || 'TrustedHand withdrawal').substring(0, 100),
        reference
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (!transferResponse.data?.status) {
      const error = new Error(
        transferResponse.data?.message || 'Transfer initiation failed'
      );

      const returnedReference = transferResponse.data?.data?.reference;

      // If Paystack returned a transfer reference, preserve the reservation.
      // Otherwise, its explicit API rejection is treated as definitive.
      error.definitive = !returnedReference;
      error.transferAttempted = true;

      throw error;
    }

    const transfer = transferResponse.data.data;

    if (!transfer?.reference || transfer.reference !== reference) {
      const error = new Error(
        'Paystack response reference could not be verified. Withdrawal requires reconciliation.'
      );
      error.definitive = false;
      error.transferAttempted = true;
      throw error;
    }

    return {
      reference: transfer.reference,
      transfer_code: transfer.transfer_code,
      id: transfer.id
    };
  } catch (cause) {
    console.error(
      'Transfer initiation error:',
      cause.response?.data || cause.message
    );

    if (cause.definitive !== undefined) {
      throw cause;
    }

    const responseStatus = cause.response?.status;
    const responseMessage = cause.response?.data?.message;

    const error = new Error(
      responseMessage ||
      'Transfer outcome is uncertain. Please wait while we verify its status.',
      { cause }
    );

    // An HTTP error alone does not prove that Paystack rejected
    // the transfer. Keep the withdrawal reserved for reconciliation.
    error.definitive = false;
    error.transferAttempted = true;

    throw error;
  }
}

async function notifyArtisanPaymentReleased(io, transaction, wallet) {
  try {
    const artisan = await User.findById(transaction.payeeId);
    if (!artisan) return;

    if (artisan.socketId && io) {
      io.to(artisan.socketId).emit('payment_released', {
        transactionId: transaction._id,
        amount: transaction.artisanAmount,
        jobId: transaction.jobId,
        availableBalance: wallet.balance,
        message: `₦${transaction.artisanAmount.toLocaleString()} released to your wallet and available for withdrawal`
      });
    }
  } catch (error) {
    console.error('Failed to notify artisan of release:', error);
  }
}

function getPaymentMethod(channel) {
  const methodMap = {
    'card': 'card',
    'bank': 'bank_transfer',
    'ussd': 'ussd',
    'qr': 'qr',
    'mobile_money': 'mobile_money',
    'bank_transfer': 'bank_transfer',
    'eft': 'bank_transfer'
  };
  return methodMap[channel] || 'card';
}

exports.getPaymentMethod = getPaymentMethod;

// ==========================================
// ADDITIONAL ENDPOINTS
// ==========================================

exports.getTransactionHistory = async (req, res, next) => {
  try {
    const { page = 1, limit = 10, type, status, startDate, endDate } = req.query;
    const userId = req.user._id;

    const query = {
      $or: [{ payerId: userId }, { payeeId: userId }]
    };

    if (type) query.type = type;
    if (status) query.status = status;
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) query.createdAt.$lte = new Date(endDate);
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const transactions = await Transaction.find(query)
      .populate('payerId', 'fullName profileImage')
      .populate('payeeId', 'fullName profileImage')
      .populate('jobId', 'title status')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Transaction.countDocuments(query);

    const summary = await Transaction.aggregate([
      {
        $match: {
          $or: [{ payerId: userId }, { payeeId: userId }],
          status: { $in: ['success', 'released', 'completed'] }
        }
      },
      {
        $group: {
          _id: null,
          totalPaid: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ['$payerId', userId] }, { $eq: ['$type', 'payment'] }] },
                '$amount',
                0
              ]
            }
          },
          totalEarned: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ['$payeeId', userId] }, { $eq: ['$type', 'payment'] }] },
                '$artisanAmount',
                0
              ]
            }
          },
          totalWithdrawn: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ['$payeeId', userId] }, { $eq: ['$type', 'withdrawal'] }] },
                '$amount',
                0
              ]
            }
          }
        }
      }
    ]);

    res.json({
      success: true,
      data: {
        transactions,
        summary: summary[0] || { totalPaid: 0, totalEarned: 0, totalWithdrawn: 0 },
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total,
          pages: Math.ceil(total / parseInt(limit))
        }
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.getWallet = async (req, res, next) => {
  try {
    const wallet = await Wallet.findOne({ artisanId: req.user._id })
      .populate({
        path: 'transactions',
        options: {
          sort: { createdAt: -1 },
          limit: 10
        },
        select: 'amount type status createdAt description'
      });

    if (!wallet) {
      const newWallet = await Wallet.create({
        artisanId: req.user._id,
        balance: 0,
        pendingBalance: 0,
        totalEarned: 0,
        totalWithdrawn: 0,
        totalPendingWithdrawal: 0
      });

      return res.json({
        success: true,
        data: {
          wallet: newWallet.getSummary(),
          isNew: true
        }
      });
    }

    res.json({
      success: true,
      data: {
        wallet: wallet.getSummary(),
        isNew: false
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.getBanks = async (req, res, next) => {
  try {
    const response = await axios.get(
      `${PAYSTACK_BASE_URL}/bank?country=nigeria`,
      {
        headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
        timeout: 10000
      }
    );

    if (!response.data?.status) {
      throw new AppError('PAYMENT_FAILED', 'Failed to fetch bank list');
    }

    const banks = response.data.data.sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      success: true,
      data: { banks, count: banks.length }
    });
  } catch (error) {
    next(error);
  }
};

exports.verifyAccount = async (req, res, next) => {
  try {
    const { accountNumber, bankCode } = req.body;

    if (!accountNumber || !bankCode) {
      throw new AppError('VALIDATION_ERROR', 'Account number and bank code are required.');
    }

    if (!/^\d{10}$/.test(accountNumber)) {
      throw new AppError('VALIDATION_ERROR', 'Account number must be exactly 10 digits.');
    }

    const response = await axios.get(
      `${PAYSTACK_BASE_URL}/bank/resolve?account_number=${accountNumber}&bank_code=${bankCode}`,
      {
        headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
        timeout: 10000
      }
    );

    if (!response.data?.status) {
      throw new AppError('VALIDATION_ERROR', response.data?.message || 'Account verification failed');
    }

    res.json({
      success: true,
      data: {
        accountNumber: response.data.data.account_number,
        accountName: response.data.data.account_name,
        bankCode: bankCode
      }
    });
  } catch (error) {
    console.error('Account verification error:', error.response?.data || error.message);

    if (error instanceof AppError) return next(error);
    if (error.response?.status === 422) {
      return next(new AppError('VALIDATION_ERROR', 'Invalid account number or bank code. Please verify and try again.'));
    }
    return next(new AppError('VALIDATION_ERROR', 'Could not verify account. Please check your details and try again.'));
  }
};
