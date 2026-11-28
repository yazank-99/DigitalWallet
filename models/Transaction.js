// ============================================
//  TRANSACTION MODEL - Mongoose Schema
//  سجل كل عملية مالية مكتملة
// ============================================

const mongoose = require("mongoose");

const transactionSchema = new mongoose.Schema({
  transactionId: { type: String, unique: true },
  type: { type: String, enum: ["send", "request_payment", "evoucher_purchase"] },
  fromUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  fromUsername: { type: String },
  toUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  toUsername: { type: String },
  amount: { type: Number },
  currency: { type: String, default: "JOD" },
  senderBalanceBefore: { type: Number },
  senderBalanceAfter: { type: Number },
  receiverBalanceBefore: { type: Number },
  receiverBalanceAfter: { type: Number },
  status: { type: String, default: "completed" },
  note: { type: String },
  reference: { type: String },
  requestId: { type: String },
  idempotencyKey: { type: String },
  payloadHash: { type: String },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("Transaction", transactionSchema);
