// ============================================
//  USER MODEL - Mongoose Schema
// ============================================

const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
  username: { type: String, unique: true },
  password: { type: String },
  name: { type: String },
  phone: { type: String, unique: true },
  email: { type: String },
  balance: {
    type: Number,
    default: 0,
    min: [0, "Balance cannot be negative"],
    max: [5000, "Balance cannot exceed maximum wallet limit"],
  },
  currency: { type: String, default: "JOD" },
  status: { type: String, default: "active" },
});

module.exports = mongoose.model("User", userSchema);
