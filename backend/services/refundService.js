const axios = require('axios');
const Transaction = require('../models/Transaction');

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

function getPaystackHeaders() {
    
  if (!process.env.PAYSTACK_SECRET_KEY) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured');
  }

  return {
    Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
    'Content-Type': 'application/json'
  };
}
function getRefundReference(refundTransaction) {
  return `THR-${refundTransaction._id.toString()}`;
}

function validateRefundTransaction(refundTransaction) {
  if (!refundTransaction || refundTransaction.type !== 'refund') {
    throw new Error('Valid refund transaction not found');
  }

  if (!['pending', 'processing'].includes(refundTransaction.status)) {
    throw new Error(
      `Refund cannot be processed from status: ${refundTransaction.status}`
    );
  }

  if (!refundTransaction.metadata?.originalTransactionId) {
    throw new Error('Original payment transaction ID is missing');
  }
}

async function getOriginalPaymentTransaction(refundTransaction) {
  const originalTransaction = await Transaction.findById(
    refundTransaction.metadata.originalTransactionId
  );

  if (!originalTransaction || originalTransaction.type !== 'payment') {
    throw new Error('Original payment transaction not found');
  }

  if (!['success', 'released'].includes(originalTransaction.status)) {
    throw new Error('Original payment is not eligible for a refund');
  }

  if (
    !originalTransaction.paystackTransactionId &&
    !originalTransaction.paystackReference
  ) {
    throw new Error('Original Paystack payment reference is missing');
  }

  return originalTransaction;
}

async function validateRefundAmount(refundTransaction, originalTransaction) {
  const amount = Math.round(Number(refundTransaction.amount) * 100) / 100;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Refund amount must be greater than zero');
  }

  const previousRefunds = await Transaction.find({
    type: 'refund',
    _id: { $ne: refundTransaction._id },
    'metadata.originalTransactionId': originalTransaction._id.toString(),
    status: { $in: ['pending', 'processing', 'success', 'refunded'] }
  }).select('amount');

  const alreadyRefunded = previousRefunds.reduce(
    (total, refund) => total + Number(refund.amount || 0),
    0
  );

  const remainingAmount = Math.round(
    (Number(originalTransaction.amount) - alreadyRefunded) * 100
  ) / 100;

  if (amount > remainingAmount) {
    throw new Error(
      `Refund exceeds remaining refundable amount of ₦${remainingAmount}`
    );
  }

  return Math.round(amount * 100);
}

async function createPaystackRefund(refundTransaction, originalTransaction, amountKobo) {
  const reference = getRefundReference(refundTransaction);

  const payload = {
    transaction: originalTransaction.paystackTransactionId ||
      originalTransaction.paystackReference,
    amount: amountKobo,
    currency: 'NGN',
    reference,
    merchant_note: `TrustedHand dispute refund ${refundTransaction._id}`
  };

  try {
    const response = await axios.post(
      `${PAYSTACK_BASE_URL}/refund`,
      payload,
      { headers: getPaystackHeaders(), timeout: 30000 }
    );

    if (!response.data?.status) {
      throw new Error('Paystack did not accept the refund request');
    }

    return response.data.data;
    } catch (error) {
    const isDuplicate = error.response?.status === 409;

    const isNetworkTimeout =
      !error.response &&
      ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'].includes(error.code);

    if (!isDuplicate && !isNetworkTimeout) {
      throw error;
    }

    const existing = await axios.get(
      `${PAYSTACK_BASE_URL}/refund`,
      {
        headers: getPaystackHeaders(),
        params: { reference }
      }
    );

    const refunds = existing.data?.data || [];

    const matchingRefund = refunds.find(
      refund => refund.reference === reference
    );

    if (!matchingRefund) {
      throw new Error(
        'Refund could not be verified with Paystack. Manual reconciliation required.'
      );
    }

    if (
      matchingRefund.amount != null &&
      Number(matchingRefund.amount) !== amountKobo
    ) {
      throw new Error(
        'Paystack refund amount does not match the requested amount'
      );
    }

    return matchingRefund;
  }
}


async function processRefund(refundTransactionId) {
  const refundTransaction = await Transaction.findById(refundTransactionId);

  validateRefundTransaction(refundTransaction);

  const originalTransaction = await getOriginalPaymentTransaction(
    refundTransaction
  );

  const amountKobo = await validateRefundAmount(
    refundTransaction,
    originalTransaction
  );

  const paystackRefund = await createPaystackRefund(
    refundTransaction,
    originalTransaction,
    amountKobo
  );
  
    refundTransaction.status = 'processing';
    refundTransaction.metadata = {
        ...refundTransaction.metadata,
        paystackRefundReference: getRefundReference(refundTransaction),
        paystackRefundId: String(paystackRefund.id || ''),
        paystackRefundStatus: paystackRefund.status || 'pending',
        processingStatus: 'submitted_to_paystack'
    };

    await refundTransaction.save();

  return {
    refundTransactionId: refundTransaction._id,
    paystackRefund
  };
}
module.exports = {
  processRefund,
  validateRefundTransaction,
  getOriginalPaymentTransaction,
  validateRefundAmount,
  getRefundReference
};