const AuditLog = require('../models/AuditLog');

const recordAuditLog = async ({
  adminId,
  action,
  targetType,
  targetId = null,
  details = {},
  status = 'success',
  ipAddress = null,
  session = null
}) => {
  if (!adminId) {
    throw new Error('Audit log requires an administrator ID');
  }

  if (!action || !targetType) {
    throw new Error('Audit log requires an action and target type');
  }

  const auditLog = new AuditLog({
    adminId,
    action,
    targetType,
    targetId,
    details,
    status,
    ipAddress
  });

  await auditLog.save(session ? { session } : {});

  return auditLog;
};

module.exports = {
  recordAuditLog
};