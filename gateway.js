// ============================================
//  PUBLIC GATEWAY API - Port 3000
//  JSON - محمي بـ Token
// ============================================

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const cors = require("cors");
const mongoose = require("./db");
const User = require("./models/User");
const serverState = require("./utils/serverState");
const xmlHelper = require("./utils/xmlHelper");
const Transaction = require("./models/Transaction");
const MoneyRequest = require("./models/MoneyRequest");
const evoucherService = require("./services/evoucherService");
const otpService = require("./services/otpService");
const {
  CURRENCY,
  MAX_WALLET_BALANCE,
  round2,
  MAX_PENDING_REQUESTS,
  DEFAULT_REQUEST_EXPIRY_SECONDS,
  MIN_REQUEST_EXPIRY_SECONDS,
  MAX_REQUEST_EXPIRY_SECONDS,
} = require("./config/financialRules");
const {
  requireActiveUser,
  validateAmount,
  validateTargetValue,
  lookupTarget,
  validateNote,
  validateReference,
  checkDailyLimits,
  validateIdempotencyKey,
  hashPayload,
} = require("./utils/validators");

const sessions = {};

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

// Read signing secrets from the environment (.env locally, Render env vars in
// production). The fallbacks are insecure dev-only defaults — never real secrets.
const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-jwt-secret-change-me";
const PUBLIC_TOKEN_SECRET = process.env.PUBLIC_TOKEN_SECRET || "dev-insecure-public-token-secret-change-me";
const GATEWAY_START = Date.now();

// ============================================
//  LIGHTWEIGHT HEALTH CHECK (for Render)
//  Placed before every gate so it always returns 200, even during an
//  admin shutdown — Render uses it only to confirm the process is alive.
// ============================================
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

// ============================================
//  GLOBAL ADMIN SHUTDOWN GATE
//  When an admin shutdown is active, block everything except the admin
//  recovery routes and the health check. Placed before all routes.
// ============================================
app.use((req, res, next) => {
  if (!serverState.isAdminShutDown()) return next();
  const allowed =
    (req.method === "POST" && (req.path === "/admin/shutdown" || req.path === "/admin/restart")) ||
    (req.method === "GET" && req.path === "/admin/users") ||
    (req.method === "GET" && req.path === "/api/server/health");
  if (allowed) return next();
  return res.status(503).json({
    success: false,
    error: "ADMIN_SHUTDOWN",
    message: "All servers are shut down by admin. Send POST /admin/restart with admin credentials to recover.",
    scope: "global",
    dbConnectedBit: 0,
    dbDisconnectedBit: 1,
  });
});

// Guard for database-dependent routes: clean 503 instead of a mongoose timeout
function requireDbConnected(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      error: "DATABASE_DISCONNECTED",
      message: "Database is disconnected",
      dbConnectedBit: 0,
      dbDisconnectedBit: 1,
    });
  }
  next();
}

// Per-user shutdown gate (applied after verifyBearerToken on account & money routes)
function checkUserShutdown(req, res, next) {
  if (serverState.getUserShutDownById(req.user.userId)) {
    return res.status(503).json({
      success: false,
      error: "USER_SERVER_SHUTDOWN",
      message: "Your server session is shut down. Send POST /api/server/restart to recover.",
      scope: "user-only",
      dbConnectedBit: 0,
      dbDisconnectedBit: 1,
      hint: "Only YOUR user is blocked across the training ports. Other users are unaffected.",
    });
  }
  next();
}

// Admin credentials gate (never via URL query params)
function verifyAdmin(req, res, next) {
  let username;
  let password;
  if (req.method === "GET") {
    username = req.headers["x-admin-username"];
    password = req.headers["x-admin-password"];
  } else {
    username = (req.body && req.body.username) || req.headers["x-admin-username"];
    password = (req.body && req.body.password) || req.headers["x-admin-password"];
  }
  if (!username || !password) {
    return res.status(401).json({
      success: false,
      error: "ADMIN_CREDENTIALS_REQUIRED",
      message: "Admin credentials are required (request body or X-Admin-Username / X-Admin-Password headers)",
    });
  }
  if (username !== process.env.ADMIN_USERNAME || password !== process.env.ADMIN_PASSWORD) {
    return res.status(403).json({
      success: false,
      error: "INVALID_ADMIN_CREDENTIALS",
      message: "Invalid admin credentials",
    });
  }
  next();
}

// ============================================
//  VALIDATION HELPER
//  يفحص الحقول المطلوبة ويرجع تفاصيل الناقص
// ============================================
function validateRequired(body, requiredFields) {
  const missing = [];
  const received = {};
  const errors = [];

  for (const field of requiredFields) {
    const value = body?.[field.name];

    if (value === undefined || value === null || value === "") {
      missing.push(field.name);
      errors.push({
        field: field.name,
        type: field.type,
        message: `'${field.name}' is required (${field.description})`,
      });
    } else {
      // Type validation
      if (field.type === "string" && typeof value !== "string") {
        errors.push({
          field: field.name,
          type: field.type,
          message: `'${field.name}' must be a string, received ${typeof value}`,
        });
      } else if (field.type === "number" && typeof value !== "number") {
        errors.push({
          field: field.name,
          type: field.type,
          message: `'${field.name}' must be a number, received ${typeof value}`,
        });
      } else {
        received[field.name] = value;
      }
    }
  }

  return {
    valid: errors.length === 0,
    missing,
    received,
    errors,
  };
}

// ============================================
//  MIDDLEWARE - التحقق من التوكنات
// ============================================

// التحقق من Public Token
function verifyPublicToken(req, res, next) {
  const publicToken = req.headers["x-public-token"];

  if (!publicToken) {
    return res.status(401).json({
      success: false,
      error: "MISSING_PUBLIC_TOKEN",
      message: "X-Public-Token header is required",
      hint: "Call POST /api/auth/public-token first to get a public token, then send it in header: X-Public-Token: <your_token>",
    });
  }

  try {
    const decoded = jwt.verify(publicToken, PUBLIC_TOKEN_SECRET);
    req.sessionId = decoded.sessionId;

    if (!sessions[decoded.sessionId]) {
      return res.status(401).json({
        success: false,
        error: "SESSION_EXPIRED",
        message: "Session not found or expired. Please get a new public token",
      });
    }

    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        error: "PUBLIC_TOKEN_EXPIRED",
        message: "Public token has expired (valid for 10 minutes). Get a new one from POST /api/auth/public-token",
      });
    }
    return res.status(401).json({
      success: false,
      error: "INVALID_PUBLIC_TOKEN",
      message: "Public token is malformed or invalid",
    });
  }
}

// التحقق من Bearer Token
function verifyBearerToken(req, res, next) {
  const authHeader = req.headers["authorization"];

  if (!authHeader) {
    return res.status(401).json({
      success: false,
      error: "MISSING_AUTH_HEADER",
      message: "Authorization header is required",
      hint: "Add header: Authorization: Bearer <your_token>",
      requiredFormat: "Bearer eyJhbGciOi...",
    });
  }

  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      error: "INVALID_AUTH_FORMAT",
      message: "Authorization header must start with 'Bearer '",
      received: authHeader.substring(0, 20) + "...",
      requiredFormat: "Bearer <your_token>",
    });
  }

  const token = authHeader.split(" ")[1];

  if (!token || token === "undefined" || token === "null") {
    return res.status(401).json({
      success: false,
      error: "EMPTY_TOKEN",
      message: "Bearer token value is empty or invalid",
      hint: "Login first at POST /api/auth/login to get a bearer token",
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        error: "BEARER_TOKEN_EXPIRED",
        message: "Bearer token has expired (valid for 1 hour). Login again to get a new one",
      });
    }
    return res.status(401).json({
      success: false,
      error: "INVALID_BEARER_TOKEN",
      message: "Bearer token is malformed or invalid",
    });
  }
}

// ============================================
//  MIDDLEWARE - التحقق أن Body يحتوي JSON
// ============================================
function requireJsonBody(req, res, next) {
  if (!req.body || Object.keys(req.body).length === 0) {
    return res.status(400).json({
      success: false,
      error: "EMPTY_BODY",
      message: "Request body is empty. JSON body is required",
      hint: "Make sure Content-Type header is set to 'application/json' and body contains valid JSON",
    });
  }
  next();
}

// ============================================
//  1. POST /api/auth/public-token
//  جلب Public Token - لا يحتاج أي شيء
// ============================================
app.post("/api/auth/public-token", (req, res) => {
  const sessionId = crypto.randomUUID();

  sessions[sessionId] = {
    phone: null,
    otpVerified: false,
    createdAt: new Date(),
  };

  const publicToken = jwt.sign({ sessionId }, PUBLIC_TOKEN_SECRET, {
    expiresIn: "10m",
  });

  res.status(200).json({
    success: true,
    message: "Public token generated successfully",
    data: {
      publicToken,
      expiresIn: "10 minutes",
      usage: "Send this token in header 'X-Public-Token' for OTP and login endpoints",
    },
  });
});

// ============================================
//  2. POST /api/auth/otp/send  (alias: /api/auth/request-otp)
//  Issue a real dynamic 5-digit OTP (5-min TTL) — needs Public Token + phone
// ============================================
const requestOtpHandler = async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "phone", type: "string", description: "User phone number, e.g. '0791234567'" },
  ]);

  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Bad Request - Missing required fields",
      requiredFields: ["phone"],
      missingFields: validation.missing,
      validationErrors: validation.errors,
      example: { phone: "0791234567" },
    });
  }

  const { phone } = req.body;

  // فحص صيغة رقم الهاتف
  if (!/^07\d{8}$/.test(phone)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_PHONE_FORMAT",
      message: "Phone number must be a valid Jordanian number starting with 07 (10 digits)",
      received: phone,
      expectedFormat: "07XXXXXXXX",
      example: "0791234567",
    });
  }

  const user = await User.findOne({ phone });
  if (!user) {
    const allUsers = await User.find();
    return res.status(400).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "No account found with this phone number",
      received: phone,
      availableForDemo: allUsers.map((u) => u.phone),
    });
  }

  sessions[req.sessionId].phone = phone;
  sessions[req.sessionId].otpVerified = false;

  const issued = await otpService.issueOtp(user);
  console.log(`[OTP] Issued for ${user.username}:${issued.code} (expires in ${issued.expiresInSeconds}s)`);

  res.status(200).json({
    success: true,
    message: "OTP sent successfully to " + phone,
    otp: issued.code, // sandbox delivery for QA automation & future UI
    expiresInSeconds: issued.expiresInSeconds,
    expiresAt: issued.expiresAt,
    data: {
      phone,
      expiresIn: "5 minutes",
    },
  });
};
app.post("/api/auth/otp/send", verifyPublicToken, requireDbConnected, requireJsonBody, requestOtpHandler);
app.post("/api/auth/request-otp", verifyPublicToken, requireDbConnected, requireJsonBody, requestOtpHandler);

// ============================================
//  2b. POST /api/auth/resend-otp  (alias: /api/auth/otp/resend)
//  Invalidate the old OTP and issue a brand-new one (fresh 5-min TTL)
// ============================================
const resendOtpHandler = async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "phone", type: "string", description: "User phone number, e.g. '0791234567'" },
  ]);
  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Bad Request - Missing required fields",
      requiredFields: ["phone"],
      missingFields: validation.missing,
      validationErrors: validation.errors,
      example: { phone: "0791234567" },
    });
  }

  const { phone } = req.body;
  if (!/^07\d{8}$/.test(phone)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_PHONE_FORMAT",
      message: "Phone number must be a valid Jordanian number starting with 07 (10 digits)",
      received: phone,
      expectedFormat: "07XXXXXXXX",
      example: "0791234567",
    });
  }

  const user = await User.findOne({ phone });
  if (!user) {
    const allUsers = await User.find();
    return res.status(400).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "No account found with this phone number",
      received: phone,
      availableForDemo: allUsers.map((u) => u.phone),
    });
  }
  if (user.status !== "active") {
    return res.status(403).json({ success: false, error: "ACCOUNT_DEACTIVATED", message: "This account has been deactivated" });
  }
  if (serverState.getUserShutDownById(user._id.toString())) {
    return res.status(503).json({
      success: false,
      error: "USER_SERVER_SHUTDOWN",
      message: "Your server session is shut down. Send POST /api/server/restart to recover.",
      scope: "user-only",
      dbConnectedBit: 0,
      dbDisconnectedBit: 1,
    });
  }

  sessions[req.sessionId].phone = phone;
  sessions[req.sessionId].otpVerified = false;

  const issued = await otpService.issueOtp(user);
  console.log(`[OTP] Resent for ${user.username}:${issued.code} (expires in ${issued.expiresInSeconds}s)`);

  res.status(200).json({
    success: true,
    message: "New OTP sent successfully",
    otp: issued.code,
    expiresInSeconds: issued.expiresInSeconds,
    expiresAt: issued.expiresAt,
    data: { phone, expiresIn: "5 minutes" },
  });
};
app.post("/api/auth/resend-otp", verifyPublicToken, requireDbConnected, requireJsonBody, resendOtpHandler);
app.post("/api/auth/otp/resend", verifyPublicToken, requireDbConnected, requireJsonBody, resendOtpHandler);

// ============================================
//  3. POST /api/auth/otp/verify  (alias: /api/auth/verify-otp)
//  Verify the dynamic OTP against the requesting user only
// ============================================
const verifyOtpHandler = async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "phone", type: "string", description: "Phone number used in OTP send" },
    { name: "otp", type: "string", description: "5-digit OTP code received" },
  ]);

  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Bad Request - Missing required fields",
      requiredFields: ["phone", "otp"],
      missingFields: validation.missing,
      validationErrors: validation.errors,
      example: { phone: "0791234567", otp: "00000" },
    });
  }

  const { phone, otp } = req.body;

  // فحص صيغة الـ OTP
  if (!/^\d{5}$/.test(otp)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_OTP_FORMAT",
      message: "OTP must be exactly 5 digits",
      received: otp,
      expectedFormat: "XXXXX (5 digits)",
    });
  }

  const session = sessions[req.sessionId];

  if (!session.phone) {
    return res.status(400).json({
      success: false,
      error: "OTP_NOT_REQUESTED",
      message: "You must call POST /api/auth/otp/send first before verifying",
    });
  }

  if (session.phone !== phone) {
    return res.status(400).json({
      success: false,
      error: "PHONE_MISMATCH",
      message: "Phone number does not match the one used in OTP send",
      sentTo: session.phone,
      received: phone,
    });
  }

  const user = await User.findOne({ phone: session.phone });
  if (!user) {
    return res.status(400).json({ success: false, error: "USER_NOT_FOUND", message: "No account found with this phone number" });
  }

  // Dynamic OTP verification — strictly scoped to this user
  const result = await otpService.verifyOtp(user, otp);
  if (result.error) return res.status(result.error.status).json(result.error.body);

  sessions[req.sessionId].otpVerified = true;

  res.status(200).json({
    success: true,
    message: "OTP verified successfully",
    data: {
      phone,
      verified: true,
      nextStep: "Now call POST /api/auth/login with username and password",
    },
  });
};
app.post("/api/auth/otp/verify", verifyPublicToken, requireDbConnected, requireJsonBody, verifyOtpHandler);
app.post("/api/auth/verify-otp", verifyPublicToken, requireDbConnected, requireJsonBody, verifyOtpHandler);

// ============================================
//  4. POST /api/auth/login
//  تسجيل دخول
// ============================================
app.post("/api/auth/login", verifyPublicToken, requireDbConnected, requireJsonBody, async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "username", type: "string", description: "Account username" },
    { name: "password", type: "string", description: "Account password" },
  ]);

  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Bad Request - Missing required fields",
      requiredFields: ["username", "password"],
      missingFields: validation.missing,
      validationErrors: validation.errors,
      example: { username: "yazan", password: "pass123" },
    });
  }

  const { username, password } = req.body;

  const session = sessions[req.sessionId];
  if (!session.otpVerified) {
    return res.status(403).json({
      success: false,
      error: "OTP_NOT_VERIFIED",
      message: "You must verify OTP before logging in",
      requiredSteps: [
        "1. POST /api/auth/otp/send",
        "2. POST /api/auth/otp/verify",
        "3. POST /api/auth/login (current step)",
      ],
    });
  }

  const user = await User.findOne({ username, password });
  if (!user) {
    const allUsers = await User.find();
    return res.status(400).json({
      success: false,
      error: "INVALID_CREDENTIALS",
      message: "Username or password is incorrect",
      availableForDemo: allUsers.map((u) => ({
        username: u.username,
        password: u.password,
      })),
    });
  }

  if (user.status !== "active") {
    return res.status(403).json({
      success: false,
      error: "ACCOUNT_DEACTIVATED",
      message: "This account has been deactivated",
      hint: "Restart the server to reset all accounts",
    });
  }

  const bearerToken = jwt.sign(
    { userId: user._id.toString(), username: user.username, phone: user.phone },
    JWT_SECRET,
    { expiresIn: "1h" }
  );

  res.status(200).json({
    success: true,
    message: "Login successful",
    data: {
      bearerToken,
      tokenType: "Bearer",
      expiresIn: "1 hour",
      usage: "Send this token in header: Authorization: Bearer <token>",
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
      },
    },
  });
});

// ============================================
//  5. GET /api/account/profile
//  جلب بيانات الحساب
// ============================================
app.get("/api/account/profile", verifyBearerToken, requireDbConnected, checkUserShutdown, async (req, res) => {
  const user = await User.findById(req.user.userId);

  if (!user) {
    return res.status(404).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "User not found",
    });
  }

  res.status(200).json({
    success: true,
    data: {
      id: user.id,
      name: user.name,
      username: user.username,
      phone: user.phone,
      email: user.email,
      status: user.status,
    },
  });
});

// ============================================
//  6. PUT /api/account/profile
//  تحديث كامل - كل الحقول مطلوبة
// ============================================
app.put("/api/account/profile", verifyBearerToken, requireDbConnected, checkUserShutdown, requireJsonBody, async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "name", type: "string", description: "Full name" },
    { name: "email", type: "string", description: "Email address" },
    { name: "phone", type: "string", description: "Phone number" },
  ]);

  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Bad Request - PUT requires ALL fields. Use PATCH for partial update",
      requiredFields: ["name", "email", "phone"],
      missingFields: validation.missing,
      receivedFields: Object.keys(req.body),
      validationErrors: validation.errors,
      example: {
        name: "Yazan Ghethan",
        email: "yazan@email.com",
        phone: "0791234567",
      },
    });
  }

  const { name, email, phone } = req.body;

  // Email format validation
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_EMAIL_FORMAT",
      message: "Email format is invalid",
      received: email,
      expectedFormat: "user@domain.com",
    });
  }

  const user = await User.findByIdAndUpdate(
    req.user.userId,
    { name, email, phone },
    { new: true }
  );
  if (!user) {
    return res.status(404).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "User not found",
    });
  }

  res.status(200).json({
    success: true,
    message: "Profile updated successfully (full update)",
    data: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
    },
  });
});

// ============================================
//  7. PATCH /api/account/profile
//  تحديث جزئي - حقل واحد على الأقل
// ============================================
app.patch("/api/account/profile", verifyBearerToken, requireDbConnected, checkUserShutdown, requireJsonBody, async (req, res) => {
  const { name, email, phone } = req.body;
  const allowedFields = ["name", "email", "phone"];
  const receivedFields = Object.keys(req.body);
  const unknownFields = receivedFields.filter((f) => !allowedFields.includes(f));

  if (!name && !email && !phone) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Bad Request - At least one valid field is required",
      allowedFields,
      receivedFields,
      unknownFields: unknownFields.length > 0 ? unknownFields : undefined,
      example: { email: "newemail@example.com" },
    });
  }

  // Email format validation (if provided)
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_EMAIL_FORMAT",
      message: "Email format is invalid",
      received: email,
      expectedFormat: "user@domain.com",
    });
  }

  const updateDoc = {};
  const updated = {};
  if (name) { updateDoc.name = name; updated.name = name; }
  if (email) { updateDoc.email = email; updated.email = email; }
  if (phone) { updateDoc.phone = phone; updated.phone = phone; }

  const user = await User.findByIdAndUpdate(req.user.userId, updateDoc, { new: true });
  if (!user) {
    return res.status(404).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "User not found",
    });
  }

  res.status(200).json({
    success: true,
    message: "Profile partially updated",
    data: {
      id: user.id,
      updatedFields: updated,
      unchangedFields: allowedFields.filter((f) => !updated[f]),
    },
  });
});

// ============================================
//  8. DELETE /api/account/deactivate
//  تعطيل الحساب
// ============================================
app.delete("/api/account/deactivate", verifyBearerToken, requireDbConnected, checkUserShutdown, async (req, res) => {
  const user = await User.findById(req.user.userId);

  if (!user) {
    return res.status(404).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "User not found",
    });
  }

  if (user.status === "deactivated") {
    return res.status(400).json({
      success: false,
      error: "ALREADY_DEACTIVATED",
      message: "Account is already deactivated",
      hint: "Restart the server to reset all accounts",
    });
  }

  await User.findByIdAndUpdate(user._id, { status: "deactivated" });
  user.status = "deactivated";

  res.status(200).json({
    success: true,
    message: "Account deactivated successfully",
    data: {
      id: user.id,
      username: user.username,
      status: user.status,
      warning: "You will not be able to login again. Restart server to reset.",
    },
  });
});

// ============================================
//  9. GET /api/account/balance
//  جلب الرصيد
// ============================================
app.get("/api/account/balance", verifyBearerToken, requireDbConnected, checkUserShutdown, async (req, res) => {
  const user = await User.findById(req.user.userId);

  if (!user) {
    return res.status(404).json({
      success: false,
      error: "USER_NOT_FOUND",
      message: "User not found",
    });
  }

  res.status(200).json({
    success: true,
    data: {
      username: user.username,
      balance: user.balance,
      currency: "JOD",
    },
  });
});

// ============================================
//  10. SEND MONEY
//  POST /api/account/transfer  (+ alias POST /api/money/send)
//  Body: { to, amount, note?, reference? }
//  نفس الـ handler للمسارين تماماً
// ============================================
// JSON-to-XML bridge: gateway builds a protected <sendMoneyRequest> XML and
// forwards it to the standalone XML Send Money API on port 4000, then maps the
// XML response back to the EXACT existing JSON response shape and status code.
const sendMoneyHandler = async (req, res) => {
  const { to, amount, note, reference } = req.body;

  // Identity from JWT, with fallback to the DB lookup requireActiveUser performed
  const username = req.user.username || req.activeUser.username;
  const phone = req.user.phone || req.activeUser.phone;
  const name = req.activeUser.name;

  // Pre-validate amount TYPE before serializing to XML (text loses JS types):
  // reject a present-but-non-numeric amount (e.g. "25") with 400 INVALID_TYPE.
  if (amount !== undefined && amount !== null && (typeof amount !== "number" || !Number.isFinite(amount))) {
    return res.status(400).json({
      success: false,
      error: "INVALID_TYPE",
      message: "'amount' must be a finite number, not a string or other type",
      received: { value: amount, type: typeof amount },
      correct: { to: "ahmad", amount: 50 },
      wrong: { to: "ahmad", amount: "50" },
    });
  }

  // Build the escaped <sendMoneyRequest> XML
  const idemKey = req.headers["idempotency-key"];
  const E = xmlHelper.escapeXml;
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<sendMoneyRequest>\n';
  xml += "  <auth>\n";
  xml += `    <username>${E(process.env.XML_API_USERNAME)}</username>\n`;
  xml += `    <password>${E(process.env.XML_API_PASSWORD)}</password>\n`;
  xml += "  </auth>\n";
  xml += "  <actor>\n";
  xml += `    <username>${E(username)}</username>\n`;
  xml += `    <phone>${E(phone)}</phone>\n`;
  if (name !== undefined && name !== null) xml += `    <name>${E(name)}</name>\n`;
  xml += "  </actor>\n";
  xml += "  <transfer>\n";
  if (to !== undefined && to !== null) xml += `    <to>${E(to)}</to>\n`;
  if (typeof amount === "number" && Number.isFinite(amount)) xml += `    <amount>${amount}</amount>\n`;
  if (note !== undefined && note !== null) xml += `    <note>${E(note)}</note>\n`;
  if (reference !== undefined && reference !== null) xml += `    <reference>${E(reference)}</reference>\n`;
  if (idemKey !== undefined && idemKey !== null) xml += `    <idempotencyKey>${E(idemKey)}</idempotencyKey>\n`;
  xml += "  </transfer>\n";
  xml += "</sendMoneyRequest>";

  // Forward to the XML service (port 4000) over real HTTP
  let httpStatus;
  let xmlResp;
  try {
    const target = (process.env.INTERNAL_XML_URL || "http://127.0.0.1:4000") + "/internal/money/send";
    const resp = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/xml" },
      body: xml,
      signal: AbortSignal.timeout(5000),
    });
    httpStatus = resp.status;
    xmlResp = await resp.text();
  } catch (e) {
    return res.status(502).json({
      success: false,
      error: "XML_BRIDGE_UNAVAILABLE",
      message: "Internal XML service is unavailable",
    });
  }

  // Map the XML response back to the exact JSON shape
  if (xmlResp && xmlResp.indexOf("<sendMoneyResponse") !== -1) {
    const dataSection = xmlHelper.extractSection(xmlResp, "data");
    const noteRaw = xmlHelper.extractTag(dataSection, "note");
    const refRaw = xmlHelper.extractTag(dataSection, "reference");
    const idempotentReplay = xmlHelper.extractTag(xmlResp, "idempotentReplay") === "true";

    const body = { success: true, message: xmlHelper.unescapeXml(xmlHelper.extractTag(xmlResp, "message")) };
    if (idempotentReplay) body.idempotentReplay = true;
    body.data = {
      transactionId: xmlHelper.extractTag(dataSection, "transactionId"),
      type: xmlHelper.extractTag(dataSection, "type"),
      from: xmlHelper.unescapeXml(xmlHelper.extractTag(dataSection, "from")),
      to: xmlHelper.unescapeXml(xmlHelper.extractTag(dataSection, "to")),
      amount: Number(xmlHelper.extractTag(dataSection, "amount")),
      currency: xmlHelper.extractTag(dataSection, "currency"),
      note: noteRaw !== null ? xmlHelper.unescapeXml(noteRaw) : null,
      reference: refRaw !== null ? xmlHelper.unescapeXml(refRaw) : null,
      senderNewBalance: Number(xmlHelper.extractTag(dataSection, "senderNewBalance")),
      timestamp: xmlHelper.extractTag(dataSection, "timestamp"),
    };
    return res.status(httpStatus).json(body);
  }

  // Error XML -> reconstruct { success:false, error, message, ...details }
  const code = xmlHelper.extractTag(xmlResp, "code");
  const message = xmlHelper.unescapeXml(xmlHelper.extractTag(xmlResp, "message"));
  const detailsJson = xmlHelper.extractTag(xmlResp, "detailsJson");
  let details = {};
  if (detailsJson) {
    try {
      details = JSON.parse(xmlHelper.unescapeXml(detailsJson));
    } catch (_) {
      details = {};
    }
  }
  return res.status(httpStatus).json({ success: false, error: code, message, ...details });
};

app.post("/api/account/transfer", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, requireJsonBody, sendMoneyHandler);
app.post("/api/money/send", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, requireJsonBody, sendMoneyHandler);

// ============================================
//  REQUEST MONEY (Phase 2)
//  direction: incoming = I'm the PAYER | outgoing = I'm the REQUESTER
// ============================================

// Bulk auto-expire the logged-in user's overdue pending requests
async function autoExpireRequests(user) {
  await MoneyRequest.updateMany(
    {
      status: "pending",
      expiresAt: { $lt: new Date() },
      $or: [{ requesterId: user._id }, { payerId: user._id }],
    },
    { $set: { status: "expired", updatedAt: new Date() } }
  );
}

// Shape a MoneyRequest doc for the response, with direction relative to `user`
function formatRequest(r, user) {
  return {
    requestId: r.requestId,
    direction: r.payerId.equals(user._id) ? "incoming" : "outgoing",
    requester: r.requesterUsername,
    payer: r.payerUsername,
    amount: r.amount,
    currency: r.currency,
    note: r.note !== undefined ? r.note : null,
    reference: r.reference !== undefined ? r.reference : null,
    status: r.status,
    expiresAt: r.expiresAt,
    createdAt: r.createdAt,
  };
}

// ----- 1. POST /api/money/request -----
app.post("/api/money/request", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, requireJsonBody, async (req, res) => {
  const requester = req.activeUser;
  const { from, amount, note, reference, expiresInSeconds } = req.body;

  // amount
  const amountErr = validateAmount(amount);
  if (amountErr) return res.status(amountErr.status).json(amountErr.body);

  // target payer (string + lookup + self + active)
  const fromCheck = validateTargetValue(from, "from");
  if (fromCheck.error) return res.status(fromCheck.error.status).json(fromCheck.error.body);
  const payerRes = await lookupTarget(fromCheck.value, requester, {
    field: "from",
    notFoundError: "PAYER_NOT_FOUND",
    selfError: "SELF_REQUEST",
    selfMessage: "Cannot request money from yourself",
    deactivatedError: "PAYER_DEACTIVATED",
  });
  if (payerRes.error) return res.status(payerRes.error.status).json(payerRes.error.body);
  const payer = payerRes.user;

  // note / reference
  const noteErr = validateNote(note);
  if (noteErr) return res.status(noteErr.status).json(noteErr.body);
  const refErr = validateReference(reference);
  if (refErr) return res.status(refErr.status).json(refErr.body);

  // expiresInSeconds (optional)
  let expirySeconds = DEFAULT_REQUEST_EXPIRY_SECONDS;
  if (expiresInSeconds !== undefined && expiresInSeconds !== null) {
    if (
      !Number.isInteger(expiresInSeconds) ||
      expiresInSeconds < MIN_REQUEST_EXPIRY_SECONDS ||
      expiresInSeconds > MAX_REQUEST_EXPIRY_SECONDS
    ) {
      return res.status(400).json({
        success: false,
        error: "INVALID_EXPIRY",
        message: `'expiresInSeconds' must be an integer between ${MIN_REQUEST_EXPIRY_SECONDS} and ${MAX_REQUEST_EXPIRY_SECONDS}`,
        received: expiresInSeconds,
        minSeconds: MIN_REQUEST_EXPIRY_SECONDS,
        maxSeconds: MAX_REQUEST_EXPIRY_SECONDS,
      });
    }
    expirySeconds = expiresInSeconds;
  }

  // bulk auto-expire, then enforce pending cap on outgoing requests
  await autoExpireRequests(requester);
  const pendingCount = await MoneyRequest.countDocuments({
    requesterId: requester._id,
    status: "pending",
  });
  if (pendingCount >= MAX_PENDING_REQUESTS) {
    return res.status(400).json({
      success: false,
      error: "MAX_PENDING_REQUESTS_EXCEEDED",
      message: "You have reached the maximum number of pending money requests",
      pendingCount,
      maxPending: MAX_PENDING_REQUESTS,
    });
  }

  const amt = round2(amount);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + expirySeconds * 1000);

  const doc = await MoneyRequest.create({
    requestId: crypto.randomUUID(),
    requesterId: requester._id,
    requesterUsername: requester.username,
    payerId: payer._id,
    payerUsername: payer.username,
    amount: amt,
    currency: CURRENCY,
    note: note,
    reference: reference,
    status: "pending",
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });

  res.status(201).json({
    success: true,
    message: "Money request created successfully",
    data: {
      requestId: doc.requestId,
      requester: doc.requesterUsername,
      payer: doc.payerUsername,
      amount: doc.amount,
      currency: doc.currency,
      note: doc.note !== undefined ? doc.note : null,
      reference: doc.reference !== undefined ? doc.reference : null,
      status: doc.status,
      expiresAt: doc.expiresAt,
      createdAt: doc.createdAt,
    },
  });
});

// ----- 2. GET /api/money/requests -----
app.get("/api/money/requests", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const user = req.activeUser;

  const invalidQuery = (param, received) =>
    res.status(400).json({
      success: false,
      error: "INVALID_QUERY_PARAM",
      message: `Invalid value for query param '${param}'`,
      param,
      received,
    });

  // direction
  const direction = req.query.direction === undefined ? "all" : req.query.direction;
  if (!["incoming", "outgoing", "all"].includes(direction)) {
    return invalidQuery("direction", req.query.direction);
  }

  // status
  const status = req.query.status === undefined ? "all" : req.query.status;
  if (!["pending", "paid", "rejected", "cancelled", "expired", "all"].includes(status)) {
    return invalidQuery("status", req.query.status);
  }

  // page
  let page = 1;
  if (req.query.page !== undefined) {
    if (!/^\d+$/.test(req.query.page) || parseInt(req.query.page, 10) < 1) {
      return invalidQuery("page", req.query.page);
    }
    page = parseInt(req.query.page, 10);
  }

  // limit
  let limit = 10;
  if (req.query.limit !== undefined) {
    if (!/^\d+$/.test(req.query.limit)) {
      return invalidQuery("limit", req.query.limit);
    }
    limit = parseInt(req.query.limit, 10);
    if (limit < 1 || limit > 50) {
      return invalidQuery("limit", req.query.limit);
    }
  }

  await autoExpireRequests(user);

  // base filter by direction
  let filter;
  if (direction === "incoming") filter = { payerId: user._id };
  else if (direction === "outgoing") filter = { requesterId: user._id };
  else filter = { $or: [{ requesterId: user._id }, { payerId: user._id }] };

  if (status !== "all") filter.status = status;

  const total = await MoneyRequest.countDocuments(filter);
  const docs = await MoneyRequest.find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  res.status(200).json({
    success: true,
    data: {
      requests: docs.map((r) => formatRequest(r, user)),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    },
  });
});

// ----- 3. GET /api/money/requests/:requestId -----
app.get("/api/money/requests/:requestId", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const user = req.activeUser;
  const r = await MoneyRequest.findOne({ requestId: req.params.requestId });

  if (!r) {
    return res.status(404).json({
      success: false,
      error: "REQUEST_NOT_FOUND",
      message: "Money request not found",
    });
  }

  if (!r.requesterId.equals(user._id) && !r.payerId.equals(user._id)) {
    return res.status(403).json({
      success: false,
      error: "FORBIDDEN",
      message: "You are not allowed to view this money request",
    });
  }

  if (r.status === "pending" && new Date() > r.expiresAt) {
    r.status = "expired";
    r.updatedAt = new Date();
    await r.save();
  }

  res.status(200).json({
    success: true,
    data: formatRequest(r, user),
  });
});

// ----- 4. POST /api/money/requests/:requestId/pay -----
app.post("/api/money/requests/:requestId/pay", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const payer = req.activeUser;
  const { requestId } = req.params;

  // idempotency key format
  const idemKey = req.headers["idempotency-key"];
  const idemErr = validateIdempotencyKey(idemKey);
  if (idemErr) return res.status(idemErr.status).json(idemErr.body);

  const r = await MoneyRequest.findOne({ requestId });
  if (!r) {
    return res.status(404).json({
      success: false,
      error: "REQUEST_NOT_FOUND",
      message: "Money request not found",
    });
  }

  // only the designated payer may pay
  if (!r.payerId.equals(payer._id)) {
    return res.status(403).json({
      success: false,
      error: "FORBIDDEN",
      message: "Only the designated payer can pay this money request",
    });
  }

  // idempotency replay / conflict (checked before status so replays succeed)
  let payloadHash = null;
  if (idemKey) {
    payloadHash = hashPayload("pay", requestId, r.amount, r.note, r.reference);
    const existing = await Transaction.findOne({ fromUserId: payer._id, idempotencyKey: idemKey });
    if (existing) {
      if (existing.payloadHash === payloadHash) {
        return res.status(200).json({
          success: true,
          message: "Money request paid successfully",
          idempotentReplay: true,
          data: {
            requestId: existing.requestId,
            status: "paid",
            transactionId: existing.transactionId,
            from: existing.fromUsername,
            to: existing.toUsername,
            amount: existing.amount,
            currency: existing.currency,
            payerNewBalance: existing.senderBalanceAfter,
            timestamp: existing.createdAt,
          },
        });
      }
      return res.status(409).json({
        success: false,
        error: "IDEMPOTENCY_CONFLICT",
        message: "Idempotency-Key has already been used with a different request payload",
      });
    }
  }

  // expiry
  if (r.status === "pending" && new Date() > r.expiresAt) {
    r.status = "expired";
    r.updatedAt = new Date();
    await r.save();
    return res.status(409).json({
      success: false,
      error: "REQUEST_EXPIRED",
      message: "This money request has expired",
    });
  }

  if (r.status !== "pending") {
    return res.status(409).json({
      success: false,
      error: "INVALID_REQUEST_STATUS",
      message: `Money request cannot be paid because its status is '${r.status}'`,
    });
  }

  // requester must still exist & be active
  const requester = await User.findById(r.requesterId);
  if (!requester || requester.status !== "active") {
    return res.status(400).json({
      success: false,
      error: "RECEIVER_DEACTIVATED",
      message: "The requester account is no longer active",
    });
  }

  const amt = round2(r.amount);

  // daily limits for the payer
  const dailyErr = await checkDailyLimits(payer, amt);
  if (dailyErr) return res.status(dailyErr.status).json(dailyErr.body);

  // pre-checks BEFORE debiting (keep status pending)
  if (payer.balance < amt) {
    return res.status(400).json({
      success: false,
      error: "INSUFFICIENT_BALANCE",
      message: "Insufficient balance",
      currentBalance: round2(payer.balance),
      requestedAmount: amt,
      shortage: round2(amt - payer.balance),
      currency: CURRENCY,
    });
  }
  if (round2(requester.balance + amt) > MAX_WALLET_BALANCE) {
    return res.status(400).json({
      success: false,
      error: "RECEIVER_WALLET_LIMIT_EXCEEDED",
      message: "Requester wallet balance would exceed the maximum allowed limit",
      receiverCurrentBalance: round2(requester.balance),
      requestedAmount: amt,
      maxWalletBalance: MAX_WALLET_BALANCE,
    });
  }

  // race-safe: atomically claim the pending (non-expired) request
  const claimed = await MoneyRequest.findOneAndUpdate(
    { requestId, status: "pending", expiresAt: { $gt: new Date() } },
    { $set: { status: "processing", updatedAt: new Date() } },
    { new: true }
  );
  if (!claimed) {
    return res.status(409).json({
      success: false,
      error: "INVALID_REQUEST_STATUS",
      message: "Money request is no longer payable",
    });
  }

  // atomically debit payer
  const debitedPayer = await User.findOneAndUpdate(
    { _id: payer._id, status: "active", balance: { $gte: amt } },
    { $inc: { balance: -amt } },
    { new: true }
  );
  if (!debitedPayer) {
    await MoneyRequest.findOneAndUpdate(
      { requestId },
      { $set: { status: "pending", updatedAt: new Date() } }
    );
    return res.status(400).json({
      success: false,
      error: "INSUFFICIENT_BALANCE",
      message: "Insufficient balance",
      currentBalance: round2(payer.balance),
      requestedAmount: amt,
      shortage: round2(amt - payer.balance),
      currency: CURRENCY,
    });
  }

  // atomically credit requester
  const creditedRequester = await User.findOneAndUpdate(
    { _id: requester._id, status: "active", balance: { $lte: round2(MAX_WALLET_BALANCE - amt) } },
    { $inc: { balance: amt } },
    { new: true }
  );
  if (!creditedRequester) {
    // refund payer and revert request
    await User.findByIdAndUpdate(payer._id, { $inc: { balance: amt } });
    await MoneyRequest.findOneAndUpdate(
      { requestId },
      { $set: { status: "pending", updatedAt: new Date() } }
    );
    return res.status(400).json({
      success: false,
      error: "RECEIVER_WALLET_LIMIT_EXCEEDED",
      message: "Requester wallet balance would exceed the maximum allowed limit",
      receiverCurrentBalance: round2(requester.balance),
      requestedAmount: amt,
      maxWalletBalance: MAX_WALLET_BALANCE,
    });
  }

  // round stored balances (defensive against float drift)
  const senderBalanceBefore = round2(payer.balance);
  const senderBalanceAfter = round2(debitedPayer.balance);
  const receiverBalanceBefore = round2(requester.balance);
  const receiverBalanceAfter = round2(creditedRequester.balance);
  if (debitedPayer.balance !== senderBalanceAfter) {
    await User.findByIdAndUpdate(payer._id, { balance: senderBalanceAfter });
  }
  if (creditedRequester.balance !== receiverBalanceAfter) {
    await User.findByIdAndUpdate(requester._id, { balance: receiverBalanceAfter });
  }

  // save transaction & mark request paid
  const transactionId = crypto.randomUUID();
  const txDoc = await Transaction.create({
    transactionId,
    type: "request_payment",
    fromUserId: payer._id,
    fromUsername: payer.username,
    toUserId: requester._id,
    toUsername: requester.username,
    amount: amt,
    currency: CURRENCY,
    senderBalanceBefore,
    senderBalanceAfter,
    receiverBalanceBefore,
    receiverBalanceAfter,
    status: "completed",
    note: r.note,
    reference: r.reference,
    requestId,
    idempotencyKey: idemKey,
    payloadHash: payloadHash,
  });

  await MoneyRequest.findOneAndUpdate(
    { requestId },
    { $set: { status: "paid", transactionId, updatedAt: new Date() } }
  );

  res.status(200).json({
    success: true,
    message: "Money request paid successfully",
    data: {
      requestId,
      status: "paid",
      transactionId,
      from: payer.username,
      to: requester.username,
      amount: amt,
      currency: CURRENCY,
      payerNewBalance: senderBalanceAfter,
      timestamp: txDoc.createdAt,
    },
  });
});

// ----- 5. POST /api/money/requests/:requestId/reject -----
app.post("/api/money/requests/:requestId/reject", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const user = req.activeUser;
  const r = await MoneyRequest.findOne({ requestId: req.params.requestId });

  if (!r) {
    return res.status(404).json({
      success: false,
      error: "REQUEST_NOT_FOUND",
      message: "Money request not found",
    });
  }

  if (!r.payerId.equals(user._id)) {
    return res.status(403).json({
      success: false,
      error: "FORBIDDEN",
      message: "Only the designated payer can reject this money request",
    });
  }

  if (r.status === "pending" && new Date() > r.expiresAt) {
    r.status = "expired";
    r.updatedAt = new Date();
    await r.save();
    return res.status(409).json({
      success: false,
      error: "REQUEST_EXPIRED",
      message: "This money request has expired",
    });
  }

  if (r.status !== "pending") {
    return res.status(409).json({
      success: false,
      error: "INVALID_REQUEST_STATUS",
      message: `Money request cannot be rejected because its status is '${r.status}'`,
    });
  }

  r.status = "rejected";
  r.updatedAt = new Date();
  await r.save();

  res.status(200).json({
    success: true,
    message: "Money request rejected",
    data: {
      requestId: r.requestId,
      status: r.status,
      updatedAt: r.updatedAt,
    },
  });
});

// ----- 6. POST /api/money/requests/:requestId/cancel -----
app.post("/api/money/requests/:requestId/cancel", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const user = req.activeUser;
  const r = await MoneyRequest.findOne({ requestId: req.params.requestId });

  if (!r) {
    return res.status(404).json({
      success: false,
      error: "REQUEST_NOT_FOUND",
      message: "Money request not found",
    });
  }

  if (!r.requesterId.equals(user._id)) {
    return res.status(403).json({
      success: false,
      error: "FORBIDDEN",
      message: "Only the requester can cancel this money request",
    });
  }

  if (r.status === "pending" && new Date() > r.expiresAt) {
    r.status = "expired";
    r.updatedAt = new Date();
    await r.save();
    return res.status(409).json({
      success: false,
      error: "REQUEST_EXPIRED",
      message: "This money request has expired",
    });
  }

  if (r.status !== "pending") {
    return res.status(409).json({
      success: false,
      error: "INVALID_REQUEST_STATUS",
      message: `Money request cannot be cancelled because its status is '${r.status}'`,
    });
  }

  r.status = "cancelled";
  r.updatedAt = new Date();
  await r.save();

  res.status(200).json({
    success: true,
    message: "Money request cancelled",
    data: {
      requestId: r.requestId,
      status: r.status,
      updatedAt: r.updatedAt,
    },
  });
});

// ============================================
//  TRANSACTION HISTORY (Phase 3)
//  GET /api/money/transactions
// ============================================

// Shape a Transaction doc for the response, relative to `user`
function formatTransaction(t, user) {
  const outgoing = t.fromUserId.equals(user._id);
  return {
    transactionId: t.transactionId,
    type: t.type,
    direction: outgoing ? "outgoing" : "incoming",
    from: t.fromUsername,
    to: t.toUsername,
    amount: t.amount,
    currency: t.currency,
    note: t.note !== undefined ? t.note : null,
    reference: t.reference !== undefined ? t.reference : null,
    requestId: t.requestId !== undefined ? t.requestId : null,
    balanceBefore: outgoing ? t.senderBalanceBefore : t.receiverBalanceBefore,
    balanceAfter: outgoing ? t.senderBalanceAfter : t.receiverBalanceAfter,
    createdAt: t.createdAt,
  };
}

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_FULL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

app.get("/api/money/transactions", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const user = req.activeUser;

  const invalidQuery = (param, received) =>
    res.status(400).json({
      success: false,
      error: "INVALID_QUERY_PARAM",
      message: `Invalid value for query param '${param}'`,
      param,
      received,
    });

  const invalidDate = (param, received) =>
    res.status(400).json({
      success: false,
      error: "INVALID_DATE_FORMAT",
      message: `'${param}' must be ISO 8601 (YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss.sssZ)`,
      param,
      received,
    });

  // type
  const type = req.query.type === undefined ? "all" : req.query.type;
  if (!["send", "request_payment", "all"].includes(type)) {
    return invalidQuery("type", req.query.type);
  }

  // direction
  const direction = req.query.direction === undefined ? "all" : req.query.direction;
  if (!["incoming", "outgoing", "all"].includes(direction)) {
    return invalidQuery("direction", req.query.direction);
  }

  // reference (exact match, trimmed, max 64)
  let reference;
  if (req.query.reference !== undefined) {
    if (typeof req.query.reference !== "string") {
      return invalidQuery("reference", req.query.reference);
    }
    reference = req.query.reference.trim();
    if (reference.length > 64) {
      return invalidQuery("reference", req.query.reference);
    }
  }

  // fromDate / toDate (ISO 8601)
  let fromDateObj;
  let toDateObj;
  if (req.query.fromDate !== undefined) {
    const v = req.query.fromDate;
    if (!ISO_DATE_ONLY.test(v) && !ISO_FULL.test(v)) return invalidDate("fromDate", v);
    fromDateObj = new Date(ISO_DATE_ONLY.test(v) ? v + "T00:00:00.000Z" : v);
    if (isNaN(fromDateObj.getTime())) return invalidDate("fromDate", v);
  }
  if (req.query.toDate !== undefined) {
    const v = req.query.toDate;
    if (!ISO_DATE_ONLY.test(v) && !ISO_FULL.test(v)) return invalidDate("toDate", v);
    // date-only toDate => end of that UTC day
    toDateObj = new Date(ISO_DATE_ONLY.test(v) ? v + "T23:59:59.999Z" : v);
    if (isNaN(toDateObj.getTime())) return invalidDate("toDate", v);
  }
  if (fromDateObj && toDateObj && fromDateObj > toDateObj) {
    return res.status(400).json({
      success: false,
      error: "INVALID_DATE_RANGE",
      message: "'fromDate' cannot be after 'toDate'",
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
    });
  }

  // page
  let page = 1;
  if (req.query.page !== undefined) {
    if (!/^\d+$/.test(req.query.page) || parseInt(req.query.page, 10) < 1) {
      return invalidQuery("page", req.query.page);
    }
    page = parseInt(req.query.page, 10);
  }

  // limit
  let limit = 10;
  if (req.query.limit !== undefined) {
    if (!/^\d+$/.test(req.query.limit)) return invalidQuery("limit", req.query.limit);
    limit = parseInt(req.query.limit, 10);
    if (limit < 1 || limit > 50) return invalidQuery("limit", req.query.limit);
  }

  // build filter (user must be a party to the transaction)
  let filter;
  if (direction === "incoming") filter = { toUserId: user._id };
  else if (direction === "outgoing") filter = { fromUserId: user._id };
  else filter = { $or: [{ fromUserId: user._id }, { toUserId: user._id }] };

  if (type !== "all") filter.type = type;
  if (reference !== undefined) filter.reference = reference;

  if (fromDateObj || toDateObj) {
    filter.createdAt = {};
    if (fromDateObj) filter.createdAt.$gte = fromDateObj;
    if (toDateObj) filter.createdAt.$lte = toDateObj;
  }

  const total = await Transaction.countDocuments(filter);
  const docs = await Transaction.find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  res.status(200).json({
    success: true,
    data: {
      transactions: docs.map((t) => formatTransaction(t, user)),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    },
  });
});

// ============================================
//  PER-USER OUTAGE SIMULATION (Port 3000)
//  Shuts down ONLY the logged-in user across the 3 training ports.
//  (restart & health bypass checkUserShutdown)
// ============================================
app.post("/api/server/shutdown", verifyBearerToken, requireDbConnected, requireActiveUser, (req, res) => {
  const userId = req.activeUser._id.toString();
  if (serverState.getUserShutDownById(userId)) {
    return res.status(400).json({
      success: false,
      error: "ALREADY_SHUTDOWN",
      message: "Your server session is already shut down",
    });
  }
  serverState.setUserShutDown({
    userId,
    username: req.activeUser.username,
    phone: req.activeUser.phone,
  });
  res.status(200).json({
    success: true,
    message: "Your server session has been shut down",
    scope: "user-only",
    username: req.activeUser.username,
    serverStatus: "shutdown",
    databaseStatus: "simulated disconnect for this user only (real DB stays connected)",
    dbConnectedBit: 0,
    dbDisconnectedBit: 1,
    recovery: "POST /api/server/restart",
  });
});

app.post("/api/server/restart", verifyBearerToken, requireDbConnected, requireActiveUser, (req, res) => {
  const userId = req.activeUser._id.toString();
  if (!serverState.getUserShutDownById(userId)) {
    return res.status(400).json({
      success: false,
      error: "NOT_SHUTDOWN",
      message: "Your server session is not shut down",
    });
  }
  serverState.clearUserShutDown(userId);
  res.status(200).json({
    success: true,
    message: "Your server session has been restarted",
    scope: "user-only",
    username: req.activeUser.username,
    serverStatus: "running",
    dbConnectedBit: 1,
    dbDisconnectedBit: 0,
  });
});

app.get("/api/server/health", (req, res) => {
  const adminDown = serverState.isAdminShutDown();
  const connected = mongoose.connection.readyState === 1;

  // Optionally reflect the caller's own per-user session if a Bearer token is sent
  let mySessionShutdown = false;
  let myDbDisconnectedBit = 0;
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    try {
      const decoded = jwt.verify(authHeader.split(" ")[1], JWT_SECRET);
      if (serverState.getUserShutDownById(decoded.userId)) {
        mySessionShutdown = true;
        myDbDisconnectedBit = 1;
      }
    } catch (_) {
      // ignore invalid token for health
    }
  }

  res.status(adminDown ? 503 : 200).json({
    success: !adminDown,
    data: {
      server: "gateway",
      port: PORT,
      serverStatus: adminDown ? "shutdown (admin)" : "running",
      databaseStatus: connected ? "connected" : "disconnected",
      mongoReadyState: mongoose.connection.readyState,
      dbConnectedBit: connected ? 1 : 0,
      dbDisconnectedBit: connected ? 0 : 1,
      activeUserShutdowns: serverState.getUserShutDownCount(),
      mySessionShutdown,
      myDbDisconnectedBit,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    },
  });
});

// ============================================
//  ADMIN ENDPOINTS (Port 3000) — protected by verifyAdmin
// ============================================
app.post("/admin/shutdown", verifyAdmin, async (req, res) => {
  if (serverState.isAdminShutDown()) {
    return res.status(400).json({
      success: false,
      error: "ALREADY_SHUTDOWN",
      message: "Servers are already shut down by admin",
    });
  }
  serverState.setAdminShutDown();
  try {
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  } catch (e) {
    console.error("[gateway] disconnect error:", e.message);
  }
  res.status(200).json({
    success: true,
    message: "All servers shut down by admin. MongoDB disconnected across processes.",
    scope: "global",
    serverStatus: "shutdown (admin)",
    affectedPorts: [3000, 4000, 5000],
    dbConnectedBit: 0,
    dbDisconnectedBit: 1,
    recovery: "POST /admin/restart",
    ...serverState.getAdminShutDownInfo(),
  });
});

app.post("/admin/restart", verifyAdmin, async (req, res) => {
  if (!serverState.isAdminShutDown()) {
    return res.status(400).json({
      success: false,
      error: "NOT_SHUTDOWN",
      message: "Servers are not shut down by admin",
    });
  }
  try {
    if (mongoose.connection.readyState !== 1) {
      await mongoose.connect(process.env.MONGODB_URI);
    }
  } catch (e) {
    return res.status(503).json({
      success: false,
      error: "DATABASE_RECONNECT_FAILED",
      message: e.message,
      dbConnectedBit: 0,
      dbDisconnectedBit: 1,
    });
  }
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      error: "DATABASE_RECONNECT_FAILED",
      message: "MongoDB did not reach a connected state after reconnect",
      dbConnectedBit: 0,
      dbDisconnectedBit: 1,
    });
  }
  serverState.clearAdminShutDown();
  res.status(200).json({
    success: true,
    message: "All servers restored by admin.",
    scope: "global",
    serverStatus: "running",
    affectedPorts: [3000, 4000, 5000],
    mongoReadyState: mongoose.connection.readyState,
    dbConnectedBit: 1,
    dbDisconnectedBit: 0,
  });
});

app.get("/admin/users", verifyAdmin, async (req, res) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      error: "DATABASE_DISCONNECTED",
      message: "Database is disconnected",
      dbConnectedBit: 0,
      dbDisconnectedBit: 1,
    });
  }
  const users = await User.find().select("_id username name phone email balance currency status");
  res.status(200).json({
    success: true,
    data: { totalUsers: users.length, users },
  });
});

// ============================================
//  E-VOUCHERS (Phase 9B)
//  User routes bridge to Port 4000 XML; admin routes call the service directly.
// ============================================

// Build an e-voucher XML request (auth from .env + actor + inner section)
function evBuildXml(root, req, inner) {
  const E = xmlHelper.escapeXml;
  const username = req.user.username || req.activeUser.username;
  const phone = req.user.phone || req.activeUser.phone;
  const name = req.activeUser.name;
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<${root}>\n`;
  xml += "  <auth>\n";
  xml += `    <username>${E(process.env.XML_API_USERNAME)}</username>\n`;
  xml += `    <password>${E(process.env.XML_API_PASSWORD)}</password>\n`;
  xml += "  </auth>\n";
  xml += "  <actor>\n";
  xml += `    <username>${E(username)}</username>\n`;
  xml += `    <phone>${E(phone)}</phone>\n`;
  if (name !== undefined && name !== null) xml += `    <name>${E(name)}</name>\n`;
  xml += "  </actor>\n";
  xml += inner || "";
  xml += `</${root}>`;
  return xml;
}

async function evCall(path, xml) {
  const target = (process.env.INTERNAL_XML_URL || "http://127.0.0.1:4000") + path;
  const resp = await fetch(target, {
    method: "POST",
    headers: { "Content-Type": "application/xml" },
    body: xml,
    signal: AbortSignal.timeout(5000),
  });
  return { status: resp.status, text: await resp.text() };
}

function evBridgeUnavailable(res) {
  return res.status(502).json({ success: false, error: "XML_BRIDGE_UNAVAILABLE", message: "Internal XML service is unavailable" });
}

function evError(res, r) {
  const code = xmlHelper.extractTag(r.text, "code");
  const message = xmlHelper.unescapeXml(xmlHelper.extractTag(r.text, "message"));
  const detailsJson = xmlHelper.extractTag(r.text, "detailsJson");
  let details = {};
  if (detailsJson) {
    try { details = JSON.parse(xmlHelper.unescapeXml(detailsJson)); } catch (_) { details = {}; }
  }
  return res.status(r.status).json({ success: false, error: code, message, ...details });
}

function parseVoucher(block) {
  const g = (t) => xmlHelper.extractTag(block, t);
  return {
    voucherId: g("voucherId"),
    name: xmlHelper.unescapeXml(g("name")),
    category: g("category"),
    product: xmlHelper.unescapeXml(g("product")),
    price: Number(g("price")),
    currency: g("currency"),
    stock: Number(g("stock")),
    inStock: g("inStock") === "true",
    status: g("status"),
    imageUrl: g("imageUrl") ? xmlHelper.unescapeXml(g("imageUrl")) : null,
  };
}

function parsePurchase(block) {
  const g = (t) => xmlHelper.extractTag(block, t);
  const num = (t) => { const v = g(t); return v === null ? null : Number(v); };
  const promo = g("promoCode");
  return {
    purchaseId: g("purchaseId"),
    voucherId: g("voucherId"),
    voucherName: xmlHelper.unescapeXml(g("voucherName")),
    category: g("category"),
    product: xmlHelper.unescapeXml(g("product")),
    originalPrice: num("originalPrice"),
    promoCode: promo !== null ? xmlHelper.unescapeXml(promo) : null,
    discountPercent: num("discountPercent"),
    discountAmount: num("discountAmount"),
    finalPrice: num("finalPrice"),
    currency: g("currency"),
    imageUrl: g("imageUrl") ? xmlHelper.unescapeXml(g("imageUrl")) : null,
    pinCode: g("pinCode"),
    serialNumber: g("serialNumber"),
    expiresAt: g("expiresAt"),
    transactionId: g("transactionId"),
    balanceBefore: num("balanceBefore"),
    balanceAfter: num("balanceAfter"),
    createdAt: g("createdAt"),
  };
}

const evUserChain = [requireDbConnected, verifyBearerToken, requireActiveUser, checkUserShutdown];

// ----- 1. GET /api/evouchers (list, bridged) -----
app.get("/api/evouchers", evUserChain, async (req, res) => {
  const E = xmlHelper.escapeXml;
  let filter = "";
  ["category", "product", "status", "search"].forEach((k) => {
    if (req.query[k] !== undefined && req.query[k] !== "") filter += `    <${k}>${E(req.query[k])}</${k}>\n`;
  });
  const inner = filter ? "  <filter>\n" + filter + "  </filter>\n" : "";
  let r;
  try { r = await evCall("/internal/evouchers/list", evBuildXml("listEVouchersRequest", req, inner)); } catch (e) { return evBridgeUnavailable(res); }
  if (r.status < 200 || r.status >= 300) return evError(res, r);
  const blocks = r.text.match(/<voucher>[\s\S]*?<\/voucher>/g) || [];
  res.status(200).json({ success: true, data: { vouchers: blocks.map(parseVoucher) } });
});

// ----- 2. GET /api/evouchers/my-vouchers (list purchases) — BEFORE /:id -----
app.get("/api/evouchers/my-vouchers", evUserChain, async (req, res) => {
  let r;
  try { r = await evCall("/internal/evouchers/my-vouchers", evBuildXml("myEVouchersRequest", req, "")); } catch (e) { return evBridgeUnavailable(res); }
  if (r.status < 200 || r.status >= 300) return evError(res, r);
  const blocks = r.text.match(/<purchase>[\s\S]*?<\/purchase>/g) || [];
  res.status(200).json({ success: true, data: { purchases: blocks.map(parsePurchase) } });
});

// ----- 3. GET /api/evouchers/my-vouchers/:purchaseId (detail, IDOR preserved) -----
app.get("/api/evouchers/my-vouchers/:purchaseId", evUserChain, async (req, res) => {
  const inner = `  <query><purchaseId>${xmlHelper.escapeXml(req.params.purchaseId)}</purchaseId></query>\n`;
  let r;
  try { r = await evCall("/internal/evouchers/my-vouchers", evBuildXml("myEVouchersRequest", req, inner)); } catch (e) { return evBridgeUnavailable(res); }
  if (r.status < 200 || r.status >= 300) return evError(res, r);
  const block = (r.text.match(/<purchase>[\s\S]*?<\/purchase>/) || [])[0] || "";
  res.status(200).json({ success: true, data: { purchase: parsePurchase(block) } });
});

// ----- 4. POST /api/evouchers/purchase (bridged) -----
app.post("/api/evouchers/purchase", requireDbConnected, verifyBearerToken, requireActiveUser, checkUserShutdown, requireJsonBody, async (req, res) => {
  const { voucherId, promoCode } = req.body;
  if (typeof voucherId !== "string" || voucherId.trim() === "") {
    return res.status(400).json({ success: false, error: "VALIDATION_ERROR", message: "'voucherId' is required" });
  }
  if (promoCode !== undefined && promoCode !== null && typeof promoCode !== "string") {
    return res.status(400).json({ success: false, error: "INVALID_PROMO_CODE", message: "Invalid promo code. Use SUPPORT1 to SUPPORT50" });
  }
  const E = xmlHelper.escapeXml;
  const idemKey = req.headers["idempotency-key"];
  let inner = "  <purchase>\n";
  inner += `    <voucherId>${E(voucherId)}</voucherId>\n`;
  if (promoCode !== undefined && promoCode !== null) inner += `    <promoCode>${E(promoCode)}</promoCode>\n`;
  if (idemKey !== undefined && idemKey !== null) inner += `    <idempotencyKey>${E(idemKey)}</idempotencyKey>\n`;
  inner += "  </purchase>\n";

  let r;
  try { r = await evCall("/internal/evouchers/purchase", evBuildXml("purchaseEVoucherRequest", req, inner)); } catch (e) { return evBridgeUnavailable(res); }
  if (r.text && r.text.indexOf("<purchaseEVoucherResponse") !== -1) {
    const block = (r.text.match(/<purchase>[\s\S]*?<\/purchase>/) || [])[0] || "";
    const idempotentReplay = xmlHelper.extractTag(r.text, "idempotentReplay") === "true";
    return res.status(r.status).json({ success: true, idempotentReplay, data: parsePurchase(block) });
  }
  return evError(res, r);
});

// ----- 5. GET /api/evouchers/:id (get one, bridged) — LAST -----
app.get("/api/evouchers/:id", evUserChain, async (req, res) => {
  const inner = `  <query><voucherId>${xmlHelper.escapeXml(req.params.id)}</voucherId></query>\n`;
  let r;
  try { r = await evCall("/internal/evouchers/get", evBuildXml("getEVoucherRequest", req, inner)); } catch (e) { return evBridgeUnavailable(res); }
  if (r.status < 200 || r.status >= 300) return evError(res, r);
  const block = (r.text.match(/<voucher>[\s\S]*?<\/voucher>/) || [])[0] || "";
  res.status(200).json({ success: true, data: { voucher: parseVoucher(block) } });
});

// ----- Admin: direct via evoucherService -----
app.get("/admin/evouchers", requireDbConnected, verifyAdmin, async (req, res) => {
  const result = await evoucherService.listAdminVouchers({ category: req.query.category });
  res.status(result.statusCode).json(result.body);
});

app.post("/admin/evouchers", requireDbConnected, verifyAdmin, requireJsonBody, async (req, res) => {
  const { voucherId, name, category, product, price, stock, isActive, imageUrl } = req.body;
  const result = await evoucherService.createVoucher({ voucherId, name, category, product, price, stock, isActive, imageUrl });
  res.status(result.statusCode).json(result.body);
});

app.patch("/admin/evouchers/:id/stock", requireDbConnected, verifyAdmin, requireJsonBody, async (req, res) => {
  const result = await evoucherService.changeStock(req.params.id, { stock: req.body.stock, add: req.body.add });
  res.status(result.statusCode).json(result.body);
});

app.patch("/admin/evouchers/:id", requireDbConnected, verifyAdmin, requireJsonBody, async (req, res) => {
  const result = await evoucherService.updateVoucher(req.params.id, req.body);
  res.status(result.statusCode).json(result.body);
});

// ============================================
//  11. GET /api/reports/monthly
//  دايماً 500
// ============================================
app.get("/api/reports/monthly", verifyBearerToken, checkUserShutdown, async (req, res) => {
  res.status(500).json({
    success: false,
    error: "INTERNAL_SERVER_ERROR",
    message: "Failed to generate report: Database connection timeout",
    details: {
      service: "ReportingEngine",
      code: "DB_TIMEOUT",
      retryAfter: "30 seconds",
      timestamp: new Date().toISOString(),
    },
  });
});

// ============================================
//  GLOBAL: Handle invalid JSON body
// ============================================
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({
      success: false,
      error: "INVALID_JSON",
      message: "Request body contains invalid JSON",
      hint: "Check your JSON syntax - common issues: missing quotes, trailing commas, single quotes instead of double",
      receivedContentType: req.headers["content-type"],
    });
  }
  next(err);
});

// ============================================
//  GLOBAL: Handle 404 - Route not found
// ============================================
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "ROUTE_NOT_FOUND",
    message: `${req.method} ${req.path} does not exist`,
    availableEndpoints: {
      auth: [
        "POST /api/auth/public-token",
        "POST /api/auth/request-otp",
        "POST /api/auth/otp/send",
        "POST /api/auth/resend-otp",
        "POST /api/auth/otp/resend",
        "POST /api/auth/verify-otp",
        "POST /api/auth/otp/verify",
        "POST /api/auth/login",
      ],
      account: [
        "GET    /api/account/profile",
        "PUT    /api/account/profile",
        "PATCH  /api/account/profile",
        "DELETE /api/account/deactivate",
        "GET    /api/account/balance",
        "POST   /api/account/transfer",
      ],
      money: [
        "POST   /api/money/send",
        "POST   /api/money/request",
        "GET    /api/money/requests",
        "GET    /api/money/requests/:requestId",
        "POST   /api/money/requests/:requestId/pay",
        "POST   /api/money/requests/:requestId/reject",
        "POST   /api/money/requests/:requestId/cancel",
        "GET    /api/money/transactions",
      ],
      server: [
        "POST   /api/server/shutdown",
        "POST   /api/server/restart",
        "GET    /api/server/health",
      ],
      evouchers: [
        "GET    /api/evouchers",
        "GET    /api/evouchers/:id",
        "GET    /api/evouchers/my-vouchers",
        "GET    /api/evouchers/my-vouchers/:purchaseId",
        "POST   /api/evouchers/purchase",
      ],
      admin: [
        "POST   /admin/shutdown",
        "POST   /admin/restart",
        "GET    /admin/users",
        "GET    /admin/evouchers",
        "POST   /admin/evouchers",
        "PATCH  /admin/evouchers/:id/stock",
        "PATCH  /admin/evouchers/:id",
      ],
      reports: ["GET /api/reports/monthly"],
    },
  });
});

// ============================================
//  START SERVER
// ============================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n  Gateway API (Public - JSON)`);
  console.log(`  Running on: http://localhost:${PORT}`);
  console.log(`  UI:         http://localhost:${PORT}/index.html`);
  console.log(`  ----------------------------------------`);
  console.log(`  Auth Endpoints:`);
  console.log(`    POST /api/auth/public-token`);
  console.log(`    POST /api/auth/otp/send`);
  console.log(`    POST /api/auth/otp/verify`);
  console.log(`    POST /api/auth/login`);
  console.log(`  Account Endpoints:`);
  console.log(`    GET    /api/account/profile`);
  console.log(`    PUT    /api/account/profile`);
  console.log(`    PATCH  /api/account/profile`);
  console.log(`    DELETE /api/account/deactivate`);
  console.log(`    GET    /api/account/balance`);
  console.log(`    POST   /api/account/transfer`);
  console.log(`  E-Voucher Endpoints:`);
  console.log(`    GET    /api/evouchers`);
  console.log(`    GET    /api/evouchers/:id`);
  console.log(`    GET    /api/evouchers/my-vouchers`);
  console.log(`    POST   /api/evouchers/purchase`);
  console.log(`    (admin) GET/POST/PATCH /admin/evouchers`);
  console.log(`  Error Endpoint:`);
  console.log(`    GET    /api/reports/monthly (always 500)`);
  console.log(`  ----------------------------------------\n`);
});
