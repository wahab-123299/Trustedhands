const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema({
  adminId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },

  action: {
    type: String,
    required: true,
    trim: true,
    maxlength: 100
  },

  targetType: {
    type: String,
    required: true,
    enum: [
      'user',
      'artisan',
      'job',
      'dispute',
      'transaction',
      'refund',
      'wallet',
      'system',
      'press_article'
    ]
  },

  targetId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null
  },

  details: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },

  status: {
    type: String,
    enum: ['success', 'failure'],
    default: 'success',
    required: true
  },

  ipAddress: {
    type: String,
    maxlength: 100,
    default: null
  }
}, {
  timestamps: true,
  strict: true
});

// Prevent existing audit records from being modified.
auditLogSchema.pre('save', function (next) {
  if (!this.isNew) {
    return next(new Error('Audit log records cannot be modified'));
  }

  next();
});

// Prevent query-based updates and deletions.
auditLogSchema.pre(
  /^(updateOne|updateMany|findOneAndUpdate|findOneAndDelete|deleteOne|deleteMany|replaceOne|findOneAndReplace)$/,
  function (next) {
    next(new Error('Audit log records cannot be modified or deleted'));
  }
);

// Prevent document-level deletion.
auditLogSchema.pre(
  'deleteOne',
  { document: true, query: false },
  function (next) {
    next(new Error('Audit log records cannot be deleted'));
  }
);


auditLogSchema.index({ adminId: 1, createdAt: -1 });
auditLogSchema.index({ targetType: 1, targetId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });

module.exports = mongoose.model('AuditLog', auditLogSchema);