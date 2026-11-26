const multer = require('multer');
const { AppError } = require('../utils/errorHandler');

// Configure multer for memory storage
const storage = multer.memoryStorage();

// Dedicated upload configuration for identity documents
const identityDocumentUpload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      'image/jpeg',
      'image/png'
    ];

    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new AppError(
          'VALIDATION_ERROR',
          'Only JPEG and PNG identity documents are allowed.'
        ),
        false
      );
    }
  },
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1
  });
});

// File filter
const fileFilter = (req, file, cb) => {
  // Accept images only
  if (file.mimetype.startsWith('image/')) {
    cb(null, true);
  } else {
    cb(new AppError('VALIDATION_ERROR', 'Only image files are allowed'), false);
  }
};

// Multer configuration
const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 2 * 1024 * 1024, // 2MB limit
    files: 6 // Maximum 6 files
  });
});

// Upload single file
exports.uploadSingle = (fieldName) => {
  return (req, res, next) => {
    upload.single(fieldName)(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(new AppError('VALIDATION_ERROR', 'File size too large. Maximum size is 2MB.'));
        }
        return next(new AppError('VALIDATION_ERROR', err.message));
      }
      if (err) {
        return next(err);
      }
      next();
    });
  };
};

// Upload multiple files
exports.uploadMultiple = (fieldName, maxCount) => {
  return (req, res, next) => {
    upload.array(fieldName, maxCount)(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(new AppError('VALIDATION_ERROR', 'File size too large. Maximum size is 2MB per file.'));
        }
        if (err.code === 'LIMIT_FILE_COUNT') {
          return next(new AppError('VALIDATION_ERROR', `Maximum ${maxCount} files allowed.`));
        }
        return next(new AppError('VALIDATION_ERROR', err.message));
      }
      if (err) {
        return next(err);
      }
      next();
    });
  };
};

// Upload mixed fields
exports.uploadFields = (fields) => {
  return (req, res, next) => {
    upload.fields(fields)(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(new AppError('VALIDATION_ERROR', 'File size too large. Maximum size is 2MB per file.'));
        }
        return next(new AppError('VALIDATION_ERROR', err.message));
      }
      if (err) {
        return next(err);
      }
      next();
    });
  };
};

// Upload one identity document
// Upload one identity document with file-signature validation
exports.uploadIdentityDocument = (fieldName = 'idDocument') => {
  return (req, res, next) => {
    identityDocumentUpload.single(fieldName)(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(
            new AppError(
              'VALIDATION_ERROR',
              'Identity document is too large. Maximum size is 5MB.'
            )
          );
        }

        return next(new AppError('VALIDATION_ERROR', err.message));
      }

      if (err) {
        return next(err);
      }

      // Validate the actual file contents, not just the browser MIME type
      if (req.file) {
        const buffer = req.file.buffer;

        const isJpeg =
          buffer &&
          buffer.length >= 3 &&
          buffer[0] === 0xFF &&
          buffer[1] === 0xD8 &&
          buffer[2] === 0xFF;

        const isPng =
          buffer &&
          buffer.length >= 8 &&
          buffer.subarray(0, 8).equals(
            Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
          );

        const validMimeMatch =
          (req.file.mimetype === 'image/jpeg' && isJpeg) ||
          (req.file.mimetype === 'image/png' && isPng);

        if (!validMimeMatch) {
          return next(
            new AppError(
              'VALIDATION_ERROR',
              'Invalid identity document. Upload a genuine JPEG or PNG image.'
            )
          );
        }
      }

      next();
    });
  };
};
