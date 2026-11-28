// ============================================
//  MONEY REQUEST MODEL - Mongoose Schema
//  (جاهز للـ Phase 2 - Request Money)
// ============================================

const mongoose = require("mongoose");

const moneyRequestSchema = new mongoose.Schema({
  requestId: { type: String, unique: true },
  requesterId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  requesterUsername: { type: String },
  payerId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  payerUsername: { type: String },
  amount: { type: Number },
  currency: { type: String, default: "JOD" },
  note: { type: String },
  reference: { type: String },
  status: {
    type: String,
    enum: ["pending", "processing", "paid", "rejected", "cancelled", "expired"],
    default: "pending",
  },
  expiresAt: { type: Date },
  transactionId: { type: String },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("MoneyRequest", moneyRequestSchema);
