// ============================================
//  E-VOUCHER SERVICE — single source of truth
//  Used by Port 4000 XML endpoints (Phase 9A) and Port 3000 admin (Phase 9B).
//  Each fn returns { statusCode, body } where body is
//  { success:true, data } or { success:false, error, message, details? }.
// ============================================

const crypto = require("crypto");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const EVoucher = require("../models/EVoucher");
const EVoucherPurchase = require("../models/EVoucherPurchase");
const { CURRENCY, round2 } = require("../config/financialRules");
const { validateIdempotencyKey, checkDailyLimits } = require("../utils/validators");

const err = (statusCode, error, message, details) => ({
  statusCode,
  body: details ? { success: false, error, message, details } : { success: false, error, message },
});

// ---- masked user view ----
function formatUserVoucher(v) {
  const masked = !v.isActive || v.stock <= 0;
  return {
    voucherId: v.voucherId,
    name: v.name,
    category: v.category,
    product: v.product,
    price: round2(v.price),
    currency: v.currency || CURRENCY,
    stock: masked ? 0 : v.stock,
    inStock: !masked,
    status: masked ? "out_of_stock" : "in_stock",
    imageUrl: v.imageUrl || null,
  };
}

// ---- admin view (real values) ----
function formatAdminVoucher(v) {
  return {
    voucherId: v.voucherId,
    name: v.name,
    category: v.category,
    product: v.product,
    price: round2(v.price),
    currency: v.currency || CURRENCY,
    stock: v.stock,
    isActive: v.isActive,
    adminStatus: !v.isActive ? "disabled" : v.stock > 0 ? "in_stock" : "out_of_stock",
    imageUrl: v.imageUrl || null,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}

// ---- image URL validation (external http(s) URLs only) ----
function validateImageUrl(imageUrl) {
  if (imageUrl === undefined || imageUrl === null) return { value: null };
  if (typeof imageUrl !== "string") return { error: err(400, "VALIDATION_ERROR", "imageUrl must be a valid http(s) URL") };
  const trimmed = imageUrl.trim();
  if (trimmed === "") return { value: null };
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { error: err(400, "VALIDATION_ERROR", "imageUrl must be a valid http(s) URL") };
    }
  } catch (e) {
    return { error: err(400, "VALIDATION_ERROR", "imageUrl must be a valid http(s) URL") };
  }
  return { value: trimmed };
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---- promo resolution (promo code only, no fees) ----
function resolvePromo(promoCode, price) {
  if (promoCode === undefined || promoCode === null) {
    return { ok: true, promoCode: null, discountPercent: 0, discountAmount: 0, finalPrice: round2(price) };
  }
  if (typeof promoCode !== "string") {
    return { error: err(400, "INVALID_PROMO_CODE", "Invalid promo code. Use SUPPORT1 to SUPPORT50") };
  }
  const trimmed = promoCode.trim();
  if (trimmed === "") {
    return { ok: true, promoCode: null, discountPercent: 0, discountAmount: 0, finalPrice: round2(price) };
  }
  const m = trimmed.match(/^SUPPORT\s?(\d+)$/i);
  if (!m) {
    return { error: err(400, "INVALID_PROMO_CODE", "Invalid promo code. Use SUPPORT1 to SUPPORT50") };
  }
  const percent = parseInt(m[1], 10);
  if (percent > 50) {
    return { error: err(400, "PROMO_DISCOUNT_EXCEEDED", "Promo code discount cannot exceed 50%") };
  }
  if (percent <= 0) {
    return { error: err(400, "INVALID_PROMO_CODE", "Invalid promo code. Use SUPPORT1 to SUPPORT50") };
  }
  const discountAmount = round2(price * (percent / 100));
  const finalPrice = round2(price - discountAmount);
  return { ok: true, promoCode: "SUPPORT" + percent, discountPercent: percent, discountAmount, finalPrice };
}

// ---- list (user, masked) ----
async function listVouchers(filter) {
  filter = filter || {};
  const and = [];
  if (filter.category) and.push({ category: { $regex: `^${escapeRegex(String(filter.category).trim())}$`, $options: "i" } });
  if (filter.product) and.push({ product: { $regex: `^${escapeRegex(String(filter.product).trim())}$`, $options: "i" } });
  if (filter.search) {
    and.push({ $or: [{ name: { $regex: filter.search, $options: "i" } }, { product: { $regex: filter.search, $options: "i" } }] });
  }
  if (filter.status === "out_of_stock") {
    and.push({ $or: [{ isActive: false }, { stock: { $lte: 0 } }] });
  } else if (filter.status === "in_stock") {
    and.push({ isActive: true });
    and.push({ stock: { $gt: 0 } });
  }
  const query = and.length ? { $and: and } : {};
  const docs = await EVoucher.find(query).sort({ price: 1 });
  return { statusCode: 200, body: { success: true, data: { vouchers: docs.map(formatUserVoucher) } } };
}

// ---- get one (user, masked) ----
async function getVoucher(voucherId) {
  const v = await EVoucher.findOne({ voucherId });
  if (!v) return err(404, "VOUCHER_NOT_FOUND", "E-voucher not found");
  return { statusCode: 200, body: { success: true, data: { voucher: formatUserVoucher(v) } } };
}

const PIN_PREFIX = {
  "PUBG": "PUBG",
  "Free Fire": "FF",
  "PlayStation": "PSN",
  "Roblox": "RBLX",
  "iTunes": "ITUN",
  "Google Play": "GPLY",
  "Netflix": "NFLX",
  "Shahid": "SHHD",
};
function genPin(product) {
  const prefix = PIN_PREFIX[product] || (String(product).replace(/[^A-Za-z]/g, "").slice(0, 4).toUpperCase() || "EVC");
  const g = () => String(Math.floor(1000 + Math.random() * 9000));
  return `${prefix}-${g()}-${g()}-${g()}`;
}
function genSerial() {
  return "SN-2026-" + crypto.randomBytes(4).toString("hex").toUpperCase();
}

// ---- purchase (buys exactly 1) ----
async function purchaseVoucher({ senderUser, voucherId, promoCode, idempotencyKey }) {
  const idemErr = validateIdempotencyKey(idempotencyKey);
  if (idemErr) return { statusCode: idemErr.status, body: idemErr.body };

  const voucher = await EVoucher.findOne({ voucherId });
  if (!voucher) return err(404, "VOUCHER_NOT_FOUND", "E-voucher not found");

  const promo = resolvePromo(promoCode, voucher.price);
  if (promo.error) return promo.error;

  const payloadHash = crypto
    .createHash("sha256")
    .update(JSON.stringify({ voucherId, promoCode: promo.promoCode || null }))
    .digest("hex");

  // idempotency replay / conflict
  if (idempotencyKey) {
    const existing = await EVoucherPurchase.findOne({ userId: senderUser._id, idempotencyKey });
    if (existing) {
      if (existing.payloadHash === payloadHash) {
        const tx = await Transaction.findOne({ transactionId: existing.transactionId });
        return {
          statusCode: 200,
          body: { success: true, idempotentReplay: true, data: purchaseData(existing, tx ? tx.senderBalanceBefore : null, tx ? tx.senderBalanceAfter : null) },
        };
      }
      return err(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key has already been used with a different request payload");
    }
  }

  // stock / disabled masking
  if (!voucher.isActive || voucher.stock <= 0) {
    return err(409, "OUT_OF_STOCK", "This e-voucher is currently out of stock");
  }

  // daily limits (count this purchase against finalPrice)
  const dailyErr = await checkDailyLimits(senderUser, promo.finalPrice);
  if (dailyErr) return { statusCode: dailyErr.status, body: dailyErr.body };

  // balance check
  const balanceBefore = round2(senderUser.balance);
  if (balanceBefore < promo.finalPrice) {
    return err(400, "INSUFFICIENT_BALANCE", "Insufficient balance", { required: promo.finalPrice, available: balanceBefore });
  }

  // --- execute with rollback ---
  const debited = await User.findOneAndUpdate(
    { _id: senderUser._id, status: "active", balance: { $gte: promo.finalPrice } },
    { $inc: { balance: -promo.finalPrice } },
    { new: true }
  );
  if (!debited) return err(400, "INSUFFICIENT_BALANCE", "Insufficient balance", { required: promo.finalPrice, available: balanceBefore });
  const balanceAfter = round2(debited.balance);

  const stocked = await EVoucher.findOneAndUpdate(
    { voucherId, isActive: true, stock: { $gt: 0 } },
    { $inc: { stock: -1 } },
    { new: true }
  );
  if (!stocked) {
    await User.findByIdAndUpdate(senderUser._id, { $inc: { balance: promo.finalPrice } });
    return err(409, "OUT_OF_STOCK", "This e-voucher is currently out of stock");
  }

  const transactionId = crypto.randomUUID();
  const purchaseId = crypto.randomUUID();
  const pinCode = genPin(voucher.product);
  const serialNumber = genSerial();
  const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

  try {
    await Transaction.create({
      transactionId,
      type: "evoucher_purchase",
      fromUserId: senderUser._id,
      fromUsername: senderUser.username,
      toUsername: voucher.product,
      amount: promo.finalPrice,
      currency: CURRENCY,
      senderBalanceBefore: balanceBefore,
      senderBalanceAfter: balanceAfter,
      status: "completed",
      note: "E-Voucher: " + voucher.name,
      reference: purchaseId,
    });

    const purchaseDoc = await EVoucherPurchase.create({
      purchaseId,
      userId: senderUser._id,
      username: senderUser.username,
      voucherId: voucher.voucherId,
      voucherName: voucher.name,
      category: voucher.category,
      product: voucher.product,
      originalPrice: round2(voucher.price),
      promoCode: promo.promoCode,
      discountPercent: promo.discountPercent,
      discountAmount: promo.discountAmount,
      finalPrice: promo.finalPrice,
      currency: CURRENCY,
      imageUrl: voucher.imageUrl || null,
      pinCode,
      serialNumber,
      expiresAt,
      transactionId,
      idempotencyKey: idempotencyKey || null,
      payloadHash: idempotencyKey ? payloadHash : null,
    });

    return { statusCode: 201, body: { success: true, idempotentReplay: false, data: purchaseData(purchaseDoc, balanceBefore, balanceAfter) } };
  } catch (e) {
    // rollback balance + stock
    await User.findByIdAndUpdate(senderUser._id, { $inc: { balance: promo.finalPrice } });
    await EVoucher.findOneAndUpdate({ voucherId }, { $inc: { stock: 1 } });
    return err(500, "PURCHASE_FAILED", "Could not complete the purchase; your balance was not charged");
  }
}

function purchaseData(p, balanceBefore, balanceAfter) {
  return {
    purchaseId: p.purchaseId,
    voucherId: p.voucherId,
    voucherName: p.voucherName,
    category: p.category,
    product: p.product,
    originalPrice: round2(p.originalPrice),
    promoCode: p.promoCode !== undefined ? p.promoCode : null,
    discountPercent: p.discountPercent,
    discountAmount: round2(p.discountAmount),
    finalPrice: round2(p.finalPrice),
    currency: p.currency || CURRENCY,
    imageUrl: p.imageUrl || null,
    pinCode: p.pinCode,
    serialNumber: p.serialNumber,
    expiresAt: p.expiresAt,
    transactionId: p.transactionId,
    balanceBefore: balanceBefore !== null && balanceBefore !== undefined ? round2(balanceBefore) : null,
    balanceAfter: balanceAfter !== null && balanceAfter !== undefined ? round2(balanceAfter) : null,
    createdAt: p.createdAt,
  };
}

// ---- my vouchers ----
async function listUserPurchases(userId) {
  const docs = await EVoucherPurchase.find({ userId }).sort({ createdAt: -1 });
  return { statusCode: 200, body: { success: true, data: { purchases: docs.map((p) => purchaseData(p)) } } };
}

async function getUserPurchase(userId, purchaseId) {
  const p = await EVoucherPurchase.findOne({ purchaseId });
  if (!p) return err(404, "PURCHASE_NOT_FOUND", "Purchase not found");
  if (!p.userId.equals(userId)) return err(403, "FORBIDDEN", "You are not allowed to view this purchase");
  const tx = await Transaction.findOne({ transactionId: p.transactionId });
  return {
    statusCode: 200,
    body: { success: true, data: { purchase: purchaseData(p, tx ? tx.senderBalanceBefore : null, tx ? tx.senderBalanceAfter : null) } },
  };
}

// ============================================
//  ADMIN helpers (used by Phase 9B)
// ============================================
function validatePrice(price) {
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    return err(400, "VALIDATION_ERROR", "'price' must be a positive number");
  }
  const parts = String(price).split(".");
  if (parts[1] && parts[1].length > 2) {
    return err(400, "VALIDATION_ERROR", "'price' can have at most 2 decimal places");
  }
  return null;
}

async function createVoucher({ voucherId, name, category, product, price, stock, isActive, imageUrl }) {
  for (const [k, val] of [["voucherId", voucherId], ["name", name], ["category", category], ["product", product]]) {
    if (typeof val !== "string" || val.trim() === "") return err(400, "VALIDATION_ERROR", `'${k}' is required`);
  }
  const priceErr = validatePrice(price);
  if (priceErr) return priceErr;
  if (!Number.isInteger(stock) || stock < 0) return err(400, "VALIDATION_ERROR", "'stock' must be an integer >= 0");
  if (isActive !== undefined && typeof isActive !== "boolean") return err(400, "VALIDATION_ERROR", "'isActive' must be a boolean");
  const img = validateImageUrl(imageUrl);
  if (img.error) return img.error;
  const exists = await EVoucher.findOne({ voucherId });
  if (exists) return err(409, "DUPLICATE_VOUCHER", `Voucher '${voucherId}' already exists`);
  const doc = await EVoucher.create({
    voucherId: voucherId.trim(),
    name: name.trim(),
    category: category.trim().toLowerCase(),
    product: product.trim(),
    price: round2(price),
    stock,
    isActive: isActive === undefined ? true : isActive,
    imageUrl: img.value,
  });
  return { statusCode: 201, body: { success: true, data: formatAdminVoucher(doc) } };
}

async function updateVoucherStock(voucherId, stock) {
  if (!Number.isInteger(stock) || stock < 0) return err(400, "VALIDATION_ERROR", "'stock' must be an integer >= 0");
  const v = await EVoucher.findOneAndUpdate({ voucherId }, { $set: { stock } }, { new: true });
  if (!v) return err(404, "VOUCHER_NOT_FOUND", "E-voucher not found");
  return { statusCode: 200, body: { success: true, data: formatAdminVoucher(v) } };
}

// Accepts { stock } (absolute) OR { add } (delta; result must be >= 0)
async function changeStock(voucherId, { stock, add }) {
  const v = await EVoucher.findOne({ voucherId });
  if (!v) return err(404, "VOUCHER_NOT_FOUND", "E-voucher not found");
  let newStock;
  if (stock !== undefined) {
    if (!Number.isInteger(stock) || stock < 0) return err(400, "VALIDATION_ERROR", "'stock' must be an integer >= 0");
    newStock = stock;
  } else if (add !== undefined) {
    if (!Number.isInteger(add)) return err(400, "VALIDATION_ERROR", "'add' must be an integer");
    newStock = v.stock + add;
    if (newStock < 0) return err(400, "VALIDATION_ERROR", "Resulting stock cannot be negative");
  } else {
    return err(400, "VALIDATION_ERROR", "Provide 'stock' (absolute) or 'add' (delta)");
  }
  v.stock = newStock;
  await v.save();
  return { statusCode: 200, body: { success: true, data: formatAdminVoucher(v) } };
}

async function updateVoucher(voucherId, fields) {
  const set = {};
  if (fields.price !== undefined) {
    const priceErr = validatePrice(fields.price);
    if (priceErr) return priceErr;
    set.price = round2(fields.price);
  }
  if (fields.isActive !== undefined) {
    if (typeof fields.isActive !== "boolean") return err(400, "VALIDATION_ERROR", "'isActive' must be a boolean");
    set.isActive = fields.isActive;
  }
  if (fields.stock !== undefined) {
    if (!Number.isInteger(fields.stock) || fields.stock < 0) return err(400, "VALIDATION_ERROR", "'stock' must be an integer >= 0");
    set.stock = fields.stock;
  }
  for (const k of ["name", "category", "product"]) {
    if (fields[k] !== undefined) {
      if (typeof fields[k] !== "string" || fields[k].trim() === "") return err(400, "VALIDATION_ERROR", `'${k}' must be a non-empty string`);
      set[k] = k === "category" ? fields[k].trim().toLowerCase() : fields[k].trim();
    }
  }
  if (fields.imageUrl !== undefined) {
    const img = validateImageUrl(fields.imageUrl);
    if (img.error) return img.error;
    set.imageUrl = img.value;
  }
  if (Object.keys(set).length === 0) return err(400, "VALIDATION_ERROR", "No valid fields to update");
  const v = await EVoucher.findOneAndUpdate({ voucherId }, { $set: set }, { new: true });
  if (!v) return err(404, "VOUCHER_NOT_FOUND", "E-voucher not found");
  return { statusCode: 200, body: { success: true, data: formatAdminVoucher(v) } };
}

async function listAdminVouchers(filter) {
  filter = filter || {};
  const q = {};
  if (filter.category) q.category = String(filter.category).toLowerCase();
  const docs = await EVoucher.find(q).sort({ price: 1 });
  return { statusCode: 200, body: { success: true, data: { vouchers: docs.map(formatAdminVoucher) } } };
}

module.exports = {
  formatUserVoucher,
  formatAdminVoucher,
  resolvePromo,
  listVouchers,
  getVoucher,
  purchaseVoucher,
  listUserPurchases,
  getUserPurchase,
  createVoucher,
  updateVoucherStock,
  changeStock,
  updateVoucher,
  listAdminVouchers,
};
