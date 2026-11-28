// ============================================
//  REQUEST SERVICE - clean, reusable money-request + history logic for the
//  Port 4000 XML endpoints. Mirrors the Port 3000 business rules (Phase 2/3)
//  WITHOUT touching gateway.js, so Port 3000 response shapes are unchanged.
//
//  Each function returns { statusCode, body } where body is either
//  { success:true, data:{...} } or { success:false, error, message, ...details }.
// ============================================

const crypto = require("crypto");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const MoneyRequest = require("../models/MoneyRequest");
const {
  CURRENCY,
  MAX_WALLET_BALANCE,
  round2,
  MAX_PENDING_REQUESTS,
  DEFAULT_REQUEST_EXPIRY_SECONDS,
  MIN_REQUEST_EXPIRY_SECONDS,
  MAX_REQUEST_EXPIRY_SECONDS,
} = require("../config/financialRules");
const {
  validateAmount,
  validateTargetValue,
  lookupTarget,
  validateNote,
  validateReference,
  checkDailyLimits,
} = require("../utils/validators");

async function autoExpire(user) {
  await MoneyRequest.updateMany(
    {
      status: "pending",
      expiresAt: { $lt: new Date() },
      $or: [{ requesterId: user._id }, { payerId: user._id }],
    },
    { $set: { status: "expired", updatedAt: new Date() } }
  );
}

const err = (statusCode, error, message, extra) => ({
  statusCode,
  body: { success: false, error, message, ...(extra || {}) },
});

// ---- Lookup a user profile + live balance ----
async function lookupUser(username) {
  const user = await User.findOne({ username });
  if (!user) return err(404, "USER_NOT_FOUND", `User '${username}' not found`);
  return {
    statusCode: 200,
    body: {
      success: true,
      data: {
        username: user.username,
        phone: user.phone,
        name: user.name,
        balance: round2(user.balance).toFixed(2),
        currency: user.currency || CURRENCY,
        status: user.status,
      },
    },
  };
}

// ---- Create a money request (requester asks payer for money) ----
async function createMoneyRequest({ requester, from, amount, note, reference, expiresInSeconds }) {
  const amountErr = validateAmount(amount);
  if (amountErr) return { statusCode: amountErr.status, body: amountErr.body };

  const fromCheck = validateTargetValue(from, "from");
  if (fromCheck.error) return { statusCode: fromCheck.error.status, body: fromCheck.error.body };

  const payerRes = await lookupTarget(fromCheck.value, requester, {
    field: "from",
    notFoundError: "PAYER_NOT_FOUND",
    selfError: "SELF_REQUEST",
    selfMessage: "Cannot request money from yourself",
    deactivatedError: "PAYER_DEACTIVATED",
  });
  if (payerRes.error) return { statusCode: payerRes.error.status, body: payerRes.error.body };
  const payer = payerRes.user;

  const noteErr = validateNote(note);
  if (noteErr) return { statusCode: noteErr.status, body: noteErr.body };
  const refErr = validateReference(reference);
  if (refErr) return { statusCode: refErr.status, body: refErr.body };

  let expirySeconds = DEFAULT_REQUEST_EXPIRY_SECONDS;
  if (expiresInSeconds !== undefined && expiresInSeconds !== null) {
    if (
      !Number.isInteger(expiresInSeconds) ||
      expiresInSeconds < MIN_REQUEST_EXPIRY_SECONDS ||
      expiresInSeconds > MAX_REQUEST_EXPIRY_SECONDS
    ) {
      return err(400, "INVALID_EXPIRY", `'expiresInSeconds' must be an integer between ${MIN_REQUEST_EXPIRY_SECONDS} and ${MAX_REQUEST_EXPIRY_SECONDS}`, {
        received: expiresInSeconds,
        minSeconds: MIN_REQUEST_EXPIRY_SECONDS,
        maxSeconds: MAX_REQUEST_EXPIRY_SECONDS,
      });
    }
    expirySeconds = expiresInSeconds;
  }

  await autoExpire(requester);
  const pendingCount = await MoneyRequest.countDocuments({ requesterId: requester._id, status: "pending" });
  if (pendingCount >= MAX_PENDING_REQUESTS) {
    return err(400, "MAX_PENDING_REQUESTS_EXCEEDED", "You have reached the maximum number of pending money requests", {
      pendingCount,
      maxPending: MAX_PENDING_REQUESTS,
    });
  }

  const amt = round2(amount);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + expirySeconds * 1000);
  const doc = await MoneyRequest.create({
    requestId: crypto.randomUUID(),
    requesterId: requester._id,
    requesterUsername: requester.username,
    payerId: payer._id,
    payerUsername: payer.username,
    amount: amt,
    currency: CURRENCY,
    note,
    reference,
    status: "pending",
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });

  return {
    statusCode: 201,
    body: {
      success: true,
      data: {
        requestId: doc.requestId,
        from: doc.payerUsername,
        to: doc.requesterUsername,
        amount: doc.amount,
        currency: doc.currency,
        note: doc.note !== undefined ? doc.note : null,
        reference: doc.reference !== undefined ? doc.reference : null,
        status: doc.status,
        expiresAt: doc.expiresAt,
        createdAt: doc.createdAt,
      },
    },
  };
}

// ---- Lookup a request by id (lazy-expires an overdue pending one) ----
async function lookupRequest(requestId) {
  const r = await MoneyRequest.findOne({ requestId });
  if (!r) return err(404, "REQUEST_NOT_FOUND", "Money request not found");
  if (r.status === "pending" && new Date() > r.expiresAt) {
    r.status = "expired";
    r.updatedAt = new Date();
    await r.save();
  }
  return {
    statusCode: 200,
    body: {
      success: true,
      data: {
        requestId: r.requestId,
        requester: r.requesterUsername,
        payer: r.payerUsername,
        amount: r.amount,
        currency: r.currency,
        note: r.note !== undefined ? r.note : null,
        status: r.status,
        expiresAt: r.expiresAt,
      },
    },
  };
}

// ---- Respond to a request: accept (settle) or reject ----
async function respondMoneyRequest({ actor, requestId, action, amount }) {
  if (action !== "accept" && action !== "reject") {
    return err(400, "INVALID_ACTION", "<action> must be 'accept' or 'reject'");
  }

  const request = await MoneyRequest.findOne({ requestId });
  if (!request) return err(404, "REQUEST_NOT_FOUND", "Money request not found");

  if (!request.payerId.equals(actor._id)) {
    return err(403, "FORBIDDEN", "Only the designated payer can respond to this money request");
  }

  if (request.status === "pending" && new Date() > request.expiresAt) {
    request.status = "expired";
    request.updatedAt = new Date();
    await request.save();
    return err(409, "REQUEST_EXPIRED", "This money request has expired");
  }
  if (request.status !== "pending") {
    return err(409, "INVALID_REQUEST_STATUS", `Money request cannot be actioned because its status is '${request.status}'`);
  }

  if (action === "reject") {
    request.status = "rejected";
    request.updatedAt = new Date();
    await request.save();
    return {
      statusCode: 200,
      body: { success: true, data: { requestId, action: "reject", status: "rejected", updatedAt: request.updatedAt } },
    };
  }

  // accept — determine the settle amount
  let settleAmount;
  if (amount === undefined || amount === null) {
    settleAmount = request.amount;
  } else {
    const amountErr = validateAmount(amount);
    if (amountErr) return { statusCode: amountErr.status, body: amountErr.body };
    settleAmount = amount;
  }
  const amt = round2(settleAmount);

  const requester = await User.findById(request.requesterId);
  if (!requester || requester.status !== "active") {
    return err(400, "RECEIVER_DEACTIVATED", "The requester account is no longer active");
  }

  if (actor.balance < amt) {
    return err(400, "INSUFFICIENT_BALANCE", "Insufficient balance", {
      currentBalance: round2(actor.balance),
      requestedAmount: amt,
      shortage: round2(amt - actor.balance),
      currency: CURRENCY,
    });
  }
  if (round2(requester.balance + amt) > MAX_WALLET_BALANCE) {
    return err(400, "RECEIVER_WALLET_LIMIT_EXCEEDED", "Requester wallet balance would exceed the maximum allowed limit", {
      receiverCurrentBalance: round2(requester.balance),
      requestedAmount: amt,
      maxWalletBalance: MAX_WALLET_BALANCE,
    });
  }

  const dailyErr = await checkDailyLimits(actor, amt);
  if (dailyErr) return { statusCode: dailyErr.status, body: dailyErr.body };

  // race-safe claim
  const claimed = await MoneyRequest.findOneAndUpdate(
    { requestId, status: "pending", expiresAt: { $gt: new Date() } },
    { $set: { status: "processing", updatedAt: new Date() } },
    { new: true }
  );
  if (!claimed) return err(409, "INVALID_REQUEST_STATUS", "Money request is no longer payable");

  const debited = await User.findOneAndUpdate(
    { _id: actor._id, status: "active", balance: { $gte: amt } },
    { $inc: { balance: -amt } },
    { new: true }
  );
  if (!debited) {
    await MoneyRequest.findOneAndUpdate({ requestId }, { $set: { status: "pending", updatedAt: new Date() } });
    return err(400, "INSUFFICIENT_BALANCE", "Insufficient balance", {
      currentBalance: round2(actor.balance),
      requestedAmount: amt,
      shortage: round2(amt - actor.balance),
      currency: CURRENCY,
    });
  }

  const credited = await User.findOneAndUpdate(
    { _id: requester._id, status: "active", balance: { $lte: round2(MAX_WALLET_BALANCE - amt) } },
    { $inc: { balance: amt } },
    { new: true }
  );
  if (!credited) {
    await User.findByIdAndUpdate(actor._id, { $inc: { balance: amt } });
    await MoneyRequest.findOneAndUpdate({ requestId }, { $set: { status: "pending", updatedAt: new Date() } });
    return err(400, "RECEIVER_WALLET_LIMIT_EXCEEDED", "Requester wallet balance would exceed the maximum allowed limit", {
      receiverCurrentBalance: round2(requester.balance),
      requestedAmount: amt,
      maxWalletBalance: MAX_WALLET_BALANCE,
    });
  }

  const payerBalanceBefore = round2(actor.balance);
  const payerBalanceAfter = round2(debited.balance);
  const requesterBalanceBefore = round2(requester.balance);
  const requesterBalanceAfter = round2(credited.balance);
  if (debited.balance !== payerBalanceAfter) await User.findByIdAndUpdate(actor._id, { balance: payerBalanceAfter });
  if (credited.balance !== requesterBalanceAfter) await User.findByIdAndUpdate(requester._id, { balance: requesterBalanceAfter });

  const transactionId = crypto.randomUUID();
  await Transaction.create({
    transactionId,
    type: "request_payment",
    fromUserId: actor._id,
    fromUsername: actor.username,
    toUserId: requester._id,
    toUsername: requester.username,
    amount: amt,
    currency: CURRENCY,
    senderBalanceBefore: payerBalanceBefore,
    senderBalanceAfter: payerBalanceAfter,
    receiverBalanceBefore: requesterBalanceBefore,
    receiverBalanceAfter: requesterBalanceAfter,
    status: "completed",
    note: request.note,
    reference: request.reference,
    requestId,
  });
  await MoneyRequest.findOneAndUpdate({ requestId }, { $set: { status: "paid", transactionId, updatedAt: new Date() } });

  return {
    statusCode: 200,
    body: {
      success: true,
      data: {
        requestId,
        action: "accept",
        status: "paid",
        transactionId,
        amount: amt,
        payerBalanceAfter,
        requesterBalanceAfter,
      },
    },
  };
}

// ---- Paginated transaction history for a user (newest first) ----
async function getHistory({ username, pageRaw, limitRaw }) {
  const user = await User.findOne({ username });
  if (!user) return err(404, "USER_NOT_FOUND", `User '${username}' not found`);

  let page = 1;
  if (pageRaw !== null && pageRaw !== undefined && pageRaw !== "") {
    if (!/^\d+$/.test(pageRaw) || parseInt(pageRaw, 10) < 1) {
      return err(400, "INVALID_QUERY_PARAM", "Invalid value for 'page'", { param: "page", received: pageRaw });
    }
    page = parseInt(pageRaw, 10);
  }
  let limit = 10;
  if (limitRaw !== null && limitRaw !== undefined && limitRaw !== "") {
    if (!/^\d+$/.test(limitRaw)) {
      return err(400, "INVALID_QUERY_PARAM", "Invalid value for 'limit'", { param: "limit", received: limitRaw });
    }
    limit = parseInt(limitRaw, 10);
    if (limit < 1 || limit > 50) {
      return err(400, "INVALID_QUERY_PARAM", "Invalid value for 'limit'", { param: "limit", received: limitRaw });
    }
  }

  const filter = { $or: [{ fromUserId: user._id }, { toUserId: user._id }] };
  const total = await Transaction.countDocuments(filter);
  const docs = await Transaction.find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  const transactions = docs.map((t) => {
    const outgoing = t.fromUserId.equals(user._id);
    return {
      transactionId: t.transactionId,
      type: t.type,
      direction: outgoing ? "outgoing" : "incoming",
      from: t.fromUsername,
      to: t.toUsername,
      amount: t.amount,
      currency: t.currency,
      note: t.note !== undefined ? t.note : null,
      reference: t.reference !== undefined ? t.reference : null,
      balanceBefore: outgoing ? t.senderBalanceBefore : t.receiverBalanceBefore,
      balanceAfter: outgoing ? t.senderBalanceAfter : t.receiverBalanceAfter,
      createdAt: t.createdAt,
    };
  });

  return {
    statusCode: 200,
    body: {
      success: true,
      data: {
        pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
        transactions,
      },
    },
  };
}

module.exports = {
  lookupUser,
  createMoneyRequest,
  lookupRequest,
  respondMoneyRequest,
  getHistory,
};
