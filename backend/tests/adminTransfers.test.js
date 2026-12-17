const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/User');
const Transaction = require('../models/Transaction');
const adminController = require('../controllers/adminController');

let replicaSet;
let payee;

jest.setTimeout(120000);

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const databaseName = 'trustedhand_admin_transfers_test';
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

  payee = await User.create({
    email: 'artisan.transfer@example.com',
    password: 'TestPassword123!',
    role: 'artisan',
    fullName: 'Transfer Test Artisan',
    phone: '08030000031',
    location: { state: 'Lagos', city: 'Ikeja' }
  });
});

function createRequest(query = {}) {
  return { query };
}

function createResponse() {
  return {
    json: jest.fn()
  };
}

async function createWithdrawal(overrides = {}) {
  return Transaction.create({
    payeeId: payee._id,
    amount: 25000,
    netAmount: 22500,
    type: 'withdrawal',
    status: 'success',
    paystackTransferReference: `TRF-${Math.random()}`,
    paystackTransferId: 'TRANSFER-12345',
    metadata: {
      bankName: 'Test Bank',
      accountNumber: '0123456789',
      accountName: 'Transfer Test Artisan',
      secretToken: 'PRIVATE-SECRET-TOKEN'
    },
    ...overrides
  });
}

describe('Admin transfers API controller', () => {
  test('returns transfers with safe bank details only', async () => {
    await createWithdrawal();

    const req = createRequest();
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAllTransfers(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const response = res.json.mock.calls[0][0];

    expect(response.success).toBe(true);
    expect(response.data.transfers).toHaveLength(1);

    const transfer = response.data.transfers[0];

    expect(transfer.payeeId.fullName).toBe('Transfer Test Artisan');
    expect(transfer.bankName).toBe('Test Bank');
    expect(transfer.accountNumberLast4).toBe('6789');

    expect(transfer.metadata).toBeUndefined();
    expect(transfer.accountNumber).toBeUndefined();
    expect(JSON.stringify(transfer)).not.toContain('0123456789');
    expect(JSON.stringify(transfer)).not.toContain('PRIVATE-SECRET-TOKEN');

    expect(response.data.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 1,
      pages: 1
    });
  });
  test('returns only withdrawal transactions', async () => {
    await createWithdrawal();

    await Transaction.create({
      payeeId: payee._id,
      amount: 25000,
      type: 'deposit',
      status: 'success'
    });

    const req = createRequest();
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAllTransfers(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const transfers = res.json.mock.calls[0][0].data.transfers;

    expect(transfers).toHaveLength(1);
    expect(transfers[0].paystackTransferReference).toBeDefined();
    expect(transfers[0].paystackTransferReference).toMatch(/^TRF-/);
  });
  test('filters transfers by status and applies pagination', async () => {
    await createWithdrawal({
      status: 'success',
      paystackTransferReference: 'TRF-SUCCESS-1'
    });

    await createWithdrawal({
      status: 'failed',
      paystackTransferReference: 'TRF-FAILED-1'
    });

    await createWithdrawal({
      status: 'success',
      paystackTransferReference: 'TRF-SUCCESS-2'
    });

    const req = createRequest({
      status: 'success',
      page: '1',
      limit: '1'
    });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAllTransfers(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const response = res.json.mock.calls[0][0];

    expect(response.data.transfers).toHaveLength(1);
    expect(response.data.transfers[0].status).toBe('success');
    expect(response.data.pagination).toEqual({
      page: 1,
      limit: 1,
      total: 2,
      pages: 2
    });
  });
  test('includes transfers throughout the selected end date', async () => {
    await createWithdrawal({
      createdAt: new Date('2026-12-10T15:30:00.000Z'),
      paystackTransferReference: 'TRF-END-DATE'
    });

    await createWithdrawal({
      createdAt: new Date('2026-12-11T00:30:00.000Z'),
      paystackTransferReference: 'TRF-NEXT-DAY'
    });

    const req = createRequest({
      startDate: '2026-12-10',
      endDate: '2026-12-10'
    });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAllTransfers(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const transfers = res.json.mock.calls[0][0].data.transfers;

    expect(transfers).toHaveLength(1);
    expect(transfers[0].paystackTransferReference).toBe('TRF-END-DATE');
  });
  test.each([
    [{ status: 'unknown' }, 'Invalid transfer status'],
    [{ page: '0' }, 'Page must be positive'],
    [{ limit: '101' }, 'Page must be positive'],
    [{ startDate: 'invalid-date' }, 'Invalid start date'],
    [{ endDate: 'invalid-date' }, 'Invalid end date'],
    [
      { startDate: '2026-12-11', endDate: '2026-12-10' },
      'Start date cannot be later than end date'
    ]
  ])('rejects invalid query %j', async (query, expectedMessage) => {
    const req = createRequest(query);
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAllTransfers(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(expectedMessage)
      })
    );
  });
});