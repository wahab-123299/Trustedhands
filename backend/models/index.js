// models/index.js
const User = require('./User');
const ArtisanProfile = require('./ArtisanProfile');
const Job = require('./Job');
const AuditLog = require('./AuditLog');
const Transaction = require('./Transaction');
const Wallet = require('./Wallet');
const Conversation = require('./Conversation');
const Message = require('./Message');
const AvailabilitySlot = require('./AvailabilitySlot');
const RecurringPattern = require('./RecurringPattern');
const Favorite = require('./Favorite');
const Milestone = require('./Milestone');
const LoginAttempt = require('./LoginAttempt');

module.exports = {
  User,
  ArtisanProfile,
  Job,
  AuditLog,
  Transaction,
  Wallet,
  Conversation,
  Message,
  AvailabilitySlot,
  RecurringPattern,
  Favorite,
  Milestone,
  LoginAttempt
};