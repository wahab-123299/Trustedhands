
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const adminController = require('../controllers/adminController');

let replicaSet;
let admin;
let customer;

jest.setTimeout(120000);

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const databaseName = 'trustedhand_admin_audit_logs_test';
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
      email: 'admin.audit@example.com',
      password: 'TestPassword123!',
      role: 'admin',
      fullName: 'Audit Administrator',
      phone: '08030000011',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'customer.audit@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Audit Customer',
      phone: '08030000012',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);
});

function createRequest(query = {}) {
  return { query };
}

function createResponse() {
  return {
    json: jest.fn()
  };
}

async function createAuditLogs() {
  await AuditLog.create([
    {
      adminId: admin._id,
      action: 'user_deactivated',
      targetType: 'user',
      targetId: customer._id,
      details: { isActive: false },
      status: 'success',
      ipAddress: '127.0.0.1'
    },
    {
      adminId: admin._id,
      action: 'artisan_verification_approved',
      targetType: 'artisan',
      details: { decision: 'approve' },
      status: 'success'
    },
    {
      adminId: admin._id,
      action: 'press_article_deleted',
      targetType: 'press_article',
      details: { title: 'Test article' },
      status: 'failure'
    }
  ]);
}

describe('Admin audit logs API controller', () => {
  test('returns audit logs with pagination and administrator details', async () => {
    await createAuditLogs();

    const req = createRequest();
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const response = res.json.mock.calls[0][0];

    expect(response.success).toBe(true);
    expect(response.data.auditLogs).toHaveLength(3);
    expect(response.data.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 3,
      pages: 1
    });
    expect(response.data.auditLogs[0].adminId.fullName)
      .toBe('Audit Administrator');
  });

  test('filters logs by action', async () => {
    await createAuditLogs();

    const req = createRequest({ action: 'user_deactivated' });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    const response = res.json.mock.calls[0][0];

    expect(response.data.auditLogs).toHaveLength(1);
    expect(response.data.auditLogs[0].action).toBe('user_deactivated');
  });

  test('filters logs by target type and status', async () => {
    await createAuditLogs();

    const req = createRequest({
      targetType: 'press_article',
      status: 'failure'
    });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    const response = res.json.mock.calls[0][0];

    expect(response.data.auditLogs).toHaveLength(1);
    expect(response.data.auditLogs[0].action).toBe('press_article_deleted');
  });

  test('rejects invalid pagination limits', async () => {
    const req = createRequest({ limit: '101' });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('limit must be between 1 and 100')
      })
    );
  });

  test('rejects invalid target types', async () => {
    const req = createRequest({ targetType: 'unknown' });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Invalid target type filter'
      })
    );
  });

  test('rejects an invalid administrator ID', async () => {
    const req = createRequest({ adminId: 'not-an-object-id' });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Invalid administrator ID'
      })
    );
  });
    test('filters audit logs by date range', async () => {
    await AuditLog.create([
      {
        adminId: admin._id,
        action: 'before_range',
        targetType: 'system',
        createdAt: new Date('2026-12-09T12:00:00.000Z')
      },
      {
        adminId: admin._id,
        action: 'inside_range',
        targetType: 'system',
        createdAt: new Date('2026-12-10T12:00:00.000Z')
      },
      {
        adminId: admin._id,
        action: 'after_range',
        targetType: 'system',
        createdAt: new Date('2026-12-11T12:00:00.000Z')
      }
    ]);

    const req = createRequest({
      startDate: '2026-12-10T00:00:00.000Z',
      endDate: '2026-12-10T23:59:59.999Z'
    });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const response = res.json.mock.calls[0][0];

    expect(response.data.auditLogs).toHaveLength(1);
    expect(response.data.auditLogs[0].action).toBe('inside_range');
  });

  test('includes the entire day when endDate is date-only', async () => {
    await AuditLog.create({
      adminId: admin._id,
      action: 'afternoon_log',
      targetType: 'system',
      createdAt: new Date('2026-12-10T15:30:00.000Z')
    });

    const req = createRequest({
      endDate: '2026-12-10'
    });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const response = res.json.mock.calls[0][0];

    expect(response.data.auditLogs).toHaveLength(1);
    expect(response.data.auditLogs[0].action).toBe('afternoon_log');
  });

  test('rejects an impossible calendar date', async () => {
    const req = createRequest({
      startDate: '2026-02-30'
    });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Invalid start date'
      })
    );
  });

  test('rejects a start date later than the end date', async () => {
    const req = createRequest({
      startDate: '2026-12-11',
      endDate: '2026-12-10'
    });
    const res = createResponse();
    const next = jest.fn();

    await adminController.getAuditLogs(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Start date cannot be later than end date'
      })
    );
  });
});
