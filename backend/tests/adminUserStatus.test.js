const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const ArtisanProfile = require('../models/ArtisanProfile');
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

  const databaseName = 'trustedhand_admin_user_status_test';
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
    AuditLog.init(),
    ArtisanProfile.init()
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
    AuditLog.collection.deleteMany({})
  ]);
});

async function createTestUsers() {
  const [admin, customer] = await User.create([
    {
      email: 'admin.status@example.com',
      password: 'TestPassword123!',
      role: 'admin',
      fullName: 'Test Admin',
      phone: '08030000001',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'customer.status@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Test Customer',
      phone: '08030000002',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  return { admin, customer };
}

function createRequest(admin, customer, isActive) {
  return {
    params: {
      userId: customer._id.toString()
    },
    body: {
      isActive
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

describe('Admin user status audit logging', () => {
  test('records when an administrator deactivates a user', async () => {
    const { admin, customer } = await createTestUsers();

    const req = createRequest(admin, customer, false);
    const res = createResponse();
    const next = jest.fn();

    await adminController.toggleUserStatus(req, res, next);

    expect(next).not.toHaveBeenCalled();


    const responseData = res.json.mock.calls[0][0].data.user;

    expect(responseData).toBeDefined();
    expect(responseData.isActive).toBe(false);

    expect(responseData).not.toHaveProperty('password');
    expect(responseData).not.toHaveProperty('refreshTokens');
    expect(responseData).not.toHaveProperty('blacklistedTokens');
    expect(responseData).not.toHaveProperty('passwordResetToken');
    expect(responseData).not.toHaveProperty('googleId');
    expect(responseData).not.toHaveProperty('facebookId');

    const updatedUser = await User.findById(customer._id);
    expect(updatedUser.isActive).toBe(false);

    const auditLog = await AuditLog.findOne({
      adminId: admin._id,
      targetId: customer._id,
      action: 'user_deactivated'
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog.targetType).toBe('user');
    expect(auditLog.details.isActive).toBe(false);
  });

  test('records when an administrator activates a user', async () => {
    const { admin, customer } = await createTestUsers();

    await User.findByIdAndUpdate(customer._id, {
      isActive: false
    });

    const req = createRequest(admin, customer, true);
    const res = createResponse();
    const next = jest.fn();

    await adminController.toggleUserStatus(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const updatedUser = await User.findById(customer._id);
    expect(updatedUser.isActive).toBe(true);

    const auditLog = await AuditLog.findOne({
      adminId: admin._id,
      targetId: customer._id,
      action: 'user_activated'
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog.targetType).toBe('user');
    expect(auditLog.details.isActive).toBe(true);
  });
  test('rejects an invalid user ID', async () => {
    const { admin, customer } = await createTestUsers();

    const req = createRequest(admin, customer, false);
    req.params.userId = 'invalid-user-id';

    const res = createResponse();
    const next = jest.fn();

    await adminController.toggleUserStatus(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Invalid user ID'
      })
    );

    expect(res.json).not.toHaveBeenCalled();

    const unchangedUser = await User.findById(customer._id);
    expect(unchangedUser.isActive).toBe(true);

    const auditLogCount = await AuditLog.countDocuments({});
    expect(auditLogCount).toBe(0);
  });
  test('rejects a non-boolean isActive value', async () => {
    const { admin, customer } = await createTestUsers();

    const req = createRequest(admin, customer, 'false');
    const res = createResponse();
    const next = jest.fn();

    await adminController.toggleUserStatus(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'isActive must be a boolean'
      })
    );

    expect(res.json).not.toHaveBeenCalled();

    const unchangedUser = await User.findById(customer._id);
    expect(unchangedUser.isActive).toBe(true);

    const auditLogCount = await AuditLog.countDocuments({});
    expect(auditLogCount).toBe(0);
  });
    test('does not expose sensitive fields when retrieving all users', async () => {
    const { admin, customer } = await createTestUsers();

    const req = {
      query: {}
    };
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAllUsers(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const users = res.json.mock.calls[0][0].data.users;

    expect(users).toBeDefined();
    expect(users.length).toBe(2);

    const returnedCustomer = users.find(
      user => user._id.toString() === customer._id.toString()
    );

    expect(returnedCustomer).toBeDefined();
    expect(returnedCustomer.email).toBe(customer.email);

    expect(returnedCustomer).not.toHaveProperty('password');
    expect(returnedCustomer).not.toHaveProperty('refreshTokens');
    expect(returnedCustomer).not.toHaveProperty('blacklistedTokens');
    expect(returnedCustomer).not.toHaveProperty('emailVerificationToken');
    expect(returnedCustomer).not.toHaveProperty('passwordResetToken');
    expect(returnedCustomer).not.toHaveProperty('googleId');
    expect(returnedCustomer).not.toHaveProperty('facebookId');
  });
});