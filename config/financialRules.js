// ============================================
//  FINANCIAL RULES & CONSTANTS
//  مصدر واحد لكل قواعد المال في النظام
// ============================================

// Round any monetary value to 2 decimals (floating-point safety)
const round2 = (val) => Math.round(val * 100) / 100;

module.exports = {
  round2,

  CURRENCY: "JOD",

  // Per-transfer amount bounds
  MIN_AMOUNT: 0.01,
  MAX_AMOUNT: 500,
  MAX_DECIMALS: 2, // valid: 10, 10.5, 10.25 | invalid: 10.123

  // Wallet balance bounds
  MAX_WALLET_BALANCE: 5000, // no wallet may exceed 5000.00 JOD
  MIN_WALLET_BALANCE: 0, // 0.00 allowed; negative (< 0) strictly forbidden

  // Daily limits (reset at 00:00 UTC)
  DAILY_OUTGOING_LIMIT: 1000, // JOD per user per day
  DAILY_TX_COUNT_LIMIT: 10, // outgoing transactions per user per day

  // Optional text fields
  MAX_NOTE_LENGTH: 200,
  MAX_REFERENCE_LENGTH: 64,

  // Money requests (Phase 2)
  MAX_PENDING_REQUESTS: 5,
  DEFAULT_REQUEST_EXPIRY_SECONDS: 86400, // 24 hours
  MIN_REQUEST_EXPIRY_SECONDS: 5,
  MAX_REQUEST_EXPIRY_SECONDS: 86400,
};
