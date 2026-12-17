const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/User');
const ArtisanProfile = require('../models/ArtisanProfile');
const AuditLog = require('../models/AuditLog');
const adminController = require('../controllers/adminController');

let replicaSet;

jest.setTimeout(120000);

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const databaseName = 'trustedhand_artisan_verification_test';
  const uri = replicaSet.getUri(databaseName);
  const parsedUri = new URL(uri);

  if (
    !['127.0.0.1', 'localhost'].includes(parsedUri.hostname) ||
    parsedUri.pathname.replace(/^\/+/, '') !== databaseName
  ) {
    throw new Error('Refusing to connect to a non-test MongoDB database');
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000
  });

  await Promise.all([
    User.init(),
    ArtisanProfile.init(),
    AuditLog.init()
  ]);
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});

  if (replicaSet) {
    await replicaSet.stop().catch(() => {});
  }
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    ArtisanProfile.deleteMany({}),
    AuditLog.collection.deleteMany({})
  ]);
});

async function createTestScenario() {
  const [admin, artisanUser] = await User.create([
    {
      email: 'admin.artisan@example.com',
      password: 'TestPassword123!',
      role: 'admin',
      fullName: 'Test Admin',
      phone: '08030000011',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'artisan.verification@example.com',
      password: 'TestPassword123!',
      role: 'artisan',
      fullName: 'Test Artisan',
      phone: '08030000012',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  const profile = await ArtisanProfile.create({
    userId: artisanUser._id,
    profession: 'Electrician',
    skills: ['Electrical repairs'],
    experienceYears: '3-5',
    rate: {
      amount: 5000,
      period: 'job'
    },
    idVerification: {
      idType: 'nin',
      idNumber: 'TEST-NIN-DO-NOT-USE',
      isVerified: false
    }
  });

  return { admin, artisanUser, profile };
}

function createRequest(admin, profile, action, reason) {
  return {
    params: {
      id: profile._id.toString()
    },
    body: {
      action,
      reason
    },
    user: {
      _id: admin._id
    },
    ip: '127.0.0.1'
  };
}

function createResponse() {
  return {
    json: jest.fn()
  };
}

describe('Admin artisan verification audit logging', () => {
  test('records when an administrator approves an artisan', async () => {
    const { admin, artisanUser, profile } = await createTestScenario();

    const req = createRequest(admin, profile, 'approve');
    const res = createResponse();
    const next = jest.fn();

    await adminController.verifyArtisan(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const updatedProfile = await ArtisanProfile.findById(profile._id);
    expect(updatedProfile.idVerification.isVerified).toBe(true);

    const updatedUser = await User.findById(artisanUser._id);
    expect(updatedUser.isIdentityVerified).toBe(true);
    expect(updatedUser.isVerified).toBe(true);

    const auditLog = await AuditLog.findOne({
      adminId: admin._id,
      targetId: profile._id,
      action: 'artisan_verification_approved'
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog.targetType).toBe('artisan');
    expect(auditLog.details.decision).toBe('approve');
    expect(auditLog.details).not.toHaveProperty('idNumber');
    expect(auditLog.details).not.toHaveProperty('documentImage');
  });

  test('records when an administrator rejects an artisan', async () => {
    const { admin, artisanUser, profile } = await createTestScenario();

    const reason = 'Submitted identity document is unclear';
    const req = createRequest(admin, profile, 'reject', reason);
    const res = createResponse();
    const next = jest.fn();

    await adminController.verifyArtisan(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const updatedProfile = await ArtisanProfile.findById(profile._id);
    expect(updatedProfile.idVerification.isVerified).toBe(false);
    expect(updatedProfile.idVerification.rejectionReason).toBe(reason);

    const updatedUser = await User.findById(artisanUser._id);
    expect(updatedUser.isIdentityVerified).toBe(false);
    expect(updatedUser.isVerified).toBe(false);

    const auditLog = await AuditLog.findOne({
      adminId: admin._id,
      targetId: profile._id,
      action: 'artisan_verification_rejected'
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog.targetType).toBe('artisan');
    expect(auditLog.details.decision).toBe('reject');
    expect(auditLog.details.reason).toBe(reason);
    expect(auditLog.details).not.toHaveProperty('idNumber');
    expect(auditLog.details).not.toHaveProperty('documentImage');
  });
});