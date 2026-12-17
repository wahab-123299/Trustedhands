const mongoose = require('mongoose');

const withdrawalSchema = new mongoose.Schema({
  amount: {
    type: Number,
    required: true,
    min: [100, 'Minimum withdrawal is ₦100']
  },
  status: {
    type: String,
    enum: ['pending', 'processing', 'completed', 'failed', 'cancelled', 'reversed'],
    default: 'pending'
  },
  paystackTransferReference: String,
  paystackTransferId: String,
  balanceDeducted: {
    type: Boolean,
    default: false
  },
  balanceReversed: {
    type: Boolean,
    default: false
  },
  reason: String,
  failureCode: String,
  requestedAt: {
    type: Date,
    default: Date.now
  },
  processedAt: Date,
  completedAt: Date,
  metadata: {
    type: Map,
    of: String
  }
}, { _id: true });

const walletSchema = new mongoose.Schema({
  artisanId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: [true, 'Artisan ID is required'],
    unique: true
    // ❌ REMOVED: index: true (unique: true already creates the index)
  },
  balance: {
    type: Number,
    default: 0,
    min: [0, 'Balance cannot be negative'],
    set: v => Math.round(v * 100) / 100
  },
  totalEarned: {
    type: Number,
    default: 0,
    min: 0,
    set: v => Math.round(v * 100) / 100
  },
  totalWithdrawn: {
    type: Number,
    default: 0,
    min: 0,
    set: v => Math.round(v * 100) / 100
  },
  pendingBalance: {
    type: Number,
    default: 0,
    min: 0,
    set: v => Math.round(v * 100) / 100
  },
  totalPendingWithdrawal: {
    type: Number,
    default: 0,
    min: 0,
    set: v => Math.round(v * 100) / 100
  },
  bankDetails: {
    bankName: { type: String, trim: true },
    accountNumber: { 
      type: String, 
      trim: true,
      validate: {
        validator: function(v) {
          return !v || /^\d{10}$/.test(v);
        },
        message: 'Account number must be 10 digits'
      }
    },
    accountName: { type: String, trim: true },
    bankCode: { type: String, trim: true },
    paystackRecipientCode: { type: String, trim: true },
    isVerified: {
      type: Boolean,
      default: false
    },
    verifiedAt: Date
  },
  transactions: [{
    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Transaction',
      required: true
    },
    type: {
      type: String,
      enum: ['credit', 'debit'],
      required: true
    }
  }],
  withdrawalHistory: [withdrawalSchema],
  stats: {
    totalJobsCompleted: { type: Number, default: 0 },
    totalCustomersServed: { type: Number, default: 0 },
    averageJobValue: { type: Number, default: 0 }
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// ==========================================
// INDEXES
// ==========================================

// ❌ REMOVED: walletSchema.index({ artisanId: 1 });
// unique: true on the artisanId field already creates this index automatically

walletSchema.index({ 'bankDetails.paystackRecipientCode': 1 });
walletSchema.index({ 'withdrawalHistory.status': 1, 'withdrawalHistory.requestedAt': -1 });

// ==========================================
// VIRTUALS
// ==========================================

walletSchema.virtual('availableForWithdrawal').get(function() {
  return Math.max(0, this.balance - this.totalPendingWithdrawal);
});

walletSchema.virtual('netWorth').get(function() {
  return this.balance + this.pendingBalance;
});

// ==========================================
// INSTANCE METHODS
// ==========================================

walletSchema.methods.addEarnings = async function(amount, transactionId, type = 'job_payment') {
  if (amount <= 0) {
    throw new Error('Amount must be positive');
  }

  const roundedAmount = Math.round(amount * 100) / 100;
  
  this.balance += roundedAmount;
  this.totalEarned += roundedAmount;
  
  if (transactionId) {
    this.transactions.push({
      transaction: transactionId,
      type: 'credit'
    });
  }

  if (type === 'job_payment') {
    this.stats.totalJobsCompleted += 1;
    const totalValue = this.stats.averageJobValue * (this.stats.totalJobsCompleted - 1) + roundedAmount;
    this.stats.averageJobValue = totalValue / this.stats.totalJobsCompleted;
  }

  return this.save();
};

walletSchema.methods.releasePendingBalance = async function(amount) {
  if (amount <= 0) {
    throw new Error('Amount must be positive');
  }

  const roundedAmount = Math.round(amount * 100) / 100;
  
  if (roundedAmount > this.pendingBalance) {
    throw new Error('Insufficient pending balance');
  }

  this.pendingBalance -= roundedAmount;
  this.balance += roundedAmount;

  return this.save();
};

walletSchema.methods.holdInPending = async function(amount) {
  if (amount <= 0) {
    throw new Error('Amount must be positive');
  }

  const roundedAmount = Math.round(amount * 100) / 100;
  this.pendingBalance += roundedAmount;

  return this.save();
};

walletSchema.methods.requestWithdrawal = async function(amount) {
  const roundedAmount = Math.round(Number(amount) * 100) / 100;

  if (!Number.isFinite(roundedAmount) || roundedAmount < 500) {
    throw new Error('Minimum withdrawal amount is ₦500');
  }

  if (!this.bankDetails?.accountNumber || !this.bankDetails?.bankCode) {
    throw new Error('Bank account details not configured. Please update your bank details first.');
  }

  const withdrawalId = new mongoose.Types.ObjectId();
  const requestedAt = new Date();

  const updatedWallet = await this.constructor.findOneAndUpdate(
    {
      _id: this._id,
        $expr: {
          $gte: [
            {
              $subtract: [
                { $ifNull: ['$balance', 0] },
                { $ifNull: ['$totalPendingWithdrawal', 0] }
              ]
            },
            roundedAmount
          ]
        }
    },
    {
      $inc: {
        totalPendingWithdrawal: roundedAmount
      },
      $push: {
        withdrawalHistory: {
          _id: withdrawalId,
          amount: roundedAmount,
          status: 'pending',
          requestedAt
        }
      }
    },
    {
      new: true,
      runValidators: true
    }
  );

  if (!updatedWallet) {
    throw new Error('Insufficient available balance or wallet could not be updated.');
  }

  const createdWithdrawal = updatedWallet.withdrawalHistory.id(withdrawalId);

  if (!createdWithdrawal) {
    throw new Error('Withdrawal reservation could not be confirmed.');
  }

  return {
    withdrawal: createdWithdrawal,
    withdrawalId: createdWithdrawal._id,
    wallet: updatedWallet
  };
};

walletSchema.methods.processWithdrawal = async function(withdrawalId, paystackReference) {
  if (!paystackReference) {
    throw new Error('Paystack transfer reference is required');
  }

  const withdrawal = this.withdrawalHistory.id(withdrawalId);

  if (!withdrawal) {
    throw new Error('Withdrawal not found');
  }

  if (
    withdrawal.status === 'processing' &&
    withdrawal.paystackTransferReference === paystackReference
  ) {
    return this.constructor.findById(this._id);
  }

  if (withdrawal.status !== 'pending') {
    throw new Error(`Cannot process withdrawal with status: ${withdrawal.status}`);
  }

  const updatedWallet = await this.constructor.findOneAndUpdate(
    {
      _id: this._id,
      withdrawalHistory: {
        $elemMatch: {
          _id: withdrawalId,
          status: 'pending'
        }
      }
    },
    {
      $set: {
        'withdrawalHistory.$.status': 'processing',
        'withdrawalHistory.$.paystackTransferReference': paystackReference
      }
    },
    { new: true, runValidators: true }
  );

  if (updatedWallet) {
    return updatedWallet;
  }

  const latestWallet = await this.constructor.findById(this._id);
  const latestWithdrawal = latestWallet?.withdrawalHistory.id(withdrawalId);

  if (
    latestWithdrawal?.status === 'processing' &&
    latestWithdrawal.paystackTransferReference === paystackReference
  ) {
    return latestWallet;
  }

  throw new Error('Withdrawal processing could not be confirmed');
};


walletSchema.methods.completeWithdrawal = async function(paystackReference, paystackTransferId) {
  const withdrawal = this.withdrawalHistory.find(
    w => w.paystackTransferReference === paystackReference
  );

  if (!withdrawal) {
    throw new Error('Withdrawal not found with reference: ' + paystackReference);
  }

  // Prevent a second balance deduction.
  if (withdrawal.status === 'completed' && withdrawal.balanceDeducted === true) {
    return this.constructor.findById(this._id);
  }

  if (withdrawal.status !== 'processing') {
    throw new Error(`Cannot complete withdrawal with status: ${withdrawal.status}`);
  }

  const amount = Math.round(Number(withdrawal.amount) * 100) / 100;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Invalid withdrawal amount');
  }

  const updatedWallet = await this.constructor.findOneAndUpdate(
    {
      _id: this._id,
      balance: { $gte: amount },
      totalPendingWithdrawal: { $gte: amount },
      withdrawalHistory: {
        $elemMatch: {
          paystackTransferReference: paystackReference,
          status: 'processing',
          balanceDeducted: { $ne: true }
        }
      }
    },
    {
      $set: {
        'withdrawalHistory.$.status': 'completed',
        'withdrawalHistory.$.balanceDeducted': true,
        'withdrawalHistory.$.balanceReversed': false,
        'withdrawalHistory.$.processedAt': new Date(),
        'withdrawalHistory.$.completedAt': new Date(),
        'withdrawalHistory.$.paystackTransferId': String(paystackTransferId || '')
      },
      $inc: {
        balance: -amount,
        totalWithdrawn: amount,
        totalPendingWithdrawal: -amount
      }
    },
    { new: true }
  );

  if (updatedWallet) {
    return updatedWallet;
  }

  // Check whether another webhook already completed it.
  const latestWallet = await this.constructor.findById(this._id);
  const latestWithdrawal = latestWallet?.withdrawalHistory.find(
    w => w.paystackTransferReference === paystackReference
  );

  if (
    latestWithdrawal?.status === 'completed' &&
    latestWithdrawal.balanceDeducted === true
  ) {
    return latestWallet;
  }

  throw new Error(
    'Withdrawal completion could not be confirmed. Wallet balance or pending reservation may be insufficient.'
  );
};

walletSchema.methods.failWithdrawal = async function(paystackReference, reason, failureCode) {
  const withdrawal = this.withdrawalHistory.find(
    w => w.paystackTransferReference === paystackReference
  );

  if (!withdrawal) {
    throw new Error('Withdrawal not found with reference: ' + paystackReference);
  }

  if (withdrawal.status === 'failed') {
    return this.constructor.findById(this._id);
  }

  if (!['pending', 'processing'].includes(withdrawal.status)) {
    throw new Error(`Cannot fail withdrawal with status: ${withdrawal.status}`);
  }

  const amount = Math.round(Number(withdrawal.amount) * 100) / 100;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Invalid withdrawal amount');
  }

  const updatedWallet = await this.constructor.findOneAndUpdate(
    {
      _id: this._id,
      totalPendingWithdrawal: { $gte: amount },
      withdrawalHistory: {
        $elemMatch: {
          paystackTransferReference: paystackReference,
          status: { $in: ['pending', 'processing'] }
        }
      }
    },
    {
      $set: {
        'withdrawalHistory.$.status': 'failed',
        'withdrawalHistory.$.reason': reason || 'Transfer failed',
        'withdrawalHistory.$.failureCode': failureCode || 'transfer_failed',
        'withdrawalHistory.$.processedAt': new Date()
      },
      $inc: {
        totalPendingWithdrawal: -amount
      }
    },
    { new: true }
  );

  if (updatedWallet) {
    return updatedWallet;
  }

  const latestWallet = await this.constructor.findById(this._id);
  const latestWithdrawal = latestWallet?.withdrawalHistory.find(
    w => w.paystackTransferReference === paystackReference
  );

  if (latestWithdrawal?.status === 'failed') {
    return latestWallet;
  }

  throw new Error('Withdrawal failure could not be confirmed');
};

walletSchema.methods.reverseWithdrawal = async function(paystackReference, reason) {
  const withdrawal = this.withdrawalHistory.find(
    w => w.paystackTransferReference === paystackReference
  );

  if (!withdrawal) {
    throw new Error('Withdrawal not found with reference: ' + paystackReference);
  }

  if (withdrawal.status === 'reversed') {
    return this.constructor.findById(this._id);
  }

  if (withdrawal.status !== 'completed') {
    throw new Error(`Cannot reverse withdrawal with status: ${withdrawal.status}`);
  }

  const amount = Math.round(Number(withdrawal.amount) * 100) / 100;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Invalid withdrawal amount');
  }

  let updatedWallet;

  if (withdrawal.balanceDeducted === true) {
    updatedWallet = await this.constructor.findOneAndUpdate(
      {
        _id: this._id,
        totalWithdrawn: { $gte: amount },
        withdrawalHistory: {
          $elemMatch: {
            paystackTransferReference: paystackReference,
            status: 'completed',
            balanceDeducted: true,
            balanceReversed: { $ne: true }
          }
        }
      },
      {
        $set: {
          'withdrawalHistory.$.status': 'reversed',
          'withdrawalHistory.$.balanceReversed': true,
          'withdrawalHistory.$.reason': reason || 'Transfer reversed',
          'withdrawalHistory.$.processedAt': new Date()
        },
        $inc: {
          balance: amount,
          totalWithdrawn: -amount
        }
      },
      { new: true }
    );
  } else {
    updatedWallet = await this.constructor.findOneAndUpdate(
      {
        _id: this._id,
        withdrawalHistory: {
          $elemMatch: {
            paystackTransferReference: paystackReference,
            status: 'completed',
            balanceDeducted: { $ne: true }
          }
        }
      },
      {
        $set: {
          'withdrawalHistory.$.status': 'reversed',
          'withdrawalHistory.$.reason': reason || 'Transfer reversed',
          'withdrawalHistory.$.processedAt': new Date()
        }
      },
      { new: true }
    );
  }

  if (updatedWallet) {
    return updatedWallet;
  }

  const latestWallet = await this.constructor.findById(this._id);
  const latestWithdrawal = latestWallet?.withdrawalHistory.find(
    w => w.paystackTransferReference === paystackReference
  );

  if (latestWithdrawal?.status === 'reversed') {
    return latestWallet;
  }

  throw new Error('Withdrawal reversal could not be confirmed');
};

walletSchema.methods.cancelWithdrawal = async function(withdrawalId) {
  const withdrawal = this.withdrawalHistory.id(withdrawalId);

  if (!withdrawal) {
    throw new Error('Withdrawal not found');
  }

  if (withdrawal.status === 'cancelled') {
    return this.constructor.findById(this._id);
  }

  if (withdrawal.status !== 'pending') {
    throw new Error(`Cannot cancel withdrawal with status: ${withdrawal.status}`);
  }

  const amount = Math.round(Number(withdrawal.amount) * 100) / 100;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Invalid withdrawal amount');
  }

  const updatedWallet = await this.constructor.findOneAndUpdate(
    {
      _id: this._id,
      totalPendingWithdrawal: { $gte: amount },
      withdrawalHistory: {
        $elemMatch: {
          _id: withdrawalId,
          status: 'pending'
        }
      }
    },
    {
      $set: {
        'withdrawalHistory.$.status': 'cancelled',
        'withdrawalHistory.$.processedAt': new Date()
      },
      $inc: {
        totalPendingWithdrawal: -amount
      }
    },
    { new: true }
  );

  if (updatedWallet) {
    return updatedWallet;
  }

  const latestWallet = await this.constructor.findById(this._id);
  const latestWithdrawal = latestWallet?.withdrawalHistory.id(withdrawalId);

  if (latestWithdrawal?.status === 'cancelled') {
    return latestWallet;
  }

  throw new Error('Withdrawal cancellation could not be confirmed');
};


walletSchema.methods.updateBankDetails = async function(bankDetails) {
  if (bankDetails.accountNumber && !/^\d{10}$/.test(bankDetails.accountNumber)) {
    throw new Error('Account number must be 10 digits');
  }
  
  this.bankDetails = {
    ...this.bankDetails?.toObject?.() || this.bankDetails || {},
    ...bankDetails,
    isVerified: false,
    verifiedAt: undefined
  };
  
  return this.save();
};

walletSchema.methods.getSummary = function() {
  return {
    balance: this.balance,
    pendingBalance: this.pendingBalance,
    totalEarned: this.totalEarned,
    totalWithdrawn: this.totalWithdrawn,
    totalPendingWithdrawal: this.totalPendingWithdrawal,
    availableForWithdrawal: this.availableForWithdrawal,
    netWorth: this.netWorth,
    bankDetails: {
      bankName: this.bankDetails?.bankName,
      accountNumber: this.bankDetails?.accountNumber ? 
        `****${this.bankDetails.accountNumber.slice(-4)}` : null,
      accountName: this.bankDetails?.accountName,
      isVerified: this.bankDetails?.isVerified
    },
    stats: this.stats,
    recentWithdrawals: this.withdrawalHistory
      .sort((a, b) => b.requestedAt - a.requestedAt)
      .slice(0, 5)
  };
};

// ==========================================
// STATIC METHODS
// ==========================================

walletSchema.statics.findByArtisan = function(artisanId) {
  return this.findOne({ artisanId })
    .populate('transactions.transaction', 'amount type status createdAt')
    .populate('artisanId', 'fullName email phone');
};

walletSchema.statics.getPlatformStats = async function() {
  const stats = await this.aggregate([
    {
      $group: {
        _id: null,
        totalBalance: { $sum: '$balance' },
        totalPending: { $sum: '$pendingBalance' },
        totalEarned: { $sum: '$totalEarned' },
        totalWithdrawn: { $sum: '$totalWithdrawn' },
        totalArtisans: { $sum: 1 }
      }
    }
  ]);

  return stats[0] || {
    totalBalance: 0,
    totalPending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    totalArtisans: 0
  };
};

module.exports = mongoose.model('Wallet', walletSchema);