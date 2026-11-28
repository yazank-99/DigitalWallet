// ============================================
//  SHARED VALIDATORS & MIDDLEWARES
//  قابلة لإعادة الاستخدام في Send (Phase 1) و Request (Phase 2)
//
//  النمط: كل دالة تحقق ترجع إما null (نجاح) أو كائن خطأ
//  { status, body } ليستخدمه الـ handler:
//    const err = validateX(...); if (err) return res.status(err.status).json(err.body);
// ============================================

const crypto = require("crypto");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const {
  CURRENCY,
  MIN_AMOUNT,
  MAX_AMOUNT,
  MAX_DECIMALS,
  MAX_WALLET_BALANCE,
  DAILY_OUTGOING_LIMIT,
  DAILY_TX_COUNT_LIMIT,
  MAX_NOTE_LENGTH,
  MAX_REFERENCE_LENGTH,
  round2,
} = require("../config/financialRules");

// ============================================
//  MIDDLEWARE: requireActiveUser
//  يعمل بعد verifyBearerToken - يعيد جلب المستخدم دائماً من MongoDB
// ============================================
async function requireActiveUser(req, res, next) {
  const user = await User.findById(req.user.userId);

  if (!user) {
    return res.status(401).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "User not found",
    });
  }

  if (user.status !== "active") {
    return res.status(403).json({
      success: false,
      error: "ACCOUNT_DEACTIVATED",
      message: "This account has been deactivated",
    });
  }

  req.activeUser = user;
  next();
}

// ============================================
//  Amount Validator (exact order)
// ============================================
function validateAmount(amount) {
  // 1. Missing / undefined / null
  if (amount === undefined || amount === null) {
    return {
      status: 400,
      body: {
        success: false,
        error: "VALIDATION_ERROR",
        message: "'amount' is required",
        requiredFields: ["amount"],
        example: { to: "ahmad", amount: 50 },
      },
    };
  }

  // 2. Not a finite number (rejects strings, booleans, objects, arrays, NaN, Infinity)
  if (typeof amount !== "number" || !Number.isFinite(amount)) {
    return {
      status: 400,
      body: {
        success: false,
        error: "INVALID_TYPE",
        message: "'amount' must be a finite number, not a string or other type",
        received: { value: amount, type: typeof amount },
        correct: { to: "ahmad", amount: 50 },
        wrong: { to: "ahmad", amount: "50" },
      },
    };
  }

  // 3. amount <= 0
  if (amount <= 0) {
    return {
      status: 400,
      body: {
        success: false,
        error: "INVALID_AMOUNT",
        message: "Amount must be greater than 0",
        received: amount,
      },
    };
  }

  // 4. amount < MIN_AMOUNT
  if (amount < MIN_AMOUNT) {
    return {
      status: 400,
      body: {
        success: false,
        error: "AMOUNT_BELOW_MIN",
        message: `Amount must be at least ${MIN_AMOUNT} ${CURRENCY}`,
        received: amount,
        minAmount: MIN_AMOUNT,
      },
    };
  }

  // 5. More than 2 decimal places (string-based check, no float math)
  const parts = amount.toString().split(".");
  const decimalsOk = parts.length < 2 || parts[1].length <= MAX_DECIMALS;
  if (!decimalsOk) {
    return {
      status: 400,
      body: {
        success: false,
        error: "INVALID_DECIMAL_PRECISION",
        message: `Amount cannot have more than ${MAX_DECIMALS} decimal places`,
        received: amount,
        maxDecimals: MAX_DECIMALS,
      },
    };
  }

  // 6. amount > MAX_AMOUNT
  if (amount > MAX_AMOUNT) {
    return {
      status: 400,
      body: {
        success: false,
        error: "AMOUNT_EXCEEDS_MAX",
        message: `Single transfer cannot exceed ${MAX_AMOUNT} ${CURRENCY}`,
        received: amount,
        maxAllowed: MAX_AMOUNT,
      },
    };
  }

  return null;
}

// ============================================
//  Target value validator (type / non-empty)
//  يرجع { error } أو { value: trimmed }
// ============================================
function validateTargetValue(value, field) {
  if (value === undefined || value === null) {
    return {
      error: {
        status: 400,
        body: {
          success: false,
          error: "VALIDATION_ERROR",
          message: `'${field}' is required`,
          requiredFields: [field],
        },
      },
    };
  }

  if (typeof value !== "string") {
    return {
      error: {
        status: 400,
        body: {
          success: false,
          error: "INVALID_TYPE",
          message: `'${field}' must be a string`,
          received: { value, type: typeof value },
        },
      },
    };
  }

  const trimmed = value.trim();
  if (trimmed === "") {
    return {
      error: {
        status: 400,
        body: {
          success: false,
          error: "VALIDATION_ERROR",
          message: `'${field}' cannot be empty`,
          requiredFields: [field],
        },
      },
    };
  }

  return { value: trimmed };
}

// ============================================
//  Target user lookup (by username OR phone)
//  يرجع { error } أو { user }
//  opts: { field, notFoundError, selfError, selfMessage, deactivatedError }
// ============================================
async function lookupTarget(trimmedValue, actor, opts) {
  // phone regex first; otherwise username
  const query = /^07\d{8}$/.test(trimmedValue)
    ? { phone: trimmedValue }
    : { username: trimmedValue };

  const target = await User.findOne(query);

  if (!target) {
    return {
      error: {
        status: 404,
        body: {
          success: false,
          error: opts.notFoundError,
          message: `User '${trimmedValue}' not found`,
        },
      },
    };
  }

  if (target._id.equals(actor._id)) {
    return {
      error: {
        status: 400,
        body: {
          success: false,
          error: opts.selfError,
          message: opts.selfMessage,
        },
      },
    };
  }

  if (target.status !== "active") {
    return {
      error: {
        status: 400,
        body: {
          success: false,
          error: opts.deactivatedError,
          message: `Account '${trimmedValue}' is deactivated`,
        },
      },
    };
  }

  return { user: target };
}

// ============================================
//  Optional note / reference validators
// ============================================
function validateOptionalText(value, field, maxLength, tooLongError, badCharsError) {
  if (value === undefined || value === null) {
    return null; // optional
  }

  if (typeof value !== "string") {
    return {
      status: 400,
      body: {
        success: false,
        error: "INVALID_TYPE",
        message: `'${field}' must be a string`,
        received: { type: typeof value },
      },
    };
  }

  if (value.trim().length > maxLength) {
    return {
      status: 400,
      body: {
        success: false,
        error: tooLongError,
        message: `'${field}' cannot exceed ${maxLength} characters`,
        maxLength,
      },
    };
  }

  // Note: '<' / '>' are allowed — the XML bridge (Phase 7A) escapes them safely
  // via utils/xmlHelper, and they are stored as plain text in MongoDB.
  void badCharsError;

  return null;
}

function validateNote(note) {
  return validateOptionalText(
    note,
    "note",
    MAX_NOTE_LENGTH,
    "NOTE_TOO_LONG",
    "INVALID_NOTE_CHARACTERS"
  );
}

function validateReference(reference) {
  return validateOptionalText(
    reference,
    "reference",
    MAX_REFERENCE_LENGTH,
    "REFERENCE_TOO_LONG",
    "INVALID_REFERENCE_CHARACTERS"
  );
}

// ============================================
//  Daily Limits Validator (reusable Phase 1 & 2)
// ============================================
async function checkDailyLimits(user, amount) {
  const startOfUtcDay = new Date();
  startOfUtcDay.setUTCHours(0, 0, 0, 0);

  const txToday = await Transaction.find({
    fromUserId: user._id,
    status: "completed",
    createdAt: { $gte: startOfUtcDay },
  });

  const count = txToday.length;

  if (count >= DAILY_TX_COUNT_LIMIT) {
    return {
      status: 400,
      body: {
        success: false,
        error: "DAILY_TX_COUNT_EXCEEDED",
        message: "Daily outgoing transaction count limit exceeded",
        dailyCountUsed: count,
        dailyCountMax: DAILY_TX_COUNT_LIMIT,
        remainingCount: 0,
      },
    };
  }

  const dailyUsed = round2(txToday.reduce((sum, t) => sum + t.amount, 0));

  if (round2(dailyUsed + amount) > DAILY_OUTGOING_LIMIT) {
    return {
      status: 400,
      body: {
        success: false,
        error: "DAILY_LIMIT_EXCEEDED",
        message: "Daily outgoing amount limit exceeded",
        dailyUsed,
        requestedAmount: amount,
        dailyMax: DAILY_OUTGOING_LIMIT,
        remaining: round2(DAILY_OUTGOING_LIMIT - dailyUsed),
      },
    };
  }

  return null;
}

// ============================================
//  Idempotency helpers
// ============================================
function validateIdempotencyKey(key) {
  if (key === undefined) {
    return null; // optional header
  }

  if (typeof key !== "string" || key.trim() === "" || key.length > 100) {
    return {
      status: 400,
      body: {
        success: false,
        error: "INVALID_IDEMPOTENCY_KEY",
        message: "Idempotency-Key must be a non-empty string up to 100 characters",
      },
    };
  }

  return null;
}

function hashPayload(action, target, amount, note, reference) {
  const raw = `${action}|${target}|${amount}|${note || ""}|${reference || ""}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

module.exports = {
  requireActiveUser,
  validateAmount,
  validateTargetValue,
  lookupTarget,
  validateNote,
  validateReference,
  checkDailyLimits,
  validateIdempotencyKey,
  hashPayload,
};
