const mongoose = require('mongoose');
const crypto = require('crypto');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';
process.env.LOGIN_ATTEMPT_SECRET = 'a'.repeat(64);
process.env.JWT_SECRET = 'test-access-secret-for-login-attempt-tests';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-for-login-attempt-tests';

jest.mock('../services/notificationService', () => ({
  send: jest.fn().mockResolvedValue(undefined)
}));

const User = require('../models/User');
const LoginAttempt = require('../models/LoginAttempt');
const authController = require('../controllers/authController');

const TEST_DATABASE = 'trustedhand_login_attempt_test';

let replicaSet;

jest.setTimeout(120000);

function hash(value) {
  return crypto
    .createHmac('sha256', Buffer.from(process.env.LOGIN_ATTEMPT_SECRET, 'hex'))
    .update(value)
    .digest('hex');
}

function createLoginRequest(email, password, ip = '192.0.2.10') {
  const req = {
    body: { email, password },
    ip,
    socket: { remoteAddress: ip },
    headers: { 'user-agent': 'login-attempt-test' }
  };

  const res = {
    cookie: jest.fn(),
    json: jest.fn()
  };

  const next = jest.fn();

  return { req, res, next };
}

async function performLogin(email, password, ip) {
  const context = createLoginRequest(email, password, ip);
  await authController.login(context.req, context.res, context.next);
  return context;
}

async function createTestUser(email) {
  return User.create({
    email,
    password: 'TestPassword123!',
    role: 'customer',
    fullName: 'Login Protection Test',
    phone: '08020000001',
    location: {
      state: 'Lagos',
      city: 'Ikeja'
    }
  });
}

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const uri = replicaSet.getUri(TEST_DATABASE);
  const parsedUri = new URL(uri);
  const databaseName = parsedUri.pathname.replace(/^\/+/, '');

  if (
    !['127.0.0.1', 'localhost'].includes(parsedUri.hostname) ||
    databaseName !== TEST_DATABASE
  ) {
    throw new Error('Refusing to connect to a non-test MongoDB database');
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000
  });

  await Promise.all([
    User.init(),
    LoginAttempt.init()
  ]);
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});

  if (replicaSet) {
    await replicaSet.stop().catch(() => {});
  }
}, 120000);

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    LoginAttempt.deleteMany({})
  ]);

  jest.clearAllMocks();
});

describe('Login attempt protection', () => {
  test('locks the same email/IP pair after five failures and isolates other IPs', async () => {
    const email = 'unknown.login@example.com';
    const ip = '192.0.2.10';

    for (let i = 1; i <= 4; i += 1) {
      const result = await performLogin(email, 'WrongPassword123!', ip);
      const error = result.next.mock.calls[0]?.[0];

      expect(error).toBeDefined();
      expect(error.code).toBe('AUTH_INVALID_CREDENTIALS');
      expect(error.statusCode).toBe(401);
    }

    const fifth = await performLogin(email, 'WrongPassword123!', ip);
    const fifthError = fifth.next.mock.calls[0]?.[0];

    expect(fifthError.code).toBe('AUTH_RATE_LIMIT');
    expect(fifthError.statusCode).toBe(429);

    const emailHash = hash(email);
    const ipHash = hash(ip);

    const record = await LoginAttempt.findOne({
      emailHash,
      ipHash
    }).select('attempts lockedUntil expiresAt').lean();

    expect(record.attempts).toBe(5);
    expect(record.lockedUntil.getTime()).toBeGreaterThan(Date.now());
    expect(record.lockedUntil.getTime()).toBeLessThanOrEqual(
      Date.now() + 15 * 60 * 1000 + 5000
    );

    const sixth = await performLogin(email, 'WrongPassword123!', ip);
    expect(sixth.next.mock.calls[0][0].code).toBe('AUTH_RATE_LIMIT');

    const otherIp = await performLogin(
      email,
      'WrongPassword123!',
      '192.0.2.11'
    );

    expect(otherIp.next.mock.calls[0][0].code).toBe(
      'AUTH_INVALID_CREDENTIALS'
    );

    const otherRecord = await LoginAttempt.findOne({
      emailHash,
      ipHash: hash('192.0.2.11')
    }).lean();

    expect(otherRecord.attempts).toBe(1);
  });

  test('handles simultaneous failed attempts without losing counter updates', async () => {
    const email = 'parallel.login@example.com';
    const ip = '192.0.2.20';

    const results = await Promise.all(
      Array.from({ length: 7 }, () =>
        performLogin(email, 'WrongPassword123!', ip)
      )
    );

    const errors = results.map(result => result.next.mock.calls[0]?.[0]);

    expect(errors.every(Boolean)).toBe(true);
    expect(errors.some(error => error.code === 'AUTH_RATE_LIMIT')).toBe(true);

    const record = await LoginAttempt.findOne({
      emailHash: hash(email),
      ipHash: hash(ip)
    }).select('attempts lockedUntil').lean();

    expect(record).not.toBeNull();
    expect(record.attempts).toBe(5);
    expect(record.lockedUntil.getTime()).toBeGreaterThan(Date.now());
  });

  test('resets the counter to one after the cooldown expires', async () => {
    const email = 'expired.login@example.com';
    const ip = '192.0.2.30';

    for (let i = 0; i < 5; i += 1) {
      await performLogin(email, 'WrongPassword123!', ip);
    }

    await LoginAttempt.updateOne(
      {
        emailHash: hash(email),
        ipHash: hash(ip)
      },
      {
        $set: {
          lockedUntil: new Date(Date.now() - 1000),
          expiresAt: new Date(Date.now() + 20 * 60 * 1000)
        }
      }
    );

    const result = await performLogin(email, 'WrongPassword123!', ip);
    const error = result.next.mock.calls[0][0];

    expect(error.code).toBe('AUTH_INVALID_CREDENTIALS');
    expect(error.statusCode).toBe(401);

    const record = await LoginAttempt.findOne({
      emailHash: hash(email),
      ipHash: hash(ip)
    }).select('attempts lockedUntil').lean();

    expect(record.attempts).toBe(1);
    expect(record.lockedUntil).toBeNull();
  });

  test('clears the matching failed-login record after successful login', async () => {
    const email = 'successful.login@example.com';
    const ip = '192.0.2.40';

    const user = await createTestUser(email);

    await LoginAttempt.create({
      emailHash: hash(email),
      ipHash: hash(ip),
      attempts: 3,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000)
    });

    const result = await performLogin(
      `  ${email.toUpperCase()}  `,
      'TestPassword123!',
      ip
    );

    expect(result.next).not.toHaveBeenCalled();
    expect(result.res.cookie).toHaveBeenCalledTimes(2);

    expect(result.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        message: 'Login successful'
      })
    );

    const record = await LoginAttempt.findOne({
      emailHash: hash(email),
      ipHash: hash(ip)
    });

    expect(record).toBeNull();

    const updatedUser = await User.findById(user._id);
    expect(updatedUser.lastLogin).toBeDefined();
  });

  test('clears all failed-login records for an email after password reset', async () => {
    const email = 'password.reset@example.com';
    const token = 'b'.repeat(64);

    const user = await createTestUser(email);

    user.passwordResetToken = crypto
      .createHash('sha256')
      .update(token)
      .digest('hex');

    user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000);
    await user.save();

    const emailHash = hash(email);

    await LoginAttempt.create([
      {
        emailHash,
        ipHash: hash('192.0.2.50'),
        attempts: 3,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000)
      },
      {
        emailHash,
        ipHash: hash('192.0.2.51'),
        attempts: 4,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000)
      },
      {
        emailHash: hash('unrelated.account@example.com'),
        ipHash: hash('192.0.2.52'),
        attempts: 2,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000)
      }
    ]);

    const req = {
      params: { token },
      body: {
        password: 'NewPassword456!',
        confirmPassword: 'NewPassword456!'
      }
    };

    const res = { json: jest.fn() };
    const next = jest.fn();

    await authController.resetPassword(req, res, next);

    expect(next).not.toHaveBeenCalled();

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      message: 'Password reset successful. Please login.'
    });

    expect(await LoginAttempt.countDocuments({ emailHash })).toBe(0);

    expect(
      await LoginAttempt.countDocuments({
        emailHash: hash('unrelated.account@example.com')
      })
    ).toBe(1);

    const updatedUser = await User.findById(user._id).select('+password');
    expect(
      await updatedUser.comparePassword('NewPassword456!')
    ).toBe(true);
  });

  test('returns generic credentials error for an existing account with the wrong password', async () => {
    const email = 'wrong.password@example.com';
    const ip = '192.0.2.60';

    await createTestUser(email);

    const result = await performLogin(email, 'IncorrectPassword123!', ip);
    const error = result.next.mock.calls[0][0];

    expect(error.code).toBe('AUTH_INVALID_CREDENTIALS');
    expect(error.statusCode).toBe(401);
    expect(error.message).toBe('Email or password is incorrect.');

    const record = await LoginAttempt.findOne({
      emailHash: hash(email),
      ipHash: hash(ip)
    });

    expect(record.attempts).toBe(1);
  });

  test('returns the same generic credentials error for an OAuth-only account', async () => {
    const email = 'google.only@example.com';
    const ip = '192.0.2.61';

    await User.create({
      email,
      fullName: 'Google Login Test',
      role: 'customer',
      googleId: 'google-login-attempt-protection-test',
      authProvider: 'google'
    });

    const result = await performLogin(email, 'AnyPassword123!', ip);
    const error = result.next.mock.calls[0][0];

    expect(error.code).toBe('AUTH_INVALID_CREDENTIALS');
    expect(error.statusCode).toBe(401);
    expect(error.message).toBe('Email or password is incorrect.');

    const record = await LoginAttempt.findOne({
      emailHash: hash(email),
      ipHash: hash(ip)
    });

    expect(record.attempts).toBe(1);
  });
});