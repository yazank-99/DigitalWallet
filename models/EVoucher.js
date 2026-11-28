// ============================================
//  E-VOUCHER MODEL (catalog item)
// ============================================

const mongoose = require("mongoose");

const eVoucherSchema = new mongoose.Schema(
  {
    voucherId: { type: String, unique: true, required: true },
    name: { type: String, required: true },
    category: { type: String, required: true, lowercase: true },
    product: { type: String, required: true },
    price: { type: Number, required: true },
    currency: { type: String, default: "JOD" },
    stock: { type: Number, required: true, default: 0 },
    isActive: { type: Boolean, default: true }, // admin enable/disable switch
    imageUrl: { type: String, default: null }, // external URL only (no local files)
  },
  { timestamps: true }
);

module.exports = mongoose.model("EVoucher", eVoucherSchema);
