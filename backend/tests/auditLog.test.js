const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const AuditLog = require('../models/AuditLog');
const { recordAuditLog } = require('../services/auditLogService');

let replicaSet;

jest.setTimeout(120000);

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const uri = replicaSet.getUri('trustedhand_audit_test');
  const parsedUri = new URL(uri);

  if (
    !['127.0.0.1', 'localhost'].includes(parsedUri.hostname) ||
    parsedUri.pathname.replace(/^\/+/, '') !== 'trustedhand_audit_test'
  ) {
    throw new Error('Refusing to connect to a non-test MongoDB database');
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000
  });

  await AuditLog.init();
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});

  if (replicaSet) {
    await replicaSet.stop().catch(() => {});
  }
});

beforeEach(async () => {
  await AuditLog.collection.deleteMany({});
});

describe('Audit log service', () => {
  const adminId = new mongoose.Types.ObjectId();

  test('records an administrator action', async () => {
    const auditLog = await recordAuditLog({
      adminId,
      action: 'refund_processed',
      targetType: 'refund',
      targetId: new mongoose.Types.ObjectId(),
      details: { amount: 5000 },
      status: 'success',
      ipAddress: '127.0.0.1'
    });

    const savedLog = await AuditLog.findById(auditLog._id);

    expect(savedLog).not.toBeNull();
    expect(savedLog.adminId.toString()).toBe(adminId.toString());
    expect(savedLog.action).toBe('refund_processed');
    expect(savedLog.targetType).toBe('refund');
    expect(savedLog.details.amount).toBe(5000);
    expect(savedLog.status).toBe('success');
  });

  test('rejects a missing administrator ID', async () => {
    await expect(
      recordAuditLog({
        action: 'user_suspended',
        targetType: 'user'
      })
    ).rejects.toThrow('Audit log requires an administrator ID');
  });

  test('rejects a missing action', async () => {
    await expect(
      recordAuditLog({
        adminId,
        targetType: 'user'
      })
    ).rejects.toThrow('Audit log requires an action and target type');
  });

  test('rejects an invalid target type', async () => {
    await expect(
      recordAuditLog({
        adminId,
        action: 'test_action',
        targetType: 'unknown'
      })
    ).rejects.toThrow();
  });

    test('prevents query-based updates to an audit record', async () => {
    const auditLog = await recordAuditLog({
      adminId,
      action: 'user_suspended',
      targetType: 'user'
    });

    await expect(
      AuditLog.updateOne(
        { _id: auditLog._id },
        { $set: { action: 'modified_action' } }
      )
    ).rejects.toThrow('Audit log records cannot be modified or deleted');

    const savedLog = await AuditLog.findById(auditLog._id);
    expect(savedLog.action).toBe('user_suspended');
  });

  test('prevents document saves from modifying an audit record', async () => {
    const auditLog = await recordAuditLog({
      adminId,
      action: 'user_suspended',
      targetType: 'user'
    });

    auditLog.action = 'modified_action';

    await expect(auditLog.save()).rejects.toThrow(
      'Audit log records cannot be modified'
    );
  });

  test('prevents query-based deletion of an audit record', async () => {
    const auditLog = await recordAuditLog({
      adminId,
      action: 'user_suspended',
      targetType: 'user'
    });

    await expect(
      AuditLog.deleteOne({ _id: auditLog._id })
    ).rejects.toThrow('Audit log records cannot be modified or deleted');

    expect(await AuditLog.findById(auditLog._id)).not.toBeNull();
  });

  test('prevents document-level deletion of an audit record', async () => {
    const auditLog = await recordAuditLog({
      adminId,
      action: 'user_suspended',
      targetType: 'user'
    });

    await expect(
      auditLog.deleteOne()
    ).rejects.toThrow('Audit log records cannot be deleted');

    expect(await AuditLog.findById(auditLog._id)).not.toBeNull();
  });
    test('prevents replaceOne from modifying an audit record', async () => {
    const auditLog = await recordAuditLog({
      adminId,
      action: 'user_suspended',
      targetType: 'user'
    });

    await expect(
      AuditLog.replaceOne(
        { _id: auditLog._id },
        {
          adminId,
          action: 'modified_action',
          targetType: 'user'
        }
      )
    ).rejects.toThrow(
      'Audit log records cannot be modified or deleted'
    );
  });

  test('prevents findOneAndReplace from modifying an audit record', async () => {
    const auditLog = await recordAuditLog({
      adminId,
      action: 'user_suspended',
      targetType: 'user'
    });

    await expect(
      AuditLog.findOneAndReplace(
        { _id: auditLog._id },
        {
          adminId,
          action: 'modified_action',
          targetType: 'user'
        }
      )
    ).rejects.toThrow(
      'Audit log records cannot be modified or deleted'
    );
  });
  test('rolls back an audit record when its transaction aborts', async () => {
    const session = await mongoose.startSession();

    try {
      await expect(
        session.withTransaction(async () => {
          await recordAuditLog({
            adminId,
            action: 'user_suspended',
            targetType: 'user',
            session
          });

          throw new Error('Simulated transaction failure');
        })
      ).rejects.toThrow('Simulated transaction failure');

      expect(await AuditLog.countDocuments({})).toBe(0);
    } finally {
      await session.endSession();
    }
  });
});
