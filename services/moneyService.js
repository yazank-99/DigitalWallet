// ============================================
//  MONEY SERVICE - single source of truth for Send Money execution
//  Used by the JSON gateway (port 3000, via the XML bridge) and the
//  standalone protected XML endpoint (port 4000).
//
//  executeSendMoney(...) returns { statusCode, body } where `body` is the
//  EXACT JSON object the API responds with (success or error). This keeps the
//  original Phase 1 response shapes/codes identical.
// ============================================

const crypto = require("crypto");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const {
  CURRENCY,
  MAX_WALLET_BALANCE,
  round2,
} = require("../config/financialRules");
const {
  validateAmount,
  validateTargetValue,
  lookupTarget,
  validateNote,
  validateReference,
  checkDailyLimits,
  validateIdempotencyKey,
  hashPayload,
} = require("../utils/validators");

async function executeSendMoney({ senderUser, to, amount, note, reference, idempotencyKey }) {
  const sender = senderUser;
  const idemKey = idempotencyKey;

  // --- 1. Validate: Idempotency-Key, amount, to, note, reference ---
  const idemErr = validateIdempotencyKey(idemKey);
  if (idemErr) return { statusCode: idemErr.status, body: idemErr.body };

  const amountErr = validateAmount(amount);
  if (amountErr) return { statusCode: amountErr.status, body: amountErr.body };

  const toCheck = validateTargetValue(to, "to");
  if (toCheck.error) return { statusCode: toCheck.error.status, body: toCheck.error.body };
  const toValue = toCheck.value;

  const noteErr = validateNote(note);
  if (noteErr) return { statusCode: noteErr.status, body: noteErr.body };

  const refErr = validateReference(reference);
  if (refErr) return { statusCode: refErr.status, body: refErr.body };

  // --- 2. Idempotency replay / conflict ---
  let payloadHash = null;
  if (idemKey) {
    payloadHash = hashPayload("send", toValue, amount, note, reference);
    const existing = await Transaction.findOne({
      fromUserId: sender._id,
      idempotencyKey: idemKey,
    });

    if (existing) {
      if (existing.payloadHash === payloadHash) {
        return {
          statusCode: 200,
          body: {
            success: true,
            message: "Transfer completed successfully",
            idempotentReplay: true,
            data: {
              transactionId: existing.transactionId,
              type: existing.type,
              from: existing.fromUsername,
              to: existing.toUsername,
              amount: existing.amount,
              currency: existing.currency,
              note: existing.note !== undefined ? existing.note : null,
              reference: existing.reference !== undefined ? existing.reference : null,
              senderNewBalance: existing.senderBalanceAfter,
              timestamp: existing.createdAt,
            },
          },
        };
      }
      return {
        statusCode: 409,
        body: {
          success: false,
          error: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency-Key has already been used with a different request payload",
        },
      };
    }
  }

  // --- 3. Lookup receiver: active & not self ---
  const recvRes = await lookupTarget(toValue, sender, {
    field: "to",
    notFoundError: "RECEIVER_NOT_FOUND",
    selfError: "SELF_TRANSFER",
    selfMessage: "Cannot transfer to yourself",
    deactivatedError: "RECEIVER_DEACTIVATED",
  });
  if (recvRes.error) return { statusCode: recvRes.error.status, body: recvRes.error.body };
  const receiver = recvRes.user;

  // --- 4. Daily limits (count + amount), reset 00:00 UTC ---
  const dailyErr = await checkDailyLimits(sender, amount);
  if (dailyErr) return { statusCode: dailyErr.status, body: dailyErr.body };

  // --- 5. Pre-checks BEFORE debiting sender ---
  const amt = round2(amount);

  if (sender.balance < amt) {
    return {
      statusCode: 400,
      body: {
        success: false,
        error: "INSUFFICIENT_BALANCE",
        message: "Insufficient balance",
        currentBalance: round2(sender.balance),
        requestedAmount: amt,
        shortage: round2(amt - sender.balance),
        currency: CURRENCY,
      },
    };
  }

  if (round2(receiver.balance + amt) > MAX_WALLET_BALANCE) {
    return {
      statusCode: 400,
      body: {
        success: false,
        error: "RECEIVER_WALLET_LIMIT_EXCEEDED",
        message: "Receiver wallet balance would exceed the maximum allowed limit",
        receiverCurrentBalance: round2(receiver.balance),
        requestedAmount: amt,
        maxWalletBalance: MAX_WALLET_BALANCE,
      },
    };
  }

  // --- 6. Atomic debit & credit with safe rollback ---
  const debitedSender = await User.findOneAndUpdate(
    { _id: sender._id, status: "active", balance: { $gte: amt } },
    { $inc: { balance: -amt } },
    { new: true }
  );
  if (!debitedSender) {
    return {
      statusCode: 400,
      body: {
        success: false,
        error: "INSUFFICIENT_BALANCE",
        message: "Insufficient balance",
        currentBalance: round2(sender.balance),
        requestedAmount: amt,
        shortage: round2(amt - sender.balance),
        currency: CURRENCY,
      },
    };
  }

  const creditedReceiver = await User.findOneAndUpdate(
    { _id: receiver._id, status: "active", balance: { $lte: round2(MAX_WALLET_BALANCE - amt) } },
    { $inc: { balance: amt } },
    { new: true }
  );
  if (!creditedReceiver) {
    // Concurrent race: receiver would exceed cap -> rollback sender, no transaction saved
    await User.findByIdAndUpdate(sender._id, { $inc: { balance: amt } });
    return {
      statusCode: 400,
      body: {
        success: false,
        error: "RECEIVER_WALLET_LIMIT_EXCEEDED",
        message: "Receiver wallet balance would exceed the maximum allowed limit",
        receiverCurrentBalance: round2(receiver.balance),
        requestedAmount: amt,
        maxWalletBalance: MAX_WALLET_BALANCE,
      },
    };
  }

  // Round stored balances (defensive against float drift from $inc)
  const senderBalanceBefore = round2(sender.balance);
  const senderBalanceAfter = round2(debitedSender.balance);
  const receiverBalanceBefore = round2(receiver.balance);
  const receiverBalanceAfter = round2(creditedReceiver.balance);

  if (debitedSender.balance !== senderBalanceAfter) {
    await User.findByIdAndUpdate(sender._id, { balance: senderBalanceAfter });
  }
  if (creditedReceiver.balance !== receiverBalanceAfter) {
    await User.findByIdAndUpdate(receiver._id, { balance: receiverBalanceAfter });
  }

  // --- 7. Save transaction & return 201 ---
  const transactionId = crypto.randomUUID();
  const txDoc = await Transaction.create({
    transactionId,
    type: "send",
    fromUserId: sender._id,
    fromUsername: sender.username,
    toUserId: receiver._id,
    toUsername: receiver.username,
    amount: amt,
    currency: CURRENCY,
    senderBalanceBefore,
    senderBalanceAfter,
    receiverBalanceBefore,
    receiverBalanceAfter,
    status: "completed",
    note: note,
    reference: reference,
    idempotencyKey: idemKey,
    payloadHash: payloadHash,
  });

  return {
    statusCode: 201,
    body: {
      success: true,
      message: "Transfer completed successfully",
      data: {
        transactionId,
        type: "send",
        from: sender.username,
        to: receiver.username,
        amount: amt,
        currency: CURRENCY,
        note: note !== undefined ? note : null,
        reference: reference !== undefined ? reference : null,
        senderNewBalance: senderBalanceAfter,
        timestamp: txDoc.createdAt,
      },
    },
  };
}

module.exports = { executeSendMoney };
