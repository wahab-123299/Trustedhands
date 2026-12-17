const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { body, validationResult } = require('express-validator');
const { User, ArtisanProfile, Wallet } = require('../models');
const { sendEmail, sendWelcomeEmail } = require('../utils/emailService');
const NotificationService = require('../services/notificationService');
const { AppError } = require('../utils/errorHandler');

const isDev = process.env.NODE_ENV !== 'production';

const log = (...args) => {
  if (isDev) console.log(...args);
};

// ==========================================
// FIXED: Unified JWT env var names
// ==========================================
const generateTokens = (userId) => {
  log('[JWT] Using secret:', process.env.JWT_SECRET?.substring(0, 10) + '...');
  log('[JWT] Refresh secret:', process.env.JWT_REFRESH_SECRET?.substring(0, 10) + '...');

  const accessToken = jwt.sign(
    { userId: userId.toString() },
    process.env.JWT_SECRET,
    { 
      expiresIn: process.env.JWT_EXPIRES_IN || process.env.JWT_EXPIRE || '15m',
      issuer: 'trustedhand-api',
      audience: 'trustedhand-client'
    }
  );

  const refreshToken = jwt.sign(
    { userId: userId.toString() },
    process.env.JWT_REFRESH_SECRET,
    { 
      expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || process.env.JWT_REFRESH_EXPIRE || '7d',
      issuer: 'trustedhand-api',
      audience: 'trustedhand-client'
    }
  );

  return { accessToken, refreshToken };
};

// ==========================================
// VALIDATION RULES
// ==========================================

const registerValidation = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email'),
  body('password')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters')
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .withMessage('Password must contain at least one uppercase letter, one lowercase letter, and one number'),
  body('phone')
    .matches(/^(0[7-9][0-1]\d{8}|\+234[7-9][0-1]\d{8})$/)
    .withMessage('Please provide a valid Nigerian phone number (e.g., 08012345678)'),
  body('role')
    .isIn(['customer', 'artisan'])
    .withMessage('Role must be customer or artisan'),
  body('fullName')
    .trim()
    .notEmpty()
    .withMessage('Full name is required')
    .isLength({ max: 100 })
    .withMessage('Full name cannot exceed 100 characters'),
  body('location.state')
    .trim()
    .notEmpty()
    .withMessage('State is required'),
  body('location.city')
    .trim()
    .notEmpty()
    .withMessage('City is required'),
  body('location.coordinates.lat')
    .optional()
    .isFloat({ min: -90, max: 90 })
    .withMessage('Invalid latitude'),
  body('location.coordinates.lng')
    .optional()
    .isFloat({ min: -180, max: 180 })
    .withMessage('Invalid longitude')
];

// ==========================================
// HELPER: Get cookie settings
// ==========================================

const getCookieOptions = (maxAge) => {
  const isProduction = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';

  log('[Cookies] Environment:', isProduction ? 'production' : 'development');
  log('[Cookies] Setting secure:', isProduction);
  log('[Cookies] Setting sameSite:', isProduction ? 'none' : 'lax');

  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    maxAge,
    path: '/',
  };
};

// ==========================================
// REGISTRATION
// ==========================================

exports.register = [
  ...registerValidation,
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Please check your input and try again.',
            details: errors.array().map(e => ({
              field: e.path,
              message: e.msg
            }))
          }
        });
      }

      const {
        email,
        password,
        role,
        fullName,
        phone,
        location,
        profileImage,
        skills,
        experienceYears,
        rate,
        idVerification,
        bio,
        portfolioImages,
        workRadius,
        bankDetails
      } = req.body;

      const normalizedPhone = phone.replace(/^\+234/, '0').replace(/\s/g, '');

      const existingUser = await User.findOne({
        $or: [
          { email: email.toLowerCase() },
          { phone: { $in: [phone, normalizedPhone, '+234' + normalizedPhone.slice(1)] } }
        ]
      });

      if (existingUser) {
        if (existingUser.email === email.toLowerCase()) {
          throw new AppError('USER_EXISTS', 'An account with this email already exists. Please login instead.');
        }
        throw new AppError('USER_PHONE_EXISTS', 'This phone number is already registered.');
      }

      let locationData = {
        state: location.state,
        city: location.city,
        address: location.address || ''
      };

      if (location.coordinates?.lat && location.coordinates?.lng) {
        locationData.coordinates = {
          type: 'Point',
          coordinates: [
            parseFloat(location.coordinates.lng),
            parseFloat(location.coordinates.lat)
          ]
        };
      }

      const user = await User.create({
        email: email.toLowerCase(),
        password,
        role,
        fullName: fullName.trim(),
        phone: normalizedPhone,
        location: locationData,
        profileImage: profileImage || '/default-avatar.png'
      });

      if (role === 'artisan') {
        if (!skills || !Array.isArray(skills) || skills.length === 0) {
          throw new AppError('VALIDATION_ERROR', 'At least one skill is required for artisans.');
        }

        if (!rate || !rate.amount || !rate.period) {
          throw new AppError('VALIDATION_ERROR', 'Rate amount and period are required for artisans.');
        }

        const minRates = {
          '0-1': 500,
          '1-3': 1000,
          '3-5': 2000,
          '5-10': 3000,
          '10+': 5000
        };

        const minRate = minRates[experienceYears] || 500;
        if (rate.amount < minRate) {
          throw new AppError('VALIDATION_ERROR', `Minimum rate for ${experienceYears} experience is ₦${minRate}.`);
        }

        const artisanProfile = await ArtisanProfile.create({
          userId: user._id,
          profession: skills?.[0] || 'General Service',
          skills,
          experienceYears: experienceYears || '0-1',
          rate: {
            amount: parseFloat(rate.amount),
            period: rate.period
          },
          idVerification: idVerification || {},
          bio: bio || '',
          portfolioImages: portfolioImages || [],
          workRadius: workRadius || 'any',
          bankDetails: bankDetails || {}
        });

        const wallet = await Wallet.create({
          artisanId: user._id,
          bankDetails: bankDetails || {}
        });

        artisanProfile.walletId = wallet._id;
        await artisanProfile.save();
      }

      const verificationToken = crypto.randomBytes(32).toString('hex');
      const hashedVerificationToken = crypto
        .createHash('sha256')
        .update(verificationToken)
        .digest('hex');

      user.emailVerificationToken = hashedVerificationToken;
      user.emailVerificationExpires = Date.now() + 24 * 60 * 60 * 1000;
      await user.save();

      try {
        const verificationUrl = `${process.env.FRONTEND_URL}/verify-email/${verificationToken}`;
        await sendEmail({
          to: user.email,
          subject: 'Verify Your Email - TrustedHand',
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
              <h1 style="color: #10B981;">Welcome to TrustedHand!</h1>
              <p>Hi ${user.fullName},</p>
              <p>Thank you for registering. Please click the link below to verify your email:</p>
              <div style="text-align: center; margin: 30px 0;">
                <a href="${verificationUrl}" 
                   style="padding: 12px 24px; background: #10B981; color: white; text-decoration: none; border-radius: 5px; display: inline-block;">
                  Verify Email
                </a>
              </div>
              <p style="word-break: break-all; color: #666;">${verificationUrl}</p>
              <p style="color: #999; font-size: 12px;">This link expires in 24 hours.</p>
            </div>
          `
        });
        await sendWelcomeEmail(user.email, user.fullName);

        await NotificationService.send({
          user: user,
          type: 'welcome',
          title: 'Welcome to TrustedHand!',
          data: {name: user.fullName, role: user.role},
          message: `Hi ${user.fullName}, welcome to Nigeria's Trusted Marketplace for Skilled Artisans! We're excited to have you on board. Explore our platform to find skilled artisans or get hired for your expertise. Let's build something great together!`,
          channels: ['in_app', 'email'],
        });
      } catch (emailError) {
        console.error('Failed to send verification email:', emailError);
      }

      const { accessToken, refreshToken } = generateTokens(user._id);
      await user.addRefreshToken(refreshToken, req.headers['user-agent']?.substring(0, 100) || 'unknown');

      let unreadNotifications = 0;
      try {
        unreadNotifications = await NotificationService.getUnreadCount(user._id);
      } catch {
        unreadNotifications = 0;
      }

      res.cookie('accessToken', accessToken, getCookieOptions(15 * 60 * 1000));
      res.cookie('refreshToken', refreshToken, getCookieOptions(7 * 24 * 60 * 60 * 1000));

      log('[Register] Success - Token sent, length:', accessToken.length);
      log('===================');

      res.status(201).json({
        success: true,
        message: 'Registration successful. Please check your email to verify.',
        data: {
          user: user.toJSON(),
          accessToken,
          refreshToken,
          unreadMessageCount: 0,
          unreadNotifications: unreadNotifications,
          dashboardRoute: user.role === 'admin' ? '/admin/dashboard' : user.role === 'artisan' ? '/artisan/dashboard' : '/customer/dashboard'
        }
      });
    } catch (error) {
      next(error);
    }
  }
];

// ==========================================
// LOGIN — FIXED: Better diagnostics + OAuth detection
// ==========================================

exports.login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    // FORCE production logging for login diagnostics
    console.log('=== LOGIN DEBUG ===');
    console.log('Email received:', email);
    console.log('Password length:', password?.length);
    console.log('Database connected:', mongoose.connection.readyState === 1);
    console.log('Database name:', mongoose.connection.name);

    if (!email || !password) {
      console.log('LOGIN REJECTED: Missing email or password');
      throw new AppError('VALIDATION_ERROR', 'Please provide email and password.');
    }

    // FIXED: Also check if user exists WITHOUT password to detect OAuth users
    const userWithPassword = await User.findByEmailWithPassword(email.toLowerCase());
    const userNoPassword = await User.findOne({ email: email.toLowerCase() });

    console.log('User found (with password query):', !!userWithPassword);
    console.log('User found (any):', !!userNoPassword);

    if (!userWithPassword && !userNoPassword) {
      console.log('LOGIN REJECTED: User not found for email:', email.toLowerCase());
      console.log('Total users in DB:', await User.countDocuments());
      
      // DEBUG: List first 10 emails in DB to verify DB connection
      const allUsers = await User.find({}, 'email authProvider').limit(10).lean();
      console.log('All emails in current DB:', allUsers.map(u => `${u.email} (${u.authProvider})`));
      
      throw new AppError('AUTH_INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }

    // FIXED: If user exists but has no password, they signed up via OAuth
    if (!userWithPassword && userNoPassword) {
      console.log('LOGIN REJECTED: OAuth user trying password login. Provider:', userNoPassword.authProvider);
      throw new AppError(
        'AUTH_OAUTH_USER', 
        `This account was created with ${userNoPassword.authProvider}. Please use ${userNoPassword.authProvider} to log in, or use "Forgot Password" to set a password.`
      );
    }

    const user = userWithPassword;

    console.log('User ID:', user._id.toString());
    console.log('User email:', user.email);
    console.log('User role:', user.role);
    console.log('User authProvider:', user.authProvider);
    console.log('Has googleId:', !!user.googleId);
    console.log('Has facebookId:', !!user.facebookId);
    console.log('Stored password exists:', !!user.password);
    console.log('Stored password type:', typeof user.password);
    console.log('Stored password length:', user.password?.length);
    console.log('Password is bcrypt hash:', user.password?.startsWith('$2'));

    if (!user.isActive) {
      console.log('LOGIN REJECTED: Account deactivated');
      throw new AppError('AUTH_UNAUTHORIZED', 'Your account has been deactivated.');
    }

    const isPasswordValid = await user.comparePassword(password);
    console.log('Password validation result:', isPasswordValid);

    if (!isPasswordValid) {
      console.log('LOGIN REJECTED: Password mismatch');
      throw new AppError('AUTH_INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }

    await user.updateLastLogin();

    const { accessToken, refreshToken } = generateTokens(user._id);
    await user.addRefreshToken(refreshToken, req.headers['user-agent']?.substring(0, 100));

    let unreadCount = 0;
    try {
      const { Conversation } = require('../models');
      if (Conversation?.getTotalUnreadCount) {
        unreadCount = await Conversation.getTotalUnreadCount(user._id);
      }
    } catch {
      unreadCount = 0;
    }

    res.cookie('accessToken', accessToken, getCookieOptions(15 * 60 * 1000));
    res.cookie('refreshToken', refreshToken, getCookieOptions(7 * 24 * 60 * 60 * 1000));

    console.log('LOGIN SUCCESS for user:', user.email);

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        user: user.toJSON(),
        accessToken,
        refreshToken,
        unreadMessageCount: unreadCount,
        dashboardRoute: user.role === 'admin' ? '/admin/dashboard' : user.role === 'artisan' ? '/artisan/dashboard' : '/customer/dashboard'
      }
    });
  } catch (error) {
    console.log('LOGIN ERROR:', error.message);
    next(error);
  }
};

// ==========================================
// GET ME
// ==========================================

exports.getMe = async (req, res, next) => {
  try {
    log('=== [AUTH /ME] START ===');
    log('req.user:', req.user);

    const userId = req.user?._id || req.user?.userId || req.user?.id;
    if (!userId) {
      throw new AppError('AUTH_UNAUTHORIZED', 'Invalid token payload');
    }
    
    log('[AUTH /ME] Looking up user:', userId);

    const user = await User.findById(userId).select('-password');

    if (!user) {
      log('[AUTH /ME] User not found:', userId);
      throw new AppError('USER_NOT_FOUND', 'User not found');
    }

    let hasProfile = null;
    let artisanProfile = null;

    if (user.role === 'artisan') {
      const { ArtisanProfile } = require('../models');
      artisanProfile = await ArtisanProfile.findOne({ userId: user._id }).lean();
      hasProfile = !!artisanProfile;
    }

    log('[AUTH /ME] User found:', user.email);
    res.json({
      success: true,
      data: {
        user: user.toJSON(),
        hasProfile,
        artisanProfile
      }
    });
  } catch (error) {
    console.error('[AUTH /ME] ERROR:', error);
    next(error);
  }
};

// ==========================================
// LOGOUT
// ==========================================

exports.logout = async (req, res, next) => {
  try {
    const { refreshToken } = req.cookies;
    const accessToken = req.token || req.cookies.accessToken;

    if (req.user?._id) {
      await User.findByIdAndUpdate(req.user._id, {
        $pull: { refreshTokens: { token: refreshToken } }
      });

      if (accessToken) {
        await User.findByIdAndUpdate(req.user._id, {
          $push: { 
            blacklistedTokens: { 
              token: accessToken, 
              blacklistedAt: new Date() 
            } 
          }
        });
      }
    }

    const clearOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' || process.env.RENDER === 'true',
      sameSite: (process.env.NODE_ENV === 'production' || process.env.RENDER === 'true') ? 'none' : 'lax',
      path: '/'
    };

    res.clearCookie('accessToken', clearOptions);
    res.clearCookie('refreshToken', clearOptions);

    res.json({
      success: true,
      message: 'Logout successful'
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// REFRESH TOKEN
// ==========================================

exports.refresh = async (req, res, next) => {
  try {
    const refreshToken = req.cookies.refreshToken || req.body.refreshToken;

    log('[Refresh] Token from cookie:', !!req.cookies.refreshToken);
    log('[Refresh] Token from body:', !!req.body.refreshToken);

    if (!refreshToken) {
      throw new AppError('AUTH_TOKEN_EXPIRED', 'Refresh token not found.');
    }

    let decoded;
    try {
      decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
    } catch (jwtError) {
      if (jwtError.name === 'TokenExpiredError') {
        throw new AppError('AUTH_TOKEN_EXPIRED', 'Refresh token expired.');
      }
      throw new AppError('AUTH_UNAUTHORIZED', 'Invalid refresh token.');
    }

    const user = await User.findById(decoded.userId).select('+refreshTokens');

    if (!user) {
      throw new AppError('USER_NOT_FOUND', 'User not found.');
    }

    const tokenExists = user.refreshTokens?.some(rt => rt.token === refreshToken);

    if (!tokenExists) {
      user.refreshTokens = [];
      await user.save();
      throw new AppError('AUTH_UNAUTHORIZED', 'Security violation detected.');
    }

    const tokens = generateTokens(user._id);

    await User.findByIdAndUpdate(user._id, {
      $pull: { refreshTokens: { token: refreshToken } },
      $push: { 
        refreshTokens: { 
          token: tokens.refreshToken, 
          createdAt: new Date(),
          deviceInfo: req.headers['user-agent']?.substring(0, 100) || 'unknown'
        } 
      }
    });

    res.cookie('accessToken', tokens.accessToken, getCookieOptions(15 * 60 * 1000));
    res.cookie('refreshToken', tokens.refreshToken, getCookieOptions(7 * 24 * 60 * 60 * 1000));

    res.json({
      success: true,
      data: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// EMAIL VERIFICATION
// ==========================================

exports.verifyEmail = async (req, res, next) => {
  try {
    const { token } = req.body;

    if (!token || token.length !== 64) {
      throw new AppError('VALIDATION_ERROR', 'Invalid token format.');
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    const user = await User.findOne({
      emailVerificationToken: hashedToken,
      emailVerificationExpires: { $gt: Date.now() }
    });

    if (!user) {
      throw new AppError('VALIDATION_ERROR', 'Invalid or expired token.');
    }

    user.isEmailVerified = true;
    user.emailVerificationToken = undefined;
    user.emailVerificationExpires = undefined;
    await user.save();

    try {
      await NotificationService.send({
        user: user,
        type: 'email_verified',
        title: 'Email Verified!',
        message: `Hi ${user.fullName}, your email has been verified successfully. You now have full access to TrustedHand.`,
        data: { name: user.fullName },
        channels: ['in_app', 'email'],
      });
    } catch (e) {
      console.error('[verifyEmail] Notification failed:', e.message);
    }

    res.json({
      success: true,
      message: 'Email verified successfully.'
    });
  } catch (error) {
    next(error);
  }
};

exports.resendVerification = async (req, res, next) => {
  try {
    const { email } = req.body;

    if (!email) {
      throw new AppError('VALIDATION_ERROR', 'Email is required.');
    }

    const user = await User.findOne({ email: email.toLowerCase() });

    if (!user || user.isEmailVerified) {
      return res.json({
        success: true,
        message: 'If valid, a verification email has been sent.'
      });
    }

    const timeSinceLast = Date.now() - (user.emailVerificationExpires - 24 * 60 * 60 * 1000);
    if (timeSinceLast < 5 * 60 * 1000) {
      throw new AppError('RATE_LIMIT', 'Please wait 5 minutes.');
    }

    const verificationToken = crypto.randomBytes(32).toString('hex');
    user.emailVerificationToken = crypto.createHash('sha256').update(verificationToken).digest('hex');
    user.emailVerificationExpires = Date.now() + 24 * 60 * 60 * 1000;
    await user.save();

    try {
      const verificationUrl = `${process.env.FRONTEND_URL}/verify-email/${verificationToken}`;
      await sendEmail({
        to: user.email,
        subject: 'Verify Your Email - TrustedHand',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px;">
            <h1 style="color: #10B981;">Email Verification</h1>
            <p>Hi ${user.fullName},</p>
            <p>Click to verify:</p>
            <a href="${verificationUrl}" style="padding: 12px 24px; background: #10B981; color: white; text-decoration: none; border-radius: 5px; display: inline-block;">
              Verify Email
            </a>
            <p style="color: #999; font-size: 12px;">Expires in 24 hours.</p>
          </div>
        `
      });
    } catch (emailError) {
      console.error('Failed to send email:', emailError);
      throw new AppError('SERVER_ERROR', 'Failed to send email.');
    }

    res.json({
      success: true,
      message: 'Verification email sent.'
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// PASSWORD RESET
// ==========================================

exports.forgotPassword = async (req, res, next) => {
  try {
    const { email } = req.body;

    if (!email) {
      throw new AppError('VALIDATION_ERROR', 'Email is required.');
    }

    const user = await User.findOne({ email: email.toLowerCase() });

    if (!user) {
      return res.json({
        success: true,
        message: 'If an account exists, a reset email has been sent.'
      });
    }

    if (user.passwordResetExpires && (Date.now() - (user.passwordResetExpires - 60 * 60 * 1000)) < 10 * 60 * 1000) {
      throw new AppError('RATE_LIMIT', 'Please wait 10 minutes.');
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    user.passwordResetToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.passwordResetExpires = Date.now() + 60 * 60 * 1000;
    await user.save();

    try {
      const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;
      await sendEmail({
        to: user.email,
        subject: 'Password Reset - TrustedHand',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px;">
            <h1 style="color: #10B981;">Password Reset</h1>
            <p>Hi ${user.fullName},</p>
            <p>Click to reset:</p>
            <a href="${resetUrl}" style="padding: 12px 24px; background: #10B981; color: white; text-decoration: none; border-radius: 5px; display: inline-block;">
              Reset Password
            </a>
            <p style="color: #999; font-size: 12px;">Expires in 1 hour.</p>
          </div>
        `
      });
    } catch (emailError) {
      console.error('Failed to send reset email:', emailError);
      throw new AppError('SERVER_ERROR', 'Failed to send reset email.');
    }

    res.json({
      success: true,
      message: 'Password reset email sent.'
    });
  } catch (error) {
    next(error);
  }
};

exports.resetPassword = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { password, confirmPassword } = req.body;

    if (!token || token.length !== 64) {
      throw new AppError('VALIDATION_ERROR', 'Invalid token format.');
    }

    if (!password || password.length < 8) {
      throw new AppError('VALIDATION_ERROR', 'Password must be 8+ characters.');
    }

    if (password !== confirmPassword) {
      throw new AppError('VALIDATION_ERROR', 'Passwords do not match.');
    }

    if (!/(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/.test(password)) {
      throw new AppError('VALIDATION_ERROR', 'Password must contain uppercase, lowercase, and number.');
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    const user = await User.findOne({
      passwordResetToken: hashedToken,
      passwordResetExpires: { $gt: Date.now() }
    }).select('+password');

    if (!user) {
      throw new AppError('VALIDATION_ERROR', 'Invalid or expired token.');
    }

    user.password = password;
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    user.refreshTokens = [];
    await user.save();

    try {
      await NotificationService.send({
        user: user,
        type: 'password_changed',
        title: 'Password Changed',
        message: `Hi ${user.fullName}, your password was changed successfully. If you didn't do this, contact support immediately.`,
        data: { name: user.fullName, changedAt: new Date() },
        channels: ['in_app', 'email'],
      });
    } catch (e) {
      console.error('[resetPassword] Notification failed:', e.message);
    }

    res.json({
      success: true,
      message: 'Password reset successful. Please login.'
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// DEPRECATED
// ==========================================
exports.oauthCallback = async (req, res) => {
  console.warn('[DEPRECATED] authController.oauthCallback is deprecated.');
  res.redirect(`${process.env.FRONTEND_URL}/login?error=deprecated_oauth`);
};

exports.oauthSuccess = (req, res) => {
  console.warn('[DEPRECATED] authController.oauthSuccess is deprecated.');
  res.status(410).json({ success: false, error: { code: 'DEPRECATED', message: 'Use oauthController instead' } });
};

exports.oauthFailure = (req, res) => {
  console.warn('[DEPRECATED] authController.oauthFailure is deprecated.');
  res.status(410).json({ success: false, error: { code: 'DEPRECATED', message: 'Use oauthController instead' } });
};

exports.generateTokens = generateTokens;