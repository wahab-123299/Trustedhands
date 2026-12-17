// Set test-only JWT secrets before importing the application.
process.env.JWT_SECRET = 'trustedhand-test-jwt-secret-for-audit-route';
process.env.JWT_REFRESH_SECRET = 'trustedhand-test-refresh-secret-for-audit-route';

const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const authMiddleware = require('../middleware/authMiddleware');
const app = require('../app');

let replicaSet;
let admin;
let customer;
let adminToken;
let customerToken;

jest.setTimeout(120000);

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const databaseName = 'trustedhand_admin_audit_route_test';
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
    AuditLog.collection.deleteMany({})
  ]);

  [admin, customer] = await User.create([
    {
      email: 'admin.route@example.com',
      password: 'TestPassword123!',
      role: 'admin',
      fullName: 'Route Administrator',
      phone: '08030000021',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'customer.route@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Route Customer',
      phone: '08030000022',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  adminToken = authMiddleware.generateTokens(admin).accessToken;
  customerToken = authMiddleware.generateTokens(customer).accessToken;

  await AuditLog.create({
    adminId: admin._id,
    action: 'user_deactivated',
    targetType: 'user',
    targetId: customer._id,
    details: { isActive: false },
    status: 'success',
    ipAddress: '127.0.0.1'
  });
});

describe('GET /api/admin/audit-logs authorization', () => {
  test('allows an authenticated administrator to retrieve audit logs', async () => {
    const response = await request(app)
      .get('/api/admin/audit-logs')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.auditLogs).toHaveLength(1);
    expect(response.body.data.auditLogs[0].action).toBe('user_deactivated');
  });

  test('rejects an authenticated customer', async () => {
    const response = await request(app)
      .get('/api/admin/audit-logs')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(response.status).toBe(403);
  });

  test('rejects a request without an authentication token', async () => {
    const response = await request(app)
      .get('/api/admin/audit-logs');

    expect(response.status).toBe(401);
  });
});