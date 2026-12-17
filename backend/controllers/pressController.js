const mongoose = require('mongoose');
const PressArticle = require('../models/PressArticle');
const { recordAuditLog } = require('../services/auditLogService');
const { sanitizePressContent } = require('../services/pressContentSanitizer');

const PRESS_ARTICLE_FIELDS = [
  'title',
  'slug',
  'excerpt',
  'content',
  'coverImage',
  'category',
  'author',
  'readTime',
  'featured',
  'published',
  'publishedAt',
  'tags',
  'metaTitle',
  'metaDescription'
];

const getArticleData = (body, requireContent = false) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const error = new Error('Invalid article data');
    error.statusCode = 400;
    error.code = 'VALIDATION_ERROR';
    throw error;
  }

  const articleData = {};

  for (const field of PRESS_ARTICLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      articleData[field] = body[field];
    }
  }

  const hasContent = Object.prototype.hasOwnProperty.call(articleData, 'content');

  if (requireContent || hasContent) {
    if (
      typeof articleData.content !== 'string' ||
      !articleData.content.trim()
    ) {
      const error = new Error('Article content must be a non-empty string');
      error.statusCode = 400;
      error.code = 'VALIDATION_ERROR';
      throw error;
    }

    articleData.content = sanitizePressContent(articleData.content);
  }

  if (!requireContent && Object.keys(articleData).length === 0) {
    const error = new Error('At least one article field must be provided');
    error.statusCode = 400;
    error.code = 'VALIDATION_ERROR';
    throw error;
  }

  return articleData;
};

exports.getAllArticles = async (req, res, next) => {
  try {
    const { category, page = 1, limit = 10 } = req.query;
    const query = { published: true };
    if (category && category !== 'all') query.category = category;

    const [articles, total] = await Promise.all([
      PressArticle.find(query)
        .sort({ publishedAt: -1 })
        .skip((page - 1) * limit)
        .limit(parseInt(limit))
        .select('-__v'),
      PressArticle.countDocuments(query)
    ]);

    res.status(200).json({
      success: true,
      data: { articles, pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / limit) } }
    });
  } catch (error) {
    next(error);
  }
};

exports.getFeaturedArticles = async (req, res, next) => {
  try {
    const articles = await PressArticle.find({ published: true, featured: true })
      .sort({ publishedAt: -1 })
      .limit(3)
      .select('-__v');

    res.status(200).json({
      success: true,
      data: { articles }
    });
  } catch (error) {
    next(error);
  }
};

exports.getArticleBySlug = async (req, res, next) => {
  try {
    const article = await PressArticle.findOne({ slug: req.params.slug, published: true }).select('-__v');
    if (!article) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Article not found' } });
    }
    res.status(200).json({ success: true, data: { article } });
  } catch (error) {
    next(error);
  }
};

exports.createArticle = async (req, res, next) => {
  let session;

  try {
    session = await mongoose.startSession();
    let article;

    await session.withTransaction(async () => {
      const articleData = getArticleData(req.body, true);
      const articles = await PressArticle.create([articleData], { session });
      article = articles[0];

      await recordAuditLog({
        adminId: req.user._id,
        action: 'press_article_created',
        targetType: 'press_article',
        targetId: article._id,
        details: {
          title: article.title,
          slug: article.slug
        },
        ipAddress: req.ip || null,
        session
      });
    });

    res.status(201).json({ success: true, data: { article } });
  } catch (error) {
    next(error);
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

exports.updateArticle = async (req, res, next) => {
  let session;

  try {
    session = await mongoose.startSession();
    let article;

    await session.withTransaction(async () => {
      article = await PressArticle.findOneAndUpdate(
        { slug: req.params.slug },
        { $set: getArticleData(req.body) },
        {
          new: true,
          runValidators: true,
          session
        }
      );

      if (!article) {
        const error = new Error('Article not found');
        error.statusCode = 404;
        throw error;
      }

      await recordAuditLog({
        adminId: req.user._id,
        action: 'press_article_updated',
        targetType: 'press_article',
        targetId: article._id,
        details: {
          title: article.title,
          slug: article.slug
        },
        ipAddress: req.ip || null,
        session
      });
    });

    res.status(200).json({ success: true, data: { article } });
  } catch (error) {
    if (error.statusCode === 404) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Article not found' }
      });
    }

    next(error);
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

exports.deleteArticle = async (req, res, next) => {
  let session;

  try {
    session = await mongoose.startSession();
    let article;

    await session.withTransaction(async () => {
      article = await PressArticle.findOneAndDelete({
        slug: req.params.slug
      }).session(session);

      if (!article) {
        const error = new Error('Article not found');
        error.statusCode = 404;
        throw error;
      }

      await recordAuditLog({
        adminId: req.user._id,
        action: 'press_article_deleted',
        targetType: 'press_article',
        targetId: article._id,
        details: {
          title: article.title,
          slug: article.slug
        },
        ipAddress: req.ip || null,
        session
      });
    });

    res.status(200).json({ success: true, data: null });
  } catch (error) {
    if (error.statusCode === 404) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Article not found' }
      });
    }

    next(error);
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};
