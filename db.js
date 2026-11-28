// ============================================
//  DATABASE CONNECTION - MongoDB Atlas
//  الاتصال بقاعدة البيانات عبر Mongoose
// ============================================

const mongoose = require("mongoose");

async function connectDB() {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log("  MongoDB connected successfully");
  } catch (err) {
    console.error("  MongoDB connection failed:", err.message);
    process.exit(1);
  }
}

connectDB();

module.exports = mongoose;
