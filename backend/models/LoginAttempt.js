const mongoose = require('mongoose');

const loginAttemptSchema = new mongoose.Schema({
  emailHash: {
    type: String,
    required: true,
    select: false,
    match: /^[a-f0-9]{64}$/
  },

  ipHash: {
    type: String,
    required: true,
    select: false,
    match: /^[a-f0-9]{64}$/
  },

  attempts: {
    type: Number,
    required: true,
    default: 0,
    min: 0
  },

  lockedUntil: {
    type: Date,
    default: null
  },

  expiresAt: {
    type: Date,
    required: true
  }
}, {
  timestamps: true,
  strict: true
});

loginAttemptSchema.index(
  { emailHash: 1, ipHash: 1 },
  { unique: true }
);

loginAttemptSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0 }
);

module.exports = mongoose.model('LoginAttempt', loginAttemptSchema);
