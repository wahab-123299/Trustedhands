const User = require('../models/User');
const Job = require('../models/Job');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');
const ArtisanProfile = require('../models/ArtisanProfile');
const Application = require('../models/Application');
const AuditLog = require('../models/AuditLog');
const Favorite = require('../models/Favorite');
const NotificationService = require('../services/notificationService');
const { releaseEscrow } = require('../services/escrowService');
const { processRefund } = require('../services/refundService');
const { recordAuditLog } = require('../services/auditLogService');
const { AppError } = require('../utils/errorHandler');
const mongoose = require('mongoose');

// ==========================================
// ADMIN DASHBOARD STATS
// ==========================================
exports.getDashboardStats = async (req, res, next) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const totalUsers = await User.countDocuments();
    const totalCustomers = await User.countDocuments({ role: 'customer' });
    const totalArtisans = await User.countDocuments({ role: 'artisan' });
    const newUsersThisMonth = await User.countDocuments({ createdAt: { $gte: thirtyDaysAgo } });

    const totalJobs = await Job.countDocuments();
    const pendingJobs = await Job.countDocuments({ status: 'pending' });
    const inProgressJobs = await Job.countDocuments({ status: 'in_progress' });
    const completedJobs = await Job.countDocuments({ status: 'completed' });
    const disputedJobs = await Job.countDocuments({ status: 'disputed' });
    const newJobsThisWeek = await Job.countDocuments({ createdAt: { $gte: sevenDaysAgo } });

    const revenueStats = await Transaction.aggregate([
      { $match: { type: 'payment', status: { $in: ['success', 'released'] } } },
      { $group: { _id: null, totalVolume: { $sum: '$amount' }, totalFees: { $sum: '$platformFee' }, totalArtisanPayouts: { $sum: '$artisanAmount' }, transactionCount: { $sum: 1 } } }
    ]);
    const revenue = revenueStats[0] || { totalVolume: 0, totalFees: 0, totalArtisanPayouts: 0, transactionCount: 0 };

    const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);
    const monthlyRevenue = await Transaction.aggregate([
      { $match: { type: 'payment', status: { $in: ['success', 'released'] }, createdAt: { $gte: sixMonthsAgo } } },
      { $group: { _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } }, revenue: { $sum: '$amount' }, fees: { $sum: '$platformFee' }, count: { $sum: 1 } } },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);

    const withdrawalStats = await Transaction.aggregate([
      { $match: { type: 'withdrawal' } },
      { $group: { _id: '$status', total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]);

    const activeDisputes = await Job.countDocuments({ 'dispute.status': 'pending' });
    const totalDisputes = await Job.countDocuments({ 'dispute.status': { $ne: null } });

    const topCategories = await Job.aggregate([
      { $match: { status: { $ne: 'cancelled' } } },
      { $group: { _id: '$category', count: { $sum: 1 }, totalBudget: { $sum: '$budget' } } },
      { $sort: { count: -1 } },
      { $limit: 10 }
    ]);

    const topLocations = await Job.aggregate([
      { $group: { _id: '$location.state', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 }
    ]);

    res.json({
      success: true,
      data: {
        users: { total: totalUsers, customers: totalCustomers, artisans: totalArtisans, newThisMonth: newUsersThisMonth },
        jobs: { total: totalJobs, pending: pendingJobs, inProgress: inProgressJobs, completed: completedJobs, disputed: disputedJobs, newThisWeek: newJobsThisWeek, completionRate: totalJobs > 0 ? Math.round((completedJobs / totalJobs) * 100) : 0 },
        revenue,
        monthlyRevenue: monthlyRevenue.map(m => ({ month: `${m._id.year}-${m._id.month.toString().padStart(2, '0')}`, revenue: m.revenue, fees: m.fees, count: m.count })),
        withdrawals: withdrawalStats.reduce((acc, w) => { acc[w._id] = { total: w.total, count: w.count }; return acc; }, {}),
        disputes: { active: activeDisputes, total: totalDisputes },
        topCategories,
        topLocations
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// GET ALL USERS (Admin)
// ==========================================
exports.getAllUsers = async (req, res, next) => {
  try {
    const { page = 1, limit = 50, role, search, isActive } = req.query;
    const query = {};
    if (role) query.role = role;
    if (isActive !== undefined) query.isActive = isActive === 'true';
    if (search) {
      query.$or = [
        { fullName: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } }
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [users, total] = await Promise.all([
      User.find(query)
        .schemaLevelProjections(false)
        .select({
          password: 0,
          refreshTokens: 0,
          blacklistedTokens: 0,
          emailVerificationToken: 0,
          emailVerificationExpires: 0,
          passwordResetToken: 0,
          passwordResetExpires: 0,
          socketId: 0,
          googleId: 0,
          facebookId: 0
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      User.countDocuments(query)
    ]);

    // Enrich with artisan profile info if exists
    const userIds = users.map(u => u._id.toString());
    const artisanProfiles = await ArtisanProfile.find({
      $or: [
        { userId: { $in: userIds.map(id => new mongoose.Types.ObjectId(id)) } },
        { _id: { $in: userIds.map(id => { try { return new mongoose.Types.ObjectId(id); } catch { return null; } }).filter(Boolean) } }
      ]
    }).lean();

    const profileMap = new Map();
    artisanProfiles.forEach(p => {
      const key = p.userId ? p.userId.toString() : p._id.toString();
      profileMap.set(key, p);
    });

    const enrichedUsers = users.map(u => {
      const profile = profileMap.get(u._id.toString());
      return {
        ...u,
        id: u._id.toString(),
        isArtisan: !!profile,
        profession: profile?.profession || null,
        isVerified: profile?.idVerification?.isVerified || false,
        artisanProfileId: profile?._id?.toString() || null
      };
    });

    res.json({
      success: true,
      data: {
        users: enrichedUsers,
        pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / parseInt(limit)) }
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// ACTIVATE/DEACTIVATE USER
// ==========================================
exports.toggleUserStatus = async (req, res, next) => {
  const session = await mongoose.startSession();

  try {
   const { userId } = req.params;
   const { isActive } = req.body;

    if (!mongoose.isValidObjectId(userId)) {
      throw new AppError('VALIDATION_ERROR', 'Invalid user ID');
    }

    if (typeof isActive !== 'boolean') {
      throw new AppError('VALIDATION_ERROR', 'isActive must be a boolean');
    }


    let user;

    await session.withTransaction(async () => {
      user = await User.findByIdAndUpdate(
        userId,
        { isActive },
        { new: true, session }
      );



      if (!user) {
        throw new AppError('NOT_FOUND', 'User not found');
      }

      await recordAuditLog({
        adminId: req.user._id,
        action: isActive ? 'user_activated' : 'user_deactivated',
        targetType: 'user',
        targetId: user._id,
        details: {
          isActive: user.isActive
        },
        ipAddress: req.ip || null,
        session
      });
    });

    res.json({
      success: true,
      message: `User ${isActive ? 'activated' : 'deactivated'}`,
      data: { user: user.toJSON() }
    });
  } catch (error) {
    next(error);
  } finally {
    await session.endSession();
  }
};

// ==========================================
// GET ALL TRANSACTIONS (Admin)
// ==========================================
exports.getAllTransactions = async (req, res, next) => {
  try {
    const { page = 1, limit = 50, type, status, startDate, endDate } = req.query;
    const query = {};
    if (type) query.type = type;
    if (status) query.status = status;
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) query.createdAt.$lte = new Date(endDate);
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [transactions, total] = await Promise.all([
      Transaction.find(query).populate('payerId', 'fullName email').populate('payeeId', 'fullName email').populate('jobId', 'title').sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)),
      Transaction.countDocuments(query)
    ]);

    res.json({
      success: true,
      data: { transactions, pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / parseInt(limit)) } }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// GET ALL TRANSFERS (Admin)
// ==========================================
exports.getAllTransfers = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 20,
      status,
      startDate,
      endDate
    } = req.query;

    const parsedPage = Number(page);
    const parsedLimit = Number(limit);

    if (
      !Number.isInteger(parsedPage) ||
      parsedPage < 1 ||
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > 100
    ) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Page must be positive and limit must be between 1 and 100'
      );
    }

    const allowedStatuses = [
      'pending',
      'processing',
      'success',
      'failed',
      'refunded',
      'withdrawn',
      'released',
      'cancelled',
      'reversed'
    ];

    const query = { type: 'withdrawal' };

    if (status) {
      if (!allowedStatuses.includes(status)) {
        throw new AppError('VALIDATION_ERROR', 'Invalid transfer status');
      }
      query.status = status;
    }

    if (startDate || endDate) {
      query.createdAt = {};

      if (startDate) {
        const start = new Date(startDate);
        if (Number.isNaN(start.getTime())) {
          throw new AppError('VALIDATION_ERROR', 'Invalid start date');
        }
        query.createdAt.$gte = start;
      }

      if (endDate) {
        const end = /^\d{4}-\d{2}-\d{2}$/.test(endDate)
          ? new Date(`${endDate}T23:59:59.999`)
          : new Date(endDate);

        if (Number.isNaN(end.getTime())) {
          throw new AppError('VALIDATION_ERROR', 'Invalid end date');
        }
        query.createdAt.$lte = end;
      }

      if (
        query.createdAt.$gte &&
        query.createdAt.$lte &&
        query.createdAt.$gte > query.createdAt.$lte
      ) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Start date cannot be later than end date'
        );
      }
    }

    const skip = (parsedPage - 1) * parsedLimit;

    const [transfers, total] = await Promise.all([
      Transaction.find(query)
        .select(
          '_id payeeId amount netAmount status paystackTransferReference paystackTransferId createdAt processedAt failedAt failureReason metadata'
        )
        .populate('payeeId', 'fullName email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .lean(),

      Transaction.countDocuments(query)
    ]);

    const safeTransfers = transfers.map((transfer) => {
      const { metadata = {}, ...safeTransfer } = transfer;

      return {
        ...safeTransfer,
        bankName: metadata.bankName || null,
        accountNumberLast4: metadata.accountNumber
          ? String(metadata.accountNumber).slice(-4)
          : null
      };
    });

    res.json({
      success: true,
      data: {
        transfers: safeTransfers,
        pagination: {
          page: parsedPage,
          limit: parsedLimit,
          total,
          pages: Math.ceil(total / parsedLimit)
        }
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// GET ALL DISPUTES
// ==========================================
exports.getAllDisputes = async (req, res, next) => {
  try {
    const { page = 1, limit = 50, status = 'pending' } = req.query;
    const query = { 'dispute.status': status };
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [disputes, total] = await Promise.all([
      Job.find(query).populate('customerId', 'fullName email phone').populate('artisanId', 'fullName email phone').select('title budget status dispute customerConfirmed artisanConfirmed createdAt').sort({ 'dispute.filedAt': -1 }).skip(skip).limit(parseInt(limit)).lean(),
      Job.countDocuments(query)
    ]);

    res.json({
      success: true,
      data: { disputes, pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / parseInt(limit)) } }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// RESOLVE DISPUTE
// ==========================================
exports.resolveDispute = async (req, res, next) => {

  const session = await mongoose.startSession();
    let refundTransactionId = null;

  try {
    session.startTransaction();
    const { jobId } = req.params;
    const { resolution, refundAmount, refundTo, notes } = req.body;
    const adminId = req.user._id;

    const amountToRefund = Number(refundAmount ?? 0);

    if (!Number.isFinite(amountToRefund) || amountToRefund < 0) {
      throw new AppError(
      'VALIDATION_ERROR',
      'Refund amount must be a valid non-negative amount.'
    );
  }
    const validResolutions = ['customer_favor', 'artisan_favor', 'compromise', 'dismissed'];
    if (!validResolutions.includes(resolution)) throw new AppError('VALIDATION_ERROR', 'Invalid resolution type');

    const job = await Job.findById(jobId).session(session);

    if (!job) throw new AppError('NOT_FOUND', 'Job not found');
    const jobWasAlreadyCompleted = job.status === 'completed';
    if (!job.dispute || job.dispute.status !== 'pending') throw new AppError('INVALID_STATUS', 'No active dispute found for this job');

    job.dispute.status = 'resolved';
    job.dispute.resolution = { type: resolution, refundAmount: amountToRefund, refundTo: refundTo || null, notes: notes?.trim(), resolvedBy: adminId, resolvedAt: new Date() };

    if (resolution === 'customer_favor' && amountToRefund > 0) {

      const originalPayment = await Transaction.findOne({
        jobId,
        type: 'payment',
        status: { $in: ['success', 'released'] }
      }).session(session);

      if (!originalPayment) {
        throw new AppError(
          'TRANSACTION_NOT_FOUND',
          'Original payment transaction not found.'
        );
      }

      if (amountToRefund > Number(originalPayment.amount)) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Refund amount cannot exceed the original payment.'
        );
      }

      const [refundTransaction] = await Transaction.create([{
        jobId,
        payerId: originalPayment.payeeId,
        payeeId: originalPayment.payerId,
        amount: amountToRefund,
        type: 'refund',
        status: 'pending',
        description: `Refund pending for dispute: ${job.title}`,
        metadata: {
          disputeResolution: resolution,
          adminId: adminId.toString(),
          originalTransactionId: originalPayment._id.toString(),
          refundTo: refundTo || null,
          processingStatus: 'awaiting_paystack_submission'
        }
      }], { session });
      refundTransactionId = refundTransaction._id;

    } else if (resolution === 'artisan_favor') {

      if (['paid', 'released'].includes(job.paymentStatus)) {
        const releaseResult = await releaseEscrow({
          jobId,
          session,
          allowDisputedJob: true
        });

        job.paymentStatus = releaseResult.job.paymentStatus;
        job.releasedAt = releaseResult.job.releasedAt;
      }
    }


  if (resolution === 'customer_favor') {
    job.status = 'cancelled';
    job.cancelledAt = new Date();
    job.cancellationReason = 'Dispute resolved in customer favor';
  } else if (
    resolution === 'artisan_favor' ||
    resolution === 'compromise'
  ) {
    job.status = 'completed';
  }

  await recordAuditLog({
    adminId,
    action: 'dispute_resolved',
    targetType: 'dispute',
    targetId: job._id,
    details: {
      resolution,
      refundAmount: amountToRefund
    },
      ipAddress: req.ip || null,
      session
    });


  // Record the hire only when this dispute resolution completes the job.
  if (
    job.status === 'completed' &&
    !jobWasAlreadyCompleted
  ) {
    await Favorite.findOneAndUpdate(
      {
        customerId: job.customerId,
        artisanId: job.artisanId
      },
      {
        $set: {
          hiredBefore: true,
          lastInteractedAt: new Date()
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

  // Save inside the existing MongoDB transaction.
  await job.save({ session });

  // Commit all dispute and escrow changes together.
  await session.commitTransaction();
      let refundProcessingStatus = 'not_required';

    if (refundTransactionId) {
      try {
        await processRefund(refundTransactionId);
        refundProcessingStatus = 'processing';
      } catch (refundError) {
        console.error(
          '[resolveDispute] Refund submission requires review:',
          refundError.message
        );
        refundProcessingStatus = 'pending_reconciliation';
      }
    }

    try {
      const customer = await User.findById(job.customerId);
      const artisan = await User.findById(job.artisanId);
      const notificationData = { jobTitle: job.title, jobId: job._id, resolution, refundAmount };
      if (customer) await NotificationService.send({ user: customer, type: 'dispute_resolved', channels: ['in_app', 'email'], data: notificationData });
      if (artisan) await NotificationService.send({ user: artisan, type: 'dispute_resolved', channels: ['in_app', 'email'], data: notificationData });
    } catch (e) {
      console.error('[resolveDispute] Notification failed:', e.message);
    }

    res.json({
  success: true,
  message: 'Dispute resolved successfully',
  data: {
    job,
    refundProcessingStatus
  }
});
    } catch (error) {
    // Roll back any uncommitted database changes.
      if (session.inTransaction()) {
        try {
          await session.abortTransaction();
        } catch (abortError) {
          console.error(
          '[resolveDispute] Rollback failed:',
          abortError.message
        );
      }
    }

    next(error);
  } finally {
    // Always close the MongoDB session.
    await session.endSession();
  }
};

// ==========================================
// ARTISAN ANALYTICS
// ==========================================
exports.getArtisanAnalytics = async (req, res, next) => {
  try {
    const { artisanId } = req.params;
    const { period = '30d' } = req.query;
    const isOwn = req.user._id.toString() === artisanId;
    const isAdmin = req.user.role === 'admin';
    if (!isOwn && !isAdmin) throw new AppError('FORBIDDEN', 'Not authorized to view these analytics');

    const now = new Date();
    let startDate;
    switch (period) {
      case '7d': startDate = new Date(now - 7 * 24 * 60 * 60 * 1000); break;
      case '90d': startDate = new Date(now - 90 * 24 * 60 * 60 * 1000); break;
      case '1y': startDate = new Date(now - 365 * 24 * 60 * 60 * 1000); break;
      default: startDate = new Date(now - 30 * 24 * 60 * 60 * 1000);
    }

    const jobStats = await Job.aggregate([
      { $match: { artisanId: new mongoose.Types.ObjectId(artisanId), createdAt: { $gte: startDate } } },
      { $group: { _id: '$status', count: { $sum: 1 }, totalBudget: { $sum: '$budget' } } }
    ]);
    const jobStatusMap = {};
    jobStats.forEach(s => { jobStatusMap[s._id] = { count: s.count, totalBudget: s.totalBudget }; });

    const earnings = await Transaction.aggregate([
      { $match: { payeeId: new mongoose.Types.ObjectId(artisanId), type: 'payment', status: { $in: ['success', 'released'] }, createdAt: { $gte: startDate } } },
      { $group: { _id: null, totalEarned: { $sum: '$artisanAmount' }, totalPlatformFees: { $sum: '$platformFee' }, transactionCount: { $sum: 1 } } }
    ]);
    const earningsData = earnings[0] || { totalEarned: 0, totalPlatformFees: 0, transactionCount: 0 };

    const monthlyEarnings = await Transaction.aggregate([
      { $match: { payeeId: new mongoose.Types.ObjectId(artisanId), type: 'payment', status: { $in: ['success', 'released'] }, createdAt: { $gte: startDate } } },
      { $group: { _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } }, earnings: { $sum: '$artisanAmount' }, fees: { $sum: '$platformFee' }, count: { $sum: 1 } } },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);

    const reviews = await Job.find({ artisanId, 'review.rating': { $exists: true } }).select('review');
    const reviewDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let totalRating = 0;
    reviews.forEach(job => { if (job.review?.rating) { reviewDistribution[job.review.rating]++; totalRating += job.review.rating; } });
    const averageRating = reviews.length > 0 ? (totalRating / reviews.length).toFixed(1) : 0;

    const totalApplications = await Application.countDocuments({ artisanId });
    const totalAssigned = await Job.countDocuments({ artisanId, status: { $in: ['in_progress', 'completed', 'cancelled'] } });
    const completedAssigned = await Job.countDocuments({ artisanId, status: 'completed' });
    const completionRate = totalAssigned > 0 ? Math.round((completedAssigned / totalAssigned) * 100) : 0;

    const customerJobs = await Job.aggregate([
      { $match: { artisanId: new mongoose.Types.ObjectId(artisanId), status: 'completed' } },
      { $group: { _id: '$customerId', jobCount: { $sum: 1 } } }
    ]);
    const repeatCustomers = customerJobs.filter(c => c.jobCount > 1).length;
    const retentionRate = customerJobs.length > 0 ? Math.round((repeatCustomers / customerJobs.length) * 100) : 0;

    const wallet = await Wallet.findOne({ artisanId });

    res.json({
      success: true,
      data: {
        period,
        jobs: { total: jobStats.reduce((sum, s) => sum + s.count, 0), byStatus: jobStatusMap, completionRate, totalAssigned },
        earnings: { ...earningsData, monthlyBreakdown: monthlyEarnings.map(m => ({ month: `${m._id.year}-${m._id.month.toString().padStart(2, '0')}`, earnings: m.earnings, fees: m.fees, count: m.count })) },
        reviews: { total: reviews.length, averageRating, distribution: reviewDistribution },
        performance: { totalApplications, completionRate, retentionRate, repeatCustomers, uniqueCustomers: customerJobs.length },
        wallet: wallet ? { balance: wallet.balance, pendingBalance: wallet.pendingBalance, totalEarned: wallet.totalEarned, totalWithdrawn: wallet.totalWithdrawn, availableForWithdrawal: wallet.availableForWithdrawal } : null
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// GET TOP ARTISANS
// ==========================================
exports.getTopArtisans = async (req, res, next) => {
  try {
    const { limit = 10, period = '30d' } = req.query;
    const now = new Date();
    let startDate;
    switch (period) {
      case '7d': startDate = new Date(now - 7 * 24 * 60 * 60 * 1000); break;
      case '90d': startDate = new Date(now - 90 * 24 * 60 * 60 * 1000); break;
      default: startDate = new Date(now - 30 * 24 * 60 * 60 * 1000);
    }

    const topArtisans = await Job.aggregate([
      { $match: { status: 'completed', completedAt: { $gte: startDate } } },
      { $group: { _id: '$artisanId', completedJobs: { $sum: 1 }, totalEarnings: { $sum: '$budget' }, avgRating: { $avg: '$review.rating' } } },
      { $sort: { completedJobs: -1, totalEarnings: -1 } },
      { $limit: parseInt(limit) }
    ]);

    const artisanIds = topArtisans.map(a => a._id);
    const artisans = await User.find({ _id: { $in: artisanIds } }).select('fullName profileImage').lean();
    const artisanMap = {};
    artisans.forEach(a => artisanMap[a._id.toString()] = a);

    const enriched = topArtisans.map(a => ({ ...a, artisan: artisanMap[a._id.toString()] || null }));
    res.json({ success: true, data: { topArtisans: enriched } });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// GET PENDING VERIFICATIONS (FIXED: handles null userId)
// ==========================================
exports.getPendingVerifications = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    // Find artisans with submitted verification docs but not yet verified
    const [profiles, total] = await Promise.all([
      ArtisanProfile.find({
        'idVerification.isVerified': false,
        'idVerification.documentImage': { $exists: true, $nin: [null, ''] }
      })
        .sort({ 'idVerification.submittedAt': -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ArtisanProfile.countDocuments({
        'idVerification.isVerified': false,
        'idVerification.documentImage': { $exists: true, $nin: [null, ''] }
      })
    ]);

    console.log(`[Admin] Found ${profiles.length} pending verifications out of ${total} total`);

    // Get all userIds that exist (filter out nulls)
    const validUserIds = profiles
      .filter(p => p.userId)
      .map(p => p.userId.toString());

    // Fetch user data for profiles that have userId
    const users = validUserIds.length > 0
      ? await User.find({ _id: { $in: validUserIds.map(id => new mongoose.Types.ObjectId(id)) } })
          .select('fullName email phone profileImage')
          .lean()
      : [];

    const userMap = new Map();
    users.forEach(u => userMap.set(u._id.toString(), u));

    // Build enriched response - fallback to artisan's own data when userId is null
    const enriched = profiles.map(p => {
      const artisanId = p._id.toString();
      const userIdStr = p.userId ? p.userId.toString() : null;
      const userData = userIdStr ? userMap.get(userIdStr) : null;

      return {
        _id: artisanId,
        id: artisanId,
        userId: userData || {
          _id: userIdStr || artisanId,
          fullName: p.name || p.fullName || 'Unknown Artisan',
          email: p.email || 'N/A',
          phone: p.phone || 'N/A',
          profileImage: p.profileImage || null
        },
        name: userData?.fullName || p.name || p.fullName || 'Unknown Artisan',
        email: userData?.email || p.email || 'N/A',
        phone: userData?.phone || p.phone || 'N/A',
        profession: p.profession || 'Not specified',
        experienceYears: p.experienceYears,
        rate: p.rate || null,
        bio: p.bio || '',
        profileImage: userData?.profileImage || p.profileImage || null,
        idVerification: p.idVerification || {},
        submittedAt: p.idVerification?.submittedAt || p.createdAt
      };
    });

    res.json({
      success: true,
      data: {
        profiles: enriched,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) }
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// VERIFY OR REJECT ARTISAN
// ==========================================
exports.verifyArtisan = async (req, res, next) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const { action, reason } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      throw new AppError('VALIDATION_ERROR', 'Invalid artisan profile ID');
    }
    let profile;

    await session.withTransaction(async () => {
      profile = await ArtisanProfile.findById(id).session(session);

      if (!profile) {
        throw new AppError('NOT_FOUND', 'Artisan profile not found');
      }

      if (action === 'approve') {
        profile.idVerification.isVerified = true;
        profile.idVerification.verifiedAt = new Date();
        profile.idVerification.verifiedBy = req.user._id;
        profile.idVerification.rejectionReason = null;
      } else if (action === 'reject') {
        profile.idVerification.isVerified = false;
        profile.idVerification.rejectedAt = new Date();
        profile.idVerification.rejectionReason =
          reason || 'Verification rejected';
        profile.idVerification.verifiedBy = req.user._id;
      } else {
        throw new AppError(
          'VALIDATION_ERROR',
          'Invalid action. Use approve or reject'
        );
      }

      await profile.save({ session });

      if (profile.userId) {
        await User.findByIdAndUpdate(
          profile.userId,
          {
            isIdentityVerified: action === 'approve',
            isVerified: action === 'approve'
          },
          { session }
        );
      }

      await recordAuditLog({
        adminId: req.user._id,
        action: action === 'approve'
          ? 'artisan_verification_approved'
          : 'artisan_verification_rejected',
        targetType: 'artisan',
        targetId: profile._id,
        details: action === 'approve'
          ? { decision: 'approve' }
          : {
              decision: 'reject',
              reason: profile.idVerification.rejectionReason
            },
        ipAddress: req.ip || null,
        session
      });
    });

    res.json({
      success: true,
      message: action === 'approve'
        ? 'Artisan verified successfully'
        : 'Verification rejected',
      data: { profile }
    });
  } catch (error) {
    next(error);
  } finally {
    await session.endSession();
  }
};

// ==========================================
// GET ALL ARTISANS (Admin view)
// ==========================================
exports.getAllArtisans = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const [artisans, total] = await Promise.all([
      ArtisanProfile.find().sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      ArtisanProfile.countDocuments()
    ]);

    // Get user data for artisans that have userId
    const validUserIds = artisans
      .filter(a => a.userId)
      .map(a => a.userId.toString());

    const users = validUserIds.length > 0
      ? await User.find({ _id: { $in: validUserIds.map(id => new mongoose.Types.ObjectId(id)) } })
          .select('fullName email phone profileImage isActive')
          .lean()
      : [];

    const userMap = new Map();
    users.forEach(u => userMap.set(u._id.toString(), u));

    const enriched = artisans.map(a => {
      const userData = a.userId ? userMap.get(a.userId.toString()) : null;
      return {
        id: a._id.toString(),
        userId: a.userId ? a.userId.toString() : null,
        name: userData?.fullName || a.name || a.fullName || 'Unknown Artisan',
        email: userData?.email || a.email || 'N/A',
        phone: userData?.phone || a.phone || 'N/A',
        profession: a.profession || 'Not specified',
        isVerified: a.idVerification?.isVerified || false,
        rating: a.averageRating || a.rating || 0,
        totalReviews: a.totalReviews || a.reviewCount || 0,
        completedJobs: a.completedJobs || 0,
        createdAt: a.createdAt,
        profileImage: userData?.profileImage || a.profileImage || null,
        isActive: userData?.isActive !== false,
        user: userData || null
      };
    });

    res.json({
      success: true,
      data: {
        artisans: enriched,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) }
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// GET ADMIN AUDIT LOGS
// ==========================================
exports.getAuditLogs = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 20,
      action,
      targetType,
      adminId,
      status,
      startDate,
      endDate
    } = req.query;

    const parsedPage = Number(page);
    const parsedLimit = Number(limit);

    if (
      !Number.isInteger(parsedPage) ||
      parsedPage < 1 ||
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > 100
    ) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Page must be a positive integer and limit must be between 1 and 100'
      );
    }

    const query = {};

    if (action) {
      if (typeof action !== 'string' || action.length > 100) {
        throw new AppError('VALIDATION_ERROR', 'Invalid audit action filter');
      }
      query.action = action.trim();
    }

    const allowedTargetTypes = [
      'user',
      'artisan',
      'job',
      'dispute',
      'transaction',
      'refund',
      'wallet',
      'system',
      'press_article'
    ];

    if (targetType) {
      if (!allowedTargetTypes.includes(targetType)) {
        throw new AppError('VALIDATION_ERROR', 'Invalid target type filter');
      }
      query.targetType = targetType;
    }

    if (adminId) {
      if (!mongoose.isValidObjectId(adminId)) {
        throw new AppError('VALIDATION_ERROR', 'Invalid administrator ID');
      }
      query.adminId = adminId;
    }

    if (status) {
      if (!['success', 'failure'].includes(status)) {
        throw new AppError('VALIDATION_ERROR', 'Invalid audit status filter');
      }
      query.status = status;
    }

    if (startDate || endDate) {
      query.createdAt = {};

      if (startDate) {
        const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(startDate);
        const parsedStartDate = new Date(startDate);

        if (
          Number.isNaN(parsedStartDate.getTime()) ||
          (isDateOnly && parsedStartDate.toISOString().slice(0, 10) !== startDate)
        ) {
          throw new AppError('VALIDATION_ERROR', 'Invalid start date');
        }

        query.createdAt.$gte = parsedStartDate;
      }

      if (endDate) {
        const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(endDate);
        const parsedEndDate = new Date(
          isDateOnly ? `${endDate}T23:59:59.999Z` : endDate
        );

        if (
          Number.isNaN(parsedEndDate.getTime()) ||
          (isDateOnly && parsedEndDate.toISOString().slice(0, 10) !== endDate)
        ) {
          throw new AppError('VALIDATION_ERROR', 'Invalid end date');
        }

        query.createdAt.$lte = parsedEndDate;
      }

      if (
        query.createdAt.$gte &&
        query.createdAt.$lte &&
        query.createdAt.$gte > query.createdAt.$lte
      ) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Start date cannot be later than end date'
        );
      }
    }

    const skip = (parsedPage - 1) * parsedLimit;

    const [auditLogs, total] = await Promise.all([
      AuditLog.find(query)
        .select('adminId action targetType targetId details status ipAddress createdAt')
        .populate('adminId', 'fullName email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .lean(),

      AuditLog.countDocuments(query)
    ]);

    res.json({
      success: true,
      data: {
        auditLogs,
        pagination: {
          page: parsedPage,
          limit: parsedLimit,
          total,
          pages: Math.ceil(total / parsedLimit)
        }
      }
    });
  } catch (error) {
    next(error);
  }
};