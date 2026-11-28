// ============================================
//  OTP SERVICE - single source of truth for dynamic OTP lifecycle
//  issueOtp(user) -> { code, expiresAt, expiresInSeconds }
//  verifyOtp(user, code) -> { ok: true } | { error: { status, body } }
// ============================================

const crypto = require("crypto");
const Otp = require("../models/Otp");

const OTP_TTL_SECONDS = Number(process.env.OTP_TTL_SECONDS) || 300; // 5 minutes
const MAX_ATTEMPTS = 5;

const fail = (status, error, message, details) => ({
  error: { status, body: details ? { success: false, error, message, details } : { success: false, error, message } },
});

async function issueOtp(user) {
  // invalidate any currently-active OTP for this user
  await Otp.updateMany({ userId: user._id, status: "active" }, { $set: { status: "superseded" } });
  const code = crypto.randomInt(10000, 100000).toString(); // always 5 digits, never leading 0
  const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000);
  await Otp.create({
    userId: user._id,
    username: user.username,
    phone: user.phone,
    code,
    status: "active",
    attempts: 0,
    expiresAt,
    createdAt: new Date(),
  });
  return { code, expiresAt, expiresInSeconds: OTP_TTL_SECONDS };
}

async function verifyOtp(user, submittedCode) {
  if (typeof submittedCode !== "string" || !/^\d{5}$/.test(submittedCode)) {
    return fail(400, "INVALID_OTP_FORMAT", "OTP must be a 5-digit code");
  }

  const latest = await Otp.findOne({ userId: user._id }).sort({ createdAt: -1 });
  if (!latest) return fail(400, "OTP_INVALID", "No active OTP found. Please request an OTP first");

  // Submitted code matches an older superseded OTP (latest active has a different code)
  if (latest.code !== submittedCode) {
    const superseded = await Otp.findOne({ userId: user._id, status: "superseded", code: submittedCode });
    if (superseded) return fail(400, "OTP_SUPERSEDED", "This OTP has been invalidated by a newer code");
  }

  if (latest.status === "used") return fail(400, "OTP_ALREADY_USED", "This OTP has already been used");
  if (latest.status === "locked") return fail(429, "OTP_MAX_ATTEMPTS_EXCEEDED", "Too many failed attempts. Please request a new OTP");
  if (Date.now() > latest.expiresAt.getTime()) return fail(400, "OTP_EXPIRED", "OTP has expired. Please request a new code");

  if (latest.code !== submittedCode) {
    latest.attempts += 1;
    if (latest.attempts >= MAX_ATTEMPTS) {
      latest.status = "locked";
      await latest.save();
      return fail(429, "OTP_MAX_ATTEMPTS_EXCEEDED", "Too many failed attempts. Please request a new OTP");
    }
    await latest.save();
    return fail(400, "OTP_INVALID", "Invalid OTP code", { remainingAttempts: MAX_ATTEMPTS - latest.attempts });
  }

  latest.status = "used";
  await latest.save();
  return { ok: true };
}

module.exports = { issueOtp, verifyOtp, OTP_TTL_SECONDS };
