// ============================================
//  E-VOUCHER PURCHASE MODEL (issued voucher / receipt)
// ============================================

const mongoose = require("mongoose");

const eVoucherPurchaseSchema = new mongoose.Schema({
  purchaseId: { type: String, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  username: { type: String, required: true },
  voucherId: { type: String, required: true },
  voucherName: { type: String, required: true },
  category: { type: String, required: true },
  product: { type: String, required: true },
  originalPrice: { type: Number, required: true },
  promoCode: { type: String, default: null },
  discountPercent: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  finalPrice: { type: Number, required: true }, // NO service fees
  currency: { type: String, default: "JOD" },
  imageUrl: { type: String, default: null }, // snapshot of voucher image at purchase time
  pinCode: { type: String, required: true },
  serialNumber: { type: String, required: true },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 365 * 24 * 60 * 60 * 1000) },
  transactionId: { type: String, required: true },
  idempotencyKey: { type: String, default: null },
  payloadHash: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
});

// Partial unique index: only when idempotencyKey is a real string
eVoucherPurchaseSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } }
);

module.exports = mongoose.model("EVoucherPurchase", eVoucherPurchaseSchema);
