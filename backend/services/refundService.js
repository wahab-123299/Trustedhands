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
function nairaToKobo(amount) {
  const value = Number(amount);

  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('Refund amount must be greater than zero');
  }

  const kobo = Math.round(value * 100);

  if (
    !Number.isSafeInteger(kobo) ||
    Math.abs(value * 100 - kobo) > 0.000001
  ) {
    throw new Error('Refund amount must be a valid amount in naira');
  }

  return kobo;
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
  if (!originalTransaction || originalTransaction.type !== 'payment') {
    throw new Error('Original payment transaction not found');
  }

  return nairaToKobo(refundTransaction.amount);
}

function verifyPaystackRefund(refund, reference, amountKobo) {
  if (!refund || typeof refund !== 'object') {
    throw new Error(
      'Paystack returned invalid refund data. Manual reconciliation required.'
    );
  }

  if (refund.reference !== reference) {
    throw new Error(
      'Paystack refund reference does not match. Manual reconciliation required.'
    );
  }

  if (
    refund.amount == null ||
    !Number.isSafeInteger(Number(refund.amount)) ||
    Number(refund.amount) !== amountKobo
  ) {
    throw new Error(
      'Paystack refund amount does not match the requested amount. Manual reconciliation required.'
    );
  }

  if (refund.id == null) {
    throw new Error(
      'Paystack refund ID is missing. Manual reconciliation required.'
    );
  }

  return refund;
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

    return verifyPaystackRefund(
      response.data.data,
      reference,
      amountKobo
    );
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

    return verifyPaystackRefund(
      matchingRefund,
      reference,
      amountKobo
    );
  }
}

async function claimRefundAndReserve(refundTransactionId) {
  const session = await Transaction.db.startSession();
  let claim = null;

  try {
    await session.withTransaction(async () => {
      const refundTransaction = await Transaction.findById(
        refundTransactionId
      ).session(session);

      validateRefundTransaction(refundTransaction);

      const amountKobo = nairaToKobo(refundTransaction.amount);

      const reference = getRefundReference(refundTransaction);

      // An existing claim must never reserve the amount again.
      if (refundTransaction.status === 'processing') {
        const existingReference =
          refundTransaction.paystackRefundReference ||
          refundTransaction.metadata?.paystackRefundReference;

        if (existingReference !== reference) {
          throw new Error(
            'Existing refund claim has no matching Paystack reference. Manual reconciliation required.'
          );
        }

        const originalTransaction = await Transaction.findById(
          refundTransaction.metadata.originalTransactionId
        ).session(session);

        if (!originalTransaction || originalTransaction.type !== 'payment') {
          throw new Error('Original payment transaction not found');
        }

        const reservedKobo = originalTransaction.refundReservedKobo;
        const refundedKobo = originalTransaction.refundedKobo;
        const originalAmountKobo = nairaToKobo(originalTransaction.amount);
        const recordedRefundKobo =
          refundTransaction.metadata?.refundAmountKobo;

          const activeRefunds = await Transaction.find({
            type: 'refund',
            status: 'processing',
            'metadata.originalTransactionId':
              refundTransaction.metadata.originalTransactionId
            }).session(session);

            const activeRefundTotalKobo = activeRefunds.reduce(
              (total, activeRefund) => {
                const activeAmount = activeRefund.metadata?.refundAmountKobo;

                if (!Number.isSafeInteger(activeAmount) || activeAmount <= 0) {
                  throw new Error(
                    'An active refund has invalid reservation data. Manual reconciliation required.'
                  );
                }

                const nextTotal = total + activeAmount;

                if (!Number.isSafeInteger(nextTotal)) {
                  throw new Error(
                    'Active refund reservations exceed the safe accounting range. Manual reconciliation required.'
                  );
                }

                return nextTotal;
                },
              0
            );

            const currentRefundIsActive = activeRefunds.some(
              activeRefund =>
                String(activeRefund._id) === String(refundTransaction._id)
              );
        if (
          originalTransaction.refundAccountingVersion !== 1 ||
          !Number.isSafeInteger(reservedKobo) ||
          !Number.isSafeInteger(refundedKobo) ||
          reservedKobo < amountKobo ||
          activeRefundTotalKobo !== reservedKobo ||
          !currentRefundIsActive ||
          refundedKobo < 0 ||
          reservedKobo + refundedKobo > originalAmountKobo ||
          recordedRefundKobo !== amountKobo
        ) {
          throw new Error(
            'Existing refund reservation is missing or invalid. Manual reconciliation required.'
          );
        }
        claim = {
          refundTransaction,
          originalTransaction,
          amountKobo,
          submissionRequired: false
        };

        return;
      }

      if (refundTransaction.status !== 'pending') {
        throw new Error(
          `Refund cannot be claimed from status: ${refundTransaction.status}`
        );
      }

      const originalTransaction = await Transaction.findById(
        refundTransaction.metadata.originalTransactionId
      ).session(session);

      if (
        !originalTransaction ||
        originalTransaction.type !== 'payment'
      ) {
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

      if (
        originalTransaction.refundAccountingVersion !== 1 ||
        !Number.isSafeInteger(originalTransaction.refundReservedKobo) ||
        !Number.isSafeInteger(originalTransaction.refundedKobo) ||
        originalTransaction.refundReservedKobo < 0 ||
        originalTransaction.refundedKobo < 0
      ) {
        throw new Error(
          'Original payment requires refund-accounting reconciliation before it can be refunded'
        );
      }

      const reservation = await Transaction.updateOne(
        {
          _id: originalTransaction._id,
          type: 'payment',
          status: { $in: ['success', 'released'] },
          refundAccountingVersion: 1,
          refundReservedKobo: { $type: 'number', $gte: 0 },
          refundedKobo: { $type: 'number', $gte: 0 },
          $expr: {
            $and: [
              {
                $eq: [
                  { $mod: ['$refundReservedKobo', 1] },
                  0
                ]
              },
              {
                $eq: [
                  { $mod: ['$refundedKobo', 1] },
                  0
                ]
              },
              {
                $lte: [
                  {
                    $add: [
                      '$refundReservedKobo',
                      '$refundedKobo',
                      amountKobo
                    ]
                  },
                  { $multiply: ['$amount', 100] }
                ]
              }
            ]
          }
        },
        {
          $inc: {
            refundReservedKobo: amountKobo
          }
        },
        { session }
      );

      if (reservation.modifiedCount !== 1) {
        throw new Error(
          'Refund exceeds the remaining refundable balance or the payment changed. No refund was reserved.'
        );
      }

      const claimedRefund = await Transaction.findOneAndUpdate(
        {
          _id: refundTransaction._id,
          type: 'refund',
          status: 'pending'
        },
        {
          $set: {
            status: 'processing',
            paystackRefundReference: reference,
            'metadata.paystackRefundReference': reference,
            'metadata.refundAmountKobo': amountKobo,
            'metadata.processingStatus': 'refund_submission_started'
          }
        },
        {
          new: true,
          session
        }
      );

      if (!claimedRefund) {
        throw new Error(
          'Refund could not be claimed. Reservation transaction cancelled.'
        );
      }

      claim = {
        refundTransaction: claimedRefund,
        originalTransaction,
        amountKobo,
        submissionRequired: true
      };
    });

    if (!claim) {
      throw new Error('Refund reservation could not be confirmed');
    }

    return claim;
  } finally {
    await session.endSession();
  }
}

async function processRefund(refundTransactionId) {
  const claim = await claimRefundAndReserve(refundTransactionId);

  const reference = getRefundReference(claim.refundTransaction);

  let paystackRefund;

  if (claim.submissionRequired) {
    // A new atomic claim: submit to Paystack.
    paystackRefund = await createPaystackRefund(
      claim.refundTransaction,
      claim.originalTransaction,
      claim.amountKobo
    );
  } else {
    // An existing claim: reconcile it; never submit it again.
    const response = await axios.get(
      `${PAYSTACK_BASE_URL}/refund`,
      {
        headers: getPaystackHeaders(),
        params: { reference }
      }
    );

    const refunds = response.data?.data || [];

    const matchingRefund = refunds.find(
      refund => refund.reference === reference
    );

    if (!matchingRefund) {
      throw new Error(
        'Existing refund claim could not be verified with Paystack. Manual reconciliation required.'
      );
    }

    paystackRefund = verifyPaystackRefund(
      matchingRefund,
      reference,
      claim.amountKobo
    );
  }

  // A webhook may already have marked this refund successful or failed.
  const updatedRefund = await Transaction.findOneAndUpdate(
    {
      _id: claim.refundTransaction._id,
      type: 'refund',
      status: 'processing'
    },
    {
      $set: {
        'metadata.paystackRefundReference': reference,
        'metadata.paystackRefundId': String(paystackRefund.id),
        'metadata.paystackRefundStatus': paystackRefund.status || 'pending',
        'metadata.processingStatus': 'submitted_to_paystack'
      }
    },
    { new: true }
  );

  if (!updatedRefund) {
    const latestRefund = await Transaction.findById(
      claim.refundTransaction._id
    );

    if (!latestRefund) {
      throw new Error('Refund transaction disappeared during processing');
    }

    if (!['success', 'failed', 'refunded'].includes(latestRefund.status)) {
      throw new Error(
        'Refund status changed unexpectedly. Manual reconciliation required.'
      );
    }
  }

  return {
    refundTransactionId: claim.refundTransaction._id,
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