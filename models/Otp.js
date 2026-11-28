// ============================================
//  OTP MODEL - dynamic one-time passcodes
// ============================================

const mongoose = require("mongoose");

const otpSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  username: { type: String, required: true, index: true },
  phone: { type: String, required: true },
  code: { type: String, required: true }, // 5 digits
  status: { type: String, enum: ["active", "used", "superseded", "locked"], default: "active" },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("Otp", otpSchema);
