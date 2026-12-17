const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/User');
const PressArticle = require('../models/PressArticle');
const AuditLog = require('../models/AuditLog');
const pressController = require('../controllers/pressController');

let replicaSet;

jest.setTimeout(120000);

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const databaseName = 'trustedhand_press_article_audit_test';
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
    PressArticle.init(),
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
    PressArticle.deleteMany({}),
    AuditLog.collection.deleteMany({})
  ]);
});

async function createTestAdmin() {
  return User.create({
    email: 'admin.press@example.com',
    password: 'TestPassword123!',
    role: 'admin',
    fullName: 'Test Admin',
    phone: '08030000001',
    location: { state: 'Lagos', city: 'Ikeja' }
  });
}

function createRequest(admin, body = {}, slug = null) {
  return {
    body,
    params: slug ? { slug } : {},
    user: { _id: admin._id },
    ip: '127.0.0.1'
  };
}

function createResponse() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

const articleData = {
  title: 'TrustedHand Platform Update',
  slug: 'trustedhand-platform-update',
  excerpt: 'An update about the TrustedHand platform.',
  content: 'This is test article content.',
  coverImage: 'https://example.com/test-image.jpg',
  category: 'update',
  author: {
    name: 'TrustedHand Team',
    role: 'Admin'
  },
  published: true
};

describe('Press article audit logging', () => {
  test('records when an administrator creates an article', async () => {
    const admin = await createTestAdmin();
    const req = createRequest(admin, { ...articleData });
    const res = createResponse();
    const next = jest.fn();

    await pressController.createArticle(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const article = await PressArticle.findOne({
      slug: articleData.slug
    });

    expect(article).not.toBeNull();

    const auditLog = await AuditLog.findOne({
      adminId: admin._id,
      targetId: article._id,
      action: 'press_article_created'
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog.targetType).toBe('press_article');
    expect(auditLog.details.title).toBe(articleData.title);
    expect(auditLog.details.slug).toBe(articleData.slug);
  });

  test('records when an administrator updates an article', async () => {
    const admin = await createTestAdmin();
    const article = await PressArticle.create({ ...articleData });

    const req = createRequest(
      admin,
      { title: 'Updated TrustedHand Platform Update' },
      article.slug
    );
    const res = createResponse();
    const next = jest.fn();

    await pressController.updateArticle(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const updatedArticle = await PressArticle.findById(article._id);

    expect(updatedArticle.title).toBe(
      'Updated TrustedHand Platform Update'
    );

    const auditLog = await AuditLog.findOne({
      adminId: admin._id,
      targetId: article._id,
      action: 'press_article_updated'
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog.targetType).toBe('press_article');
    expect(auditLog.details.title).toBe(updatedArticle.title);
    expect(auditLog.details.slug).toBe(article.slug);
  });

  test('records when an administrator deletes an article', async () => {
    const admin = await createTestAdmin();
    const article = await PressArticle.create({ ...articleData });

    const req = createRequest(admin, {}, article.slug);
    const res = createResponse();
    const next = jest.fn();

    await pressController.deleteArticle(req, res, next);

    expect(next).not.toHaveBeenCalled();

    const deletedArticle = await PressArticle.findById(article._id);
    expect(deletedArticle).toBeNull();

    const auditLog = await AuditLog.findOne({
      adminId: admin._id,
      targetId: article._id,
      action: 'press_article_deleted'
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog.targetType).toBe('press_article');
    expect(auditLog.details.title).toBe(articleData.title);
    expect(auditLog.details.slug).toBe(articleData.slug);
  });

  test('does not create an audit record when an update targets a missing article', async () => {
    const admin = await createTestAdmin();

    const req = createRequest(
      admin,
      { title: 'Should Not Be Saved' },
      'missing-article'
    );
    const res = createResponse();
    const next = jest.fn();

    await pressController.updateArticle(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(await AuditLog.countDocuments({})).toBe(0);
  });

  test('does not create an audit record when a delete targets a missing article', async () => {
    const admin = await createTestAdmin();

    const req = createRequest(admin, {}, 'missing-article');
    const res = createResponse();
    const next = jest.fn();

    await pressController.deleteArticle(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(await AuditLog.countDocuments({})).toBe(0);
  });
});