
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
  exactIgnoreCase,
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
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

app.use((req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    if (body && body.success === false && typeof body.error === "string") {
      return sendJson({
        success: false,
        error: body.error,
        message: typeof body.message === "string" ? body.message : "Request failed",
      });
    }
    return sendJson(body);
  };
  next();
});

const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-jwt-secret-change-me";
const PUBLIC_TOKEN_SECRET = process.env.PUBLIC_TOKEN_SECRET || "dev-insecure-public-token-secret-change-me";
const GATEWAY_START = Date.now();

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

app.use((req, res, next) => {
  if (!serverState.isAdminShutDown()) return next();
  const allowed =
    (req.method === "POST" && (req.path === "/admin/login" || req.path === "/admin/shutdown" || req.path === "/admin/restart")) ||
    (req.method === "GET" && (req.path === "/admin.html" || req.path === "/admin/users")) ||
    (req.method === "GET" && req.path === "/api/server/health");
  if (allowed) return next();
  return res.status(503).json({
    success: false,
    error: "ADMIN_SHUTDOWN",
    message: "Service unavailable",
  });
});


function requireDbConnected(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      error: "DATABASE_DISCONNECTED",
      message: "Service unavailable",
    });
  }
  next();
}


function checkUserShutdown(req, res, next) {
  if (serverState.getUserShutDownById(req.user.userId)) {
    return res.status(503).json({
      success: false,
      error: "USER_SERVER_SHUTDOWN",
      message: "Service unavailable",
    });
  }
  next();
}


const adminLoginAttempts = {};
const ADMIN_LOGIN_MAX_FAILURES = 10;
const ADMIN_LOGIN_WINDOW_MS = 10 * 60 * 1000;

function getClientIp(req) {
  return req.ip || (req.socket && req.socket.remoteAddress) || "unknown";
}

function isAdminLoginRateLimited(ip) {
  const rec = adminLoginAttempts[ip];
  if (!rec) return false;
  if (Date.now() - rec.firstAt > ADMIN_LOGIN_WINDOW_MS) {
    delete adminLoginAttempts[ip];
    return false;
  }
  return rec.count >= ADMIN_LOGIN_MAX_FAILURES;
}

function recordFailedAdminLogin(ip) {
  const now = Date.now();
  const rec = adminLoginAttempts[ip];
  if (!rec || now - rec.firstAt > ADMIN_LOGIN_WINDOW_MS) {
    adminLoginAttempts[ip] = { count: 1, firstAt: now };
  } else {
    rec.count += 1;
  }
}

function clearAdminLoginAttempts(ip) {
  delete adminLoginAttempts[ip];
}

function verifyAdmin(req, res, next) {
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.split(" ")[1];
    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
      return res.status(401).json({
        success: false,
        error: "ADMIN_CREDENTIALS_REQUIRED",
        message: "Admin authentication required",
      });
    }
    if (!decoded || decoded.role !== "admin") {
      return res.status(403).json({
        success: false,
        error: "INVALID_ADMIN_CREDENTIALS",
        message: "Invalid admin credentials",
      });
    }
    req.admin = { username: decoded.username };
    return next();
  }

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
      message: "Admin credentials are required",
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

function verifyPublicToken(req, res, next) {
  const publicToken = req.headers["x-public-token"];

  if (!publicToken) {
    return res.status(401).json({
      success: false,
      error: "UNAUTHORIZED",
      message: "Authentication token is required",
    });
  }

  try {
    const decoded = jwt.verify(publicToken, PUBLIC_TOKEN_SECRET);
    req.sessionId = decoded.sessionId;

    if (!sessions[decoded.sessionId]) {
      return res.status(401).json({
        success: false,
        error: "UNAUTHORIZED",
        message: "Invalid authentication token",
      });
    }

    next();
  } catch (err) {
    return res.status(401).json({
      success: false,
      error: "UNAUTHORIZED",
      message: "Invalid authentication token",
    });
  }
}


async function verifyBearerToken(req, res, next) {
  const authHeader = req.headers["authorization"];

  if (!authHeader) {
    return res.status(401).json({
      success: false,
      error: "UNAUTHORIZED",
      message: "Authentication token is required",
    });
  }

  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      error: "UNAUTHORIZED",
      message: "Invalid authentication token",
    });
  }

  const token = authHeader.split(" ")[1];

  if (!token || token === "undefined" || token === "null") {
    return res.status(401).json({
      success: false,
      error: "UNAUTHORIZED",
      message: "Invalid authentication token",
    });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({ success: false, error: "TOKEN_EXPIRED", message: "Token expired" });
    }
    return res.status(401).json({ success: false, error: "UNAUTHORIZED", message: "Invalid authentication token" });
  }

  if (mongoose.connection.readyState === 1) {
    try {
      const user = await User.findById(decoded.userId);
      if (!user || !decoded.sessionId || user.activeSessionId !== decoded.sessionId) {
        return res.status(401).json({ success: false, error: "TOKEN_EXPIRED", message: "Token expired" });
      }
    } catch (err) {
      return res.status(401).json({ success: false, error: "TOKEN_EXPIRED", message: "Token expired" });
    }
  }

  req.user = decoded;
  next();
}

function requireJsonBody(req, res, next) {
  if (!req.body || Object.keys(req.body).length === 0) {
    return res.status(400).json({
      success: false,
      error: "EMPTY_BODY",
      message: "Request body is required",
    });
  }
  next();
}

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

const requestOtpHandler = async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "phone", type: "string", description: "User phone number, e.g. '0791234567'" },
  ]);

  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Phone number is required",
    });
  }

  const { phone, password } = req.body;


  if (!/^07\d{8}$/.test(phone)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_PHONE_FORMAT",
      message: "Invalid phone number format",
    });
  }

  const user = await User.findOne({ phone });

  if (password !== undefined) {
    if (!user || typeof password !== "string" || user.password !== password) {
      return res.status(400).json({
        success: false,
        error: "INVALID_CREDENTIALS",
        message: "Invalid phone number or password",
      });
    }
  } else if (!user) {
    return res.status(400).json({
      success: false,
      error: "INVALID_CREDENTIALS",
      message: "Invalid phone number or password",
    });
  }

  if (user.status !== "active") {
    return res.status(403).json({ success: false, error: "ACCOUNT_DEACTIVATED", message: "This account has been deactivated" });
  }

  if (serverState.getUserShutDownById(user._id.toString())) {
    return res.status(503).json({
      success: false,
      error: "USER_SERVER_SHUTDOWN",
      message: "Service unavailable",
    });
  }

  sessions[req.sessionId].phone = phone;
  sessions[req.sessionId].otpVerified = false;

  const issued = await otpService.issueOtp(user);
  console.log(`[OTP] Issued for ${user.username}:${issued.code} (expires in ${issued.expiresInSeconds}s)`);

  res.status(200).json({
    success: true,
    message: "OTP sent successfully to " + phone,
    otp: issued.code,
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

const resendOtpHandler = async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "phone", type: "string", description: "User phone number, e.g. '0791234567'" },
  ]);
  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Phone number is required",
    });
  }

  const { phone } = req.body;
  if (!/^07\d{8}$/.test(phone)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_PHONE_FORMAT",
      message: "Invalid phone number format",
    });
  }

  const user = await User.findOne({ phone });
  if (!user) {
    return res.status(400).json({
      success: false,
      error: "INVALID_CREDENTIALS",
      message: "Invalid phone number or password",
    });
  }
  if (user.status !== "active") {
    return res.status(403).json({ success: false, error: "ACCOUNT_DEACTIVATED", message: "This account has been deactivated" });
  }
  if (serverState.getUserShutDownById(user._id.toString())) {
    return res.status(503).json({
      success: false,
      error: "USER_SERVER_SHUTDOWN",
      message: "Service unavailable",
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

const verifyOtpHandler = async (req, res) => {
  const validation = validateRequired(req.body, [
    { name: "phone", type: "string", description: "Phone number used in OTP send" },
    { name: "otp", type: "string", description: "5-digit OTP code received" },
  ]);

  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Phone number and 5-digit OTP are required",
    });
  }

  const { phone, otp } = req.body;


  if (!/^\d{5}$/.test(otp)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_OTP_FORMAT",
      message: "OTP must be exactly 5 digits",
    });
  }

  const session = sessions[req.sessionId];

  if (!session.phone) {
    return res.status(400).json({
      success: false,
      error: "OTP_NOT_REQUESTED",
      message: "OTP has not been requested",
    });
  }

  if (session.phone !== phone) {
    return res.status(400).json({
      success: false,
      error: "PHONE_MISMATCH",
      message: "Phone number does not match the OTP request",
    });
  }

  const user = await User.findOne({ phone: session.phone });
  if (!user) {
    return res.status(400).json({ success: false, error: "USER_NOT_FOUND", message: "No account found with this phone number" });
  }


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

app.post("/api/auth/login", verifyPublicToken, requireDbConnected, requireJsonBody, async (req, res) => {
  const { phone, username, password } = req.body;

  if (typeof password !== "string" || (typeof phone !== "string" && typeof username !== "string")) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Phone number and password are required",
    });
  }

  const session = sessions[req.sessionId];
  if (!session.otpVerified) {
    return res.status(403).json({
      success: false,
      error: "OTP_NOT_VERIFIED",
      message: "OTP verification required",
    });
  }

  let user;
  if (typeof phone === "string") {
    if (phone !== session.phone) {
      return res.status(400).json({
        success: false,
        error: "INVALID_CREDENTIALS",
        message: "Invalid phone number or password",
      });
    }
    user = await User.findOne({ phone, password });
  } else {
    user = await User.findOne({ username: exactIgnoreCase(username), password });
  }

  if (!user || user.phone !== session.phone) {
    return res.status(400).json({
      success: false,
      error: "INVALID_CREDENTIALS",
      message: "Invalid phone number or password",
    });
  }

  if (user.status !== "active") {
    return res.status(403).json({
      success: false,
      error: "ACCOUNT_DEACTIVATED",
      message: "This account has been deactivated",
    });
  }

  const sessionId = crypto.randomUUID();
  await User.updateOne({ _id: user._id }, { $set: { activeSessionId: sessionId } });

  const bearerToken = jwt.sign(
    { userId: user._id.toString(), username: user.username, phone: user.phone, sessionId },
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

app.get("/api/auth/session", verifyBearerToken, requireDbConnected, (req, res) => {
  res.status(200).json({ success: true, data: { active: true } });
});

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
      message: "Name, email, and phone are required",
    });
  }

  const { name, email, phone } = req.body;


  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_EMAIL_FORMAT",
      message: "Invalid email format",
    });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const emailOwner = await User.findOne({
    email: exactIgnoreCase(normalizedEmail),
    _id: { $ne: req.user.userId },
  });
  if (emailOwner) {
    return res.status(409).json({
      success: false,
      error: "EMAIL_ALREADY_IN_USE",
      message: "This email is already in use by another account",
    });
  }

  const user = await User.findByIdAndUpdate(
    req.user.userId,
    { name, email: normalizedEmail, phone },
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

app.patch("/api/account/profile", verifyBearerToken, requireDbConnected, checkUserShutdown, requireJsonBody, async (req, res) => {
  const { name, email, phone } = req.body;
  const allowedFields = ["name", "email", "phone"];

  if (!name && !email && !phone) {
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "At least one profile field is required",
    });
  }


  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({
      success: false,
      error: "INVALID_EMAIL_FORMAT",
      message: "Invalid email format",
    });
  }

  let normalizedEmail;
  if (email) {
    normalizedEmail = email.trim().toLowerCase();
    const emailOwner = await User.findOne({
      email: exactIgnoreCase(normalizedEmail),
      _id: { $ne: req.user.userId },
    });
    if (emailOwner) {
      return res.status(409).json({
        success: false,
        error: "EMAIL_ALREADY_IN_USE",
        message: "This email is already in use by another account",
      });
    }
  }

  const updateDoc = {};
  const updated = {};
  if (name) { updateDoc.name = name; updated.name = name; }
  if (email) { updateDoc.email = normalizedEmail; updated.email = normalizedEmail; }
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

const sendMoneyHandler = async (req, res) => {
  const { to, amount, note, reference } = req.body;


  const username = req.user.username || req.activeUser.username;
  const phone = req.user.phone || req.activeUser.phone;
  const name = req.activeUser.name;

  if (amount !== undefined && amount !== null && (typeof amount !== "number" || !Number.isFinite(amount))) {
    return res.status(400).json({
      success: false,
      error: "INVALID_TYPE",
      message: "Amount must be a valid number",
    });
  }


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
      message: "Service unavailable",
    });
  }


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


  const code = xmlHelper.extractTag(xmlResp, "code");
  const message = xmlHelper.unescapeXml(xmlHelper.extractTag(xmlResp, "message"));
  return res.status(httpStatus).json({ success: false, error: code, message });
};

app.post("/api/account/transfer", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, requireJsonBody, sendMoneyHandler);
app.post("/api/money/send", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, requireJsonBody, sendMoneyHandler);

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


app.post("/api/money/request", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, requireJsonBody, async (req, res) => {
  const requester = req.activeUser;
  const { from, amount, note, reference, expiresInSeconds } = req.body;


  const amountErr = validateAmount(amount);
  if (amountErr) return res.status(amountErr.status).json(amountErr.body);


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


  const noteErr = validateNote(note);
  if (noteErr) return res.status(noteErr.status).json(noteErr.body);
  const refErr = validateReference(reference);
  if (refErr) return res.status(refErr.status).json(refErr.body);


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
        message: "Invalid expiry value",
      });
    }
    expirySeconds = expiresInSeconds;
  }


  await autoExpireRequests(requester);
  const pendingCount = await MoneyRequest.countDocuments({
    requesterId: requester._id,
    status: "pending",
  });
  if (pendingCount >= MAX_PENDING_REQUESTS) {
    return res.status(400).json({
      success: false,
      error: "MAX_PENDING_REQUESTS_EXCEEDED",
      message: "Maximum pending money requests reached",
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


app.get("/api/money/requests", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const user = req.activeUser;

  const invalidQuery = () =>
    res.status(400).json({
      success: false,
      error: "INVALID_QUERY_PARAM",
      message: "Invalid query parameter",
    });


  const direction = req.query.direction === undefined ? "all" : req.query.direction;
  if (!["incoming", "outgoing", "all"].includes(direction)) {
    return invalidQuery();
  }


  const status = req.query.status === undefined ? "all" : req.query.status;
  if (!["pending", "paid", "rejected", "cancelled", "expired", "all"].includes(status)) {
    return invalidQuery();
  }


  let page = 1;
  if (req.query.page !== undefined) {
    if (!/^\d+$/.test(req.query.page) || parseInt(req.query.page, 10) < 1) {
      return invalidQuery();
    }
    page = parseInt(req.query.page, 10);
  }


  let limit = 10;
  if (req.query.limit !== undefined) {
    if (!/^\d+$/.test(req.query.limit)) {
      return invalidQuery();
    }
    limit = parseInt(req.query.limit, 10);
    if (limit < 1 || limit > 50) {
      return invalidQuery();
    }
  }

  await autoExpireRequests(user);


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
      message: "Forbidden",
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


app.post("/api/money/requests/:requestId/pay", verifyBearerToken, requireDbConnected, requireActiveUser, checkUserShutdown, async (req, res) => {
  const payer = req.activeUser;
  const { requestId } = req.params;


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


  if (!r.payerId.equals(payer._id)) {
    return res.status(403).json({
      success: false,
      error: "FORBIDDEN",
      message: "Forbidden",
    });
  }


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
      message: "Money request is not payable",
    });
  }


  const requester = await User.findById(r.requesterId);
  if (!requester || requester.status !== "active") {
    return res.status(400).json({
      success: false,
      error: "RECEIVER_DEACTIVATED",
      message: "The requester account is no longer active",
    });
  }

  const amt = round2(r.amount);


  const dailyErr = await checkDailyLimits(payer, amt);
  if (dailyErr) return res.status(dailyErr.status).json(dailyErr.body);


  if (payer.balance < amt) {
    return res.status(400).json({
      success: false,
      error: "INSUFFICIENT_BALANCE",
      message: "Insufficient balance",
    });
  }
  if (round2(requester.balance + amt) > MAX_WALLET_BALANCE) {
    return res.status(400).json({
      success: false,
      error: "RECEIVER_WALLET_LIMIT_EXCEEDED",
      message: "Recipient wallet limit exceeded",
    });
  }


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
    });
  }


  const creditedRequester = await User.findOneAndUpdate(
    { _id: requester._id, status: "active", balance: { $lte: round2(MAX_WALLET_BALANCE - amt) } },
    { $inc: { balance: amt } },
    { new: true }
  );
  if (!creditedRequester) {

    await User.findByIdAndUpdate(payer._id, { $inc: { balance: amt } });
    await MoneyRequest.findOneAndUpdate(
      { requestId },
      { $set: { status: "pending", updatedAt: new Date() } }
    );
    return res.status(400).json({
      success: false,
      error: "RECEIVER_WALLET_LIMIT_EXCEEDED",
      message: "Recipient wallet limit exceeded",
    });
  }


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
      message: "Forbidden",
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
      message: "Money request cannot be rejected",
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
      message: "Forbidden",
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
      message: "Money request cannot be cancelled",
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

  const invalidQuery = () =>
    res.status(400).json({
      success: false,
      error: "INVALID_QUERY_PARAM",
      message: "Invalid query parameter",
    });

  const invalidDate = () =>
    res.status(400).json({
      success: false,
      error: "INVALID_DATE_FORMAT",
      message: "Invalid date format",
    });


  const type = req.query.type === undefined ? "all" : req.query.type;
  if (!["send", "request_payment", "all"].includes(type)) {
    return invalidQuery();
  }


  const direction = req.query.direction === undefined ? "all" : req.query.direction;
  if (!["incoming", "outgoing", "all"].includes(direction)) {
    return invalidQuery();
  }


  let reference;
  if (req.query.reference !== undefined) {
    if (typeof req.query.reference !== "string") {
      return invalidQuery();
    }
    reference = req.query.reference.trim();
    if (reference.length > 64) {
      return invalidQuery();
    }
  }


  let fromDateObj;
  let toDateObj;
  if (req.query.fromDate !== undefined) {
    const v = req.query.fromDate;
    if (!ISO_DATE_ONLY.test(v) && !ISO_FULL.test(v)) return invalidDate();
    fromDateObj = new Date(ISO_DATE_ONLY.test(v) ? v + "T00:00:00.000Z" : v);
    if (isNaN(fromDateObj.getTime())) return invalidDate();
  }
  if (req.query.toDate !== undefined) {
    const v = req.query.toDate;
    if (!ISO_DATE_ONLY.test(v) && !ISO_FULL.test(v)) return invalidDate();

    toDateObj = new Date(ISO_DATE_ONLY.test(v) ? v + "T23:59:59.999Z" : v);
    if (isNaN(toDateObj.getTime())) return invalidDate();
  }
  if (fromDateObj && toDateObj && fromDateObj > toDateObj) {
    return res.status(400).json({
      success: false,
      error: "INVALID_DATE_RANGE",
      message: "Invalid date range",
    });
  }


  let page = 1;
  if (req.query.page !== undefined) {
    if (!/^\d+$/.test(req.query.page) || parseInt(req.query.page, 10) < 1) {
      return invalidQuery();
    }
    page = parseInt(req.query.page, 10);
  }


  let limit = 10;
  if (req.query.limit !== undefined) {
    if (!/^\d+$/.test(req.query.limit)) return invalidQuery();
    limit = parseInt(req.query.limit, 10);
    if (limit < 1 || limit > 50) return invalidQuery();
  }


  let filter;
  if (direction === "incoming") filter = { toUserId: user._id };
  else if (direction === "outgoing") filter = { fromUserId: user._id };
  else filter = { $or: [{ fromUserId: user._id }, { toUserId: user._id }] };

  if (type !== "all") filter.type = type;
  if (reference !== undefined) filter.reference = exactIgnoreCase(reference);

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
    username: req.activeUser.username,
    serverStatus: "shutdown",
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
    username: req.activeUser.username,
    serverStatus: "running",
  });
});

app.get("/api/server/health", (req, res) => {
  const adminDown = serverState.isAdminShutDown();
  const connected = mongoose.connection.readyState === 1;


  let mySessionShutdown = false;
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    try {
      const decoded = jwt.verify(authHeader.split(" ")[1], JWT_SECRET);
      if (serverState.getUserShutDownById(decoded.userId)) {
        mySessionShutdown = true;
      }
    } catch (_) {

    }
  }

  res.status(adminDown ? 503 : 200).json({
    success: !adminDown,
    data: {
      server: "gateway",
      serverStatus: adminDown ? "shutdown (admin)" : "running",
      databaseStatus: connected ? "connected" : "disconnected",
      activeUserShutdowns: serverState.getUserShutDownCount(),
      mySessionShutdown,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    },
  });
});

app.post("/admin/login", (req, res) => {
  const ip = getClientIp(req);
  if (isAdminLoginRateLimited(ip)) {
    return res.status(429).json({
      success: false,
      error: "TOO_MANY_ATTEMPTS",
      message: "Too many failed login attempts. Try again later.",
    });
  }
  const username = req.body && req.body.username;
  const password = req.body && req.body.password;
  if (typeof username !== "string" || typeof password !== "string") {
    recordFailedAdminLogin(ip);
    return res.status(400).json({
      success: false,
      error: "VALIDATION_ERROR",
      message: "Username and password are required",
    });
  }
  if (username !== process.env.ADMIN_USERNAME || password !== process.env.ADMIN_PASSWORD) {
    recordFailedAdminLogin(ip);
    return res.status(401).json({
      success: false,
      error: "INVALID_ADMIN_CREDENTIALS",
      message: "Invalid admin credentials",
    });
  }
  clearAdminLoginAttempts(ip);
  const adminToken = jwt.sign({ role: "admin", username }, JWT_SECRET, { expiresIn: "30m" });
  return res.status(200).json({
    success: true,
    data: { adminToken, expiresIn: "30m" },
  });
});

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
    message: "All servers shut down by admin",
    serverStatus: "shutdown (admin)",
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
      message: "Service unavailable",
    });
  }
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      error: "DATABASE_RECONNECT_FAILED",
      message: "Service unavailable",
    });
  }
  serverState.clearAdminShutDown();
  res.status(200).json({
    success: true,
    message: "All servers restored by admin",
    serverStatus: "running",
  });
});

app.get("/admin/users", verifyAdmin, async (req, res) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      error: "DATABASE_DISCONNECTED",
      message: "Service unavailable",
    });
  }
  const users = await User.find().select("_id username name phone email balance currency status");
  res.status(200).json({
    success: true,
    data: { totalUsers: users.length, users },
  });
});

app.patch("/admin/users/:id/status", verifyAdmin, requireDbConnected, requireJsonBody, async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(404).json({ success: false, error: "NOT_FOUND", message: "User not found" });
  }
  const { status } = req.body;
  if (status !== "active" && status !== "deactivated") {
    return res.status(400).json({ success: false, error: "VALIDATION_ERROR", message: "Status must be 'active' or 'deactivated'" });
  }
  const user = await User.findByIdAndUpdate(id, { status }, { new: true });
  if (!user) {
    return res.status(404).json({ success: false, error: "NOT_FOUND", message: "User not found" });
  }
  res.status(200).json({
    success: true,
    data: { id: user.id, username: user.username, status: user.status },
  });
});

app.patch("/admin/users/:id/balance", verifyAdmin, requireDbConnected, requireJsonBody, async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(404).json({ success: false, error: "NOT_FOUND", message: "User not found" });
  }
  const { balance } = req.body;
  if (typeof balance !== "number" || !Number.isFinite(balance)) {
    return res.status(400).json({ success: false, error: "VALIDATION_ERROR", message: "Balance must be a valid number" });
  }
  const rounded = round2(balance);
  if (rounded < 0 || rounded > MAX_WALLET_BALANCE) {
    return res.status(400).json({ success: false, error: "VALIDATION_ERROR", message: "Balance is out of the allowed range" });
  }
  const user = await User.findByIdAndUpdate(id, { balance: rounded }, { new: true });
  if (!user) {
    return res.status(404).json({ success: false, error: "NOT_FOUND", message: "User not found" });
  }
  res.status(200).json({
    success: true,
    data: { id: user.id, username: user.username, balance: user.balance, currency: user.currency || CURRENCY },
  });
});

app.get("/admin/transactions", verifyAdmin, requireDbConnected, async (req, res) => {
  const invalidQuery = () =>
    res.status(400).json({ success: false, error: "INVALID_QUERY_PARAM", message: "Invalid query parameter" });

  const type = req.query.type === undefined ? "all" : req.query.type;
  if (!["all", "send", "request_payment"].includes(type)) {
    return invalidQuery();
  }

  let page = 1;
  if (req.query.page !== undefined) {
    if (!/^\d+$/.test(req.query.page) || parseInt(req.query.page, 10) < 1) {
      return invalidQuery();
    }
    page = parseInt(req.query.page, 10);
  }

  let limit = 20;
  if (req.query.limit !== undefined) {
    if (!/^\d+$/.test(req.query.limit)) {
      return invalidQuery();
    }
    limit = parseInt(req.query.limit, 10);
    if (limit < 1 || limit > 50) {
      return invalidQuery();
    }
  }

  const filter = {};
  if (type !== "all") filter.type = type;
  if (req.query.search !== undefined) {
    if (typeof req.query.search !== "string") {
      return invalidQuery();
    }
    const term = req.query.search.trim();
    if (term !== "") {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rx = new RegExp(escaped, "i");
      filter.$or = [{ fromUsername: rx }, { toUsername: rx }, { reference: rx }];
    }
  }

  const total = await Transaction.countDocuments(filter);
  const docs = await Transaction.find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  res.status(200).json({
    success: true,
    data: {
      transactions: docs.map((t) => ({
        transactionId: t.transactionId,
        type: t.type,
        from: t.fromUsername,
        to: t.toUsername,
        amount: t.amount,
        currency: t.currency,
        reference: t.reference !== undefined ? t.reference : null,
        note: t.note !== undefined ? t.note : null,
        createdAt: t.createdAt,
      })),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    },
  });
});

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
  return res.status(502).json({ success: false, error: "XML_BRIDGE_UNAVAILABLE", message: "Service unavailable" });
}

function evError(res, r) {
  const code = xmlHelper.extractTag(r.text, "code");
  const message = xmlHelper.unescapeXml(xmlHelper.extractTag(r.text, "message"));
  return res.status(r.status).json({ success: false, error: code, message });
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


app.get("/api/evouchers/my-vouchers", evUserChain, async (req, res) => {
  let r;
  try { r = await evCall("/internal/evouchers/my-vouchers", evBuildXml("myEVouchersRequest", req, "")); } catch (e) { return evBridgeUnavailable(res); }
  if (r.status < 200 || r.status >= 300) return evError(res, r);
  const blocks = r.text.match(/<purchase>[\s\S]*?<\/purchase>/g) || [];
  res.status(200).json({ success: true, data: { purchases: blocks.map(parsePurchase) } });
});


app.get("/api/evouchers/my-vouchers/:purchaseId", evUserChain, async (req, res) => {
  const inner = `  <query><purchaseId>${xmlHelper.escapeXml(req.params.purchaseId)}</purchaseId></query>\n`;
  let r;
  try { r = await evCall("/internal/evouchers/my-vouchers", evBuildXml("myEVouchersRequest", req, inner)); } catch (e) { return evBridgeUnavailable(res); }
  if (r.status < 200 || r.status >= 300) return evError(res, r);
  const block = (r.text.match(/<purchase>[\s\S]*?<\/purchase>/) || [])[0] || "";
  res.status(200).json({ success: true, data: { purchase: parsePurchase(block) } });
});


app.post("/api/evouchers/purchase", requireDbConnected, verifyBearerToken, requireActiveUser, checkUserShutdown, requireJsonBody, async (req, res) => {
  const { voucherId, promoCode } = req.body;
  if (typeof voucherId !== "string" || voucherId.trim() === "") {
    return res.status(400).json({ success: false, error: "VALIDATION_ERROR", message: "Voucher ID is required" });
  }
  if (promoCode !== undefined && promoCode !== null && typeof promoCode !== "string") {
    return res.status(400).json({ success: false, error: "INVALID_PROMO_CODE", message: "Invalid promo code" });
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


app.get("/api/evouchers/:id", evUserChain, async (req, res) => {
  const inner = `  <query><voucherId>${xmlHelper.escapeXml(req.params.id)}</voucherId></query>\n`;
  let r;
  try { r = await evCall("/internal/evouchers/get", evBuildXml("getEVoucherRequest", req, inner)); } catch (e) { return evBridgeUnavailable(res); }
  if (r.status < 200 || r.status >= 300) return evError(res, r);
  const block = (r.text.match(/<voucher>[\s\S]*?<\/voucher>/) || [])[0] || "";
  res.status(200).json({ success: true, data: { voucher: parseVoucher(block) } });
});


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

app.get("/api/reports/monthly", verifyBearerToken, checkUserShutdown, async (req, res) => {
  res.status(500).json({
    success: false,
    error: "INTERNAL_SERVER_ERROR",
    message: "Internal server error",
  });
});

app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({
      success: false,
      error: "INVALID_JSON",
      message: "Invalid JSON payload",
    });
  }
  next(err);
});

app.use((req, res) => {
  const stack = app._router && app._router.stack ? app._router.stack : [];
  let pathMatched = false;
  const allowedMethods = new Set();
  for (const layer of stack) {
    if (!layer.route || !layer.regexp) continue;
    if (layer.regexp.test(req.path)) {
      pathMatched = true;
      for (const method of Object.keys(layer.route.methods)) {
        if (layer.route.methods[method]) allowedMethods.add(method.toUpperCase());
      }
    }
  }
  if (pathMatched && !allowedMethods.has(req.method)) {
    return res.status(405).json({
      success: false,
      error: "METHOD_NOT_ALLOWED",
      message: "Method not allowed for this endpoint",
    });
  }
  return res.status(404).json({
    success: false,
    error: "NOT_FOUND",
    message: "Endpoint not found",
  });
});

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
