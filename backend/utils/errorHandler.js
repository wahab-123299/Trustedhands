// Custom App Error class
class AppError extends Error {
  constructor(code, message, field = null, details = null) {
    super(message);
    this.code = code;
    this.field = field;
    this.details = details;
    this.statusCode = getStatusCode(code);
    this.isOperational = true;

    Error.captureStackTrace(this, this.constructor);
  }
}


// Get HTTP status code based on error code
function getStatusCode(code) {
  const statusCodes = {
    'AUTH_INVALID_CREDENTIALS': 401,
    'AUTH_TOKEN_EXPIRED': 401,
    'AUTH_UNAUTHORIZED': 403,
    'USER_NOT_FOUND': 404,
    'USER_EXISTS': 409,
    'USER_PHONE_EXISTS': 409,
    'VALIDATION_ERROR': 400,
    'ARTISAN_NOT_FOUND': 404,
    'ARTISAN_UNAVAILABLE': 400,
    'JOB_NOT_FOUND': 404,
    'JOB_INVALID_STATUS': 400,
    'TRANSACTION_NOT_FOUND': 404,
    'TRANSACTION_MISMATCH': 409,
    'ARTISAN_MISMATCH': 409,
    'WALLET_NOT_FOUND': 404,
    'ESCROW_STATE_INCONSISTENT': 409,
    'INVALID_PAYMENT_STATUS': 409,
    'INVALID_TRANSACTION_STATUS': 409,
    'JOB_CANCELLED': 409,
    'JOB_NOT_COMPLETED': 400,
    'INVALID_RELEASE_AMOUNT': 400,
    'INSUFFICIENT_PENDING_BALANCE': 409,
    'WALLET_RELEASE_FAILED': 409,
    'TRANSACTION_RELEASE_FAILED': 409,
    'JOB_RELEASE_FAILED': 409,
    'INVALID_JOB_ID': 400,
    'INVALID_SESSION': 500,
    'PAYMENT_FAILED': 400,
    'PAYMENT_INSUFFICIENT_FUNDS': 400,
    'PAYMENT_BANK_ERROR': 400,
    'CHAT_NOT_ALLOWED': 403,
    'FORBIDDEN': 403,
    'INVALID_STATUS': 400,
    'NOT_FOUND': 404,
    'SERVER_ERROR': 500
  };

  return statusCodes[code] || 500;
}

module.exports = {
  AppError,
  getStatusCode
};
