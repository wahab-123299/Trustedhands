const mongoose = require('mongoose');

const milestoneSchema = new mongoose.Schema({
  jobId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Job',
    required: [true, 'Job ID is required'],
    index: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  title: {
    type: String,
    required: [true, 'Milestone title is required'],
    trim: true,
    maxlength: [200, 'Title cannot exceed 200 characters']
  },
  description: {
    type: String,
    trim: true,
    maxlength: [1000, 'Description cannot exceed 1000 characters']
  },
    amount: {
    type: Number,
    required: [true, 'Milestone amount is required'],
    min: [1000, 'Milestone amount must be at least ₦1,000']
  },
  platformFee: {
    type: Number,
    min: 0,
    default: 0
  },
  artisanAmount: {
    type: Number,
    min: 0,
    default: 0
  },
    releasedAmount: {
    type: Number,
    min: 0,
    default: 0
  },
  fundingTransactionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    default: null
  },
  releaseTransactionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    default: null
  },
  releasedAt: {
    type: Date,
    default: null
  },
  percentOfTotal: {
    type: Number,
    min: 0,
    max: 100
  },
  status: {
    type: String,
    enum: [
      'pending',
      'in_progress',
      'completed',
      'revision_requested',
      'approved',
      'released',
      'disputed',
      'cancelled'
    ],
    default: 'pending'
  },
  dueDate: {
    type: Date
  },
  completedAt: {
    type: Date,
    default: null
  },
  completedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  completionNote: {
    type: String,
    trim: true,
    maxlength: [1000, 'Completion note cannot exceed 1000 characters']
  },
  approvalNote: {
    type: String,
    trim: true,
    maxlength: [1000, 'Approval note cannot exceed 1000 characters']
  },
    deliverables: [{
    url: {
      type: String,
      required: true
    },
    description: {
      type: String,
      trim: true,
      maxlength: [500, 'Deliverable description cannot exceed 500 characters']
    },
    uploadedAt: {
      type: Date,
      default: Date.now
    }
  }],
    revisionRequest: {
    reason: {
      type: String,
      trim: true,
      maxlength: [1000, 'Revision reason cannot exceed 1000 characters']
    },
    requestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    requestedAt: {
      type: Date
    }
  },
  approvedAt: {
    type: Date
  },
  approvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  attachments: [{
    url: {
      type: String,
      required: true
    },
    filename: String,
    uploadedAt: {
      type: Date,
      default: Date.now
    },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }
  }],
  notes: [{
    text: {
      type: String,
      required: true,
      maxlength: [1000, 'Note cannot exceed 1000 characters']
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    createdAt: {
      type: Date,
      default: Date.now
    }
  }],
  order: {
    type: Number,
    default: 0
  },
  isActive: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

milestoneSchema.index({ jobId: 1, status: 1 });
milestoneSchema.index({ jobId: 1, order: 1 });
milestoneSchema.index({ createdBy: 1 });

milestoneSchema.virtual('isOverdue').get(function() {
  if (!this.dueDate || ['completed', 'approved', 'released', 'cancelled'].includes(this.status)) {
    return false;
  }
  return new Date() > this.dueDate;
});

milestoneSchema.virtual('daysUntilDue').get(function() {
  if (!this.dueDate || ['completed', 'approved', 'released', 'cancelled'].includes(this.status)) {
    return null;
  }
  const diff = this.dueDate - new Date();
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
});

milestoneSchema.methods.complete = async function(userId) {
  const allowedStatuses = ['pending', 'in_progress', 'revision_requested'];

  if (!allowedStatuses.includes(this.status)) {
    throw new Error('Milestone cannot be completed in its current status');
  }

  if (!userId) {
    throw new Error('User ID is required to complete a milestone');
  }

  this.status = 'completed';
  this.completedAt = new Date();
  this.completedBy = userId;

  return await this.save();
};

milestoneSchema.methods.approve = async function(userId) {
  if (this.status !== 'completed') {
    throw new Error('Milestone must be completed before approval');
  }

  if (!userId) {
    throw new Error('User ID is required to approve a milestone');
  }

  this.status = 'approved';
  this.approvedAt = new Date();
  this.approvedBy = userId;

  return await this.save();
};

milestoneSchema.methods.dispute = async function(reason, userId) {
  if (this.status === 'approved' || this.status === 'released' || this.status === 'cancelled') {
    throw new Error('Cannot dispute an approved, released, or cancelled milestone');
  }

  if (!reason || !reason.trim()) {
    throw new Error('A dispute reason is required');
  }

  if (!userId) {
    throw new Error('User ID is required to file a dispute');
  }

  this.status = 'disputed';

  this.notes.push({
    text: `Dispute filed: ${reason.trim()}`,
    createdBy: userId
  });

  return await this.save();
};

milestoneSchema.methods.addNote = async function(text, userId) {
  this.notes.push({ text, createdBy: userId });
  return await this.save();
};

milestoneSchema.methods.addAttachment = async function(url, filename, userId) {
  this.attachments.push({ url, filename, uploadedBy: userId });
  return await this.save();
};

// Calculate milestone completion progress
milestoneSchema.statics.calculateProgress = async function(jobId) {
  const milestones = await this.find({ jobId });

  if (milestones.length === 0) {
    return 0;
  }

  const completedCount = milestones.filter(m =>
    ['completed', 'approved', 'released'].includes(m.status)
  ).length;

  return Math.round((completedCount / milestones.length) * 100);
};

// Calculate total amount actually released
milestoneSchema.statics.getTotalReleased = async function(jobId) {
  const result = await this.aggregate([
    {
      $match: {
        jobId: new mongoose.Types.ObjectId(jobId),
        status: 'released'
      }
    },
    {
      $group: {
        _id: null,
        totalReleased: { $sum: '$releasedAmount' }
      }
    }
  ]);

  return result.length > 0 ? result[0].totalReleased : 0;
};

milestoneSchema.pre('save', function(next) {
  if (this.title) this.title = this.title.trim();
  if (this.description) this.description = this.description.trim();
  next();
});

const Milestone = mongoose.model('Milestone', milestoneSchema);

module.exports = Milestone;