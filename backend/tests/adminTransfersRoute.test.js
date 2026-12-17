// Set test-only JWT secrets before importing the application.
process.env.JWT_SECRET = 'trustedhand-test-jwt-secret-for-transfers-route';
process.env.JWT_REFRESH_SECRET = 'trustedhand-test-refresh-secret-for-transfers-route';

const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/User');
const Transaction = require('../models/Transaction');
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

  const databaseName = 'trustedhand_admin_transfers_route_test';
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
    Transaction.init()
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
    Transaction.deleteMany({})
  ]);

  [admin, customer] = await User.create([
    {
      email: 'admin.transfers.route@example.com',
      password: 'TestPassword123!',
      role: 'admin',
      fullName: 'Transfer Administrator',
      phone: '08030000031',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'customer.transfers.route@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Transfer Customer',
      phone: '08030000032',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  adminToken = authMiddleware.generateTokens(admin).accessToken;
  customerToken = authMiddleware.generateTokens(customer).accessToken;

  await Transaction.create({
    payeeId: customer._id,
    amount: 25000,
    netAmount: 22500,
    type: 'withdrawal',
    status: 'success',
    paystackTransferReference: 'TRF-ROUTE-TEST-001',
    paystackTransferId: 'TRANSFER-ROUTE-001',
    metadata: {
      bankName: 'Test Bank',
      accountNumber: '0123456789'
    }
  });
});

describe('GET /api/admin/transfers authorization', () => {
  test('allows an authenticated administrator to retrieve transfers', async () => {
    const response = await request(app)
      .get('/api/admin/transfers')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.transfers).toHaveLength(1);
    expect(response.body.data.transfers[0].paystackTransferReference)
      .toBe('TRF-ROUTE-TEST-001');
    expect(response.body.data.transfers[0].accountNumberLast4).toBe('6789');
    expect(response.body.data.transfers[0].accountNumber).toBeUndefined();
  });

  test('rejects an authenticated customer', async () => {
    const response = await request(app)
      .get('/api/admin/transfers')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(response.status).toBe(403);
  });

  test('rejects a request without an authentication token', async () => {
    const response = await request(app)
      .get('/api/admin/transfers');

    expect(response.status).toBe(401);
  });
});