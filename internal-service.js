// ============================================
//  INTERNAL SERVICE API - Port 4000
//  XML - بدون أي حماية!
// ============================================

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { Builder, parseString } = require("xml2js");
const mongoose = require("./db");
const User = require("./models/User");
const serverState = require("./utils/serverState");
const moneyService = require("./services/moneyService");
const requestService = require("./services/requestService");
const evoucherService = require("./services/evoucherService");
const xmlHelper = require("./utils/xmlHelper");

const app = express();

// Allow the gateway-served UI (port 3000) to call the health check cross-origin
app.use(cors());

// قبول XML كـ text
app.use(express.text({ type: ["application/xml", "text/xml"] }));

// ============================================
//  DB SYNC WATCHER
//  Mirror the shared admin-shutdown flag onto THIS process's Mongo connection,
//  so a shutdown triggered from the gateway (port 3000) also disconnects here.
// ============================================
let isSyncing = false;
setInterval(async () => {
  if (isSyncing) return;
  isSyncing = true;
  try {
    if (serverState.isAdminShutDown() && mongoose.connection.readyState === 1) {
      await mongoose.disconnect();
      console.log("[internal] MongoDB disconnected (admin shutdown)");
    } else if (!serverState.isAdminShutDown() && mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.MONGODB_URI);
      console.log("[internal] MongoDB reconnected");
    }
  } catch (e) {
    console.error("[internal] DB sync error:", e.message);
  } finally {
    isSyncing = false;
  }
}, 1000);

// ============================================
//  GLOBAL ADMIN SHUTDOWN GATE (health always passes)
// ============================================
app.use((req, res, next) => {
  if (req.method === "GET" && req.path === "/api/server/health") return next();
  if (serverState.isAdminShutDown()) {
    res.set("Content-Type", "application/xml");
    return res.status(503).send(
      buildStateXml(
        "ADMIN_SHUTDOWN",
        "global",
        "All servers are shut down by admin. Send POST /admin/restart with admin credentials to recover."
      )
    );
  }
  next();
});

// ============================================
//  GET /api/server/health (Port 4000)
// ============================================
app.get("/api/server/health", (req, res) => {
  const adminDown = serverState.isAdminShutDown();
  const connected = mongoose.connection.readyState === 1;
  res.status(adminDown ? 503 : 200).json({
    success: !adminDown,
    data: {
      server: "internal-xml",
      port: 4000,
      serverStatus: adminDown ? "shutdown (admin)" : "running",
      databaseStatus: connected ? "connected" : "disconnected",
      mongoReadyState: mongoose.connection.readyState,
      dbConnectedBit: connected ? 1 : 0,
      dbDisconnectedBit: connected ? 0 : 1,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    },
  });
});

// ============================================
//  12. POST /internal/account
//  XML in → XML out — بدون أي حماية
// ============================================
app.post("/internal/account", async (req, res) => {
  const xmlBody = req.body;
  const contentType = req.headers["content-type"];

  // فحص Content-Type
  if (!contentType || (!contentType.includes("xml"))) {
    res.set("Content-Type", "application/xml");
    return res.status(400).send(buildErrorXml(
      "INVALID_CONTENT_TYPE",
      "Content-Type must be 'application/xml' or 'text/xml'",
      {
        received: contentType || "none",
        required: "application/xml",
      }
    ));
  }

  // فحص أن Body موجود
  if (!xmlBody || xmlBody.trim() === "") {
    res.set("Content-Type", "application/xml");
    return res.status(400).send(buildErrorXml(
      "EMPTY_BODY",
      "XML body is required",
      {
        requiredFields: "phone",
        example: '<?xml version="1.0"?><request><phone>0791234567</phone></request>',
      }
    ));
  }

  // تحليل الـ XML
  parseString(xmlBody, { explicitArray: false }, async (err, result) => {
    if (err) {
      res.set("Content-Type", "application/xml");
      return res.status(400).send(buildErrorXml(
        "INVALID_XML",
        "Could not parse XML body - syntax error",
        {
          hint: "Check XML syntax: matching tags, proper nesting, valid characters",
          example: '<?xml version="1.0"?><request><phone>0791234567</phone></request>',
        }
      ));
    }

    // فحص وجود العنصر الجذر <request>
    if (!result || !result.request) {
      res.set("Content-Type", "application/xml");
      return res.status(400).send(buildErrorXml(
        "MISSING_ROOT_ELEMENT",
        "Root element must be <request>",
        {
          received: result ? Object.keys(result)[0] : "empty",
          required: "request",
          example: '<request><phone>0791234567</phone></request>',
        }
      ));
    }

    // فحص وجود عنصر <phone>
    const phone = result.request.phone;
    if (!phone || phone.trim() === "") {
      res.set("Content-Type", "application/xml");
      return res.status(400).send(buildErrorXml(
        "MISSING_PHONE",
        "Element <phone> is required inside <request>",
        {
          receivedElements: Object.keys(result.request),
          requiredElement: "phone",
          example: '<request><phone>0791234567</phone></request>',
        }
      ));
    }

    // Per-user shutdown: only this user's phone is blocked; other users still get 200
    if (serverState.getUserShutDownByPhone(phone)) {
      res.set("Content-Type", "application/xml");
      return res.status(503).send(
        buildStateXml("USER_SERVER_SHUTDOWN", "user-only", "This user session is shut down.")
      );
    }

    // فحص صيغة رقم الهاتف
    if (!/^07\d{8}$/.test(phone)) {
      res.set("Content-Type", "application/xml");
      return res.status(400).send(buildErrorXml(
        "INVALID_PHONE_FORMAT",
        "Phone must be a valid 10-digit number starting with 07",
        {
          received: phone,
          expectedFormat: "07XXXXXXXX",
          example: "0791234567",
        }
      ));
    }

    // البحث عن المستخدم
    const user = await User.findOne({ phone });
    if (!user) {
      res.set("Content-Type", "application/xml");
      return res.status(404).send(buildErrorXml(
        "NOT_FOUND",
        "No account found with this phone number",
        {
          searchedPhone: phone,
        }
      ));
    }

    // يرجع كل البيانات بدون فلترة
    const builder = new Builder({ rootName: "account", headless: false });
    const xml = builder.buildObject({
      id: user.id,
      name: user.name,
      username: user.username,
      phone: user.phone,
      email: user.email,
      balance: user.balance,
      currency: "JOD",
      status: user.status,
      password_hint: user.password.substring(0, 2) + "***",
      internal_note: "This data is not filtered - security risk!",
    });

    res.set("Content-Type", "application/xml");
    res.status(200).send(xml);
  });
});

// ============================================
//  POST /internal/money/send (Phase 7A)
//  Standalone PROTECTED XML Send Money API.
//  Auth comes ONLY from <auth> in the XML body (never HTTP headers).
// ============================================
app.post("/internal/money/send", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";

  // 2. XML well-formedness (admin-shutdown gate handled by the global middleware)
  if (!xmlHelper.isWellFormedBasicXml(xmlBody, "sendMoneyRequest")) {
    return res.status(400).send(
      xmlHelper.buildErrorXml({ code: "INVALID_XML", message: "Request body is missing or not well-formed XML" })
    );
  }

  // 3. XML authorization — <auth> ONLY, never from HTTP headers
  const authSection = xmlHelper.extractSection(xmlBody, "auth");
  const authUser = authSection ? xmlHelper.extractTag(authSection, "username") : null;
  const authPass = authSection ? xmlHelper.extractTag(authSection, "password") : null;
  if (!authSection || !authUser || !authPass) {
    return res.status(401).send(
      xmlHelper.buildErrorXml({ code: "XML_AUTH_REQUIRED", message: "<auth><username> and <auth><password> are required" })
    );
  }
  if (
    xmlHelper.unescapeXml(authUser) !== process.env.XML_API_USERNAME ||
    xmlHelper.unescapeXml(authPass) !== process.env.XML_API_PASSWORD
  ) {
    return res.status(403).send(
      xmlHelper.buildErrorXml({ code: "INVALID_XML_CREDENTIALS", message: "Invalid XML API credentials" })
    );
  }

  // 4. Database check
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).send(
      xmlHelper.buildErrorXml({
        code: "DATABASE_DISCONNECTED",
        message: "Database is disconnected",
        dbConnectedBit: 0,
        dbDisconnectedBit: 1,
      })
    );
  }

  // 5. Actor identity
  const actorSection = xmlHelper.extractSection(xmlBody, "actor");
  const actorUsernameRaw = actorSection ? xmlHelper.extractTag(actorSection, "username") : null;
  const actorPhoneRaw = actorSection ? xmlHelper.extractTag(actorSection, "phone") : null;
  const actorNameRaw = actorSection ? xmlHelper.extractTag(actorSection, "name") : null;
  if (!actorSection || !actorUsernameRaw || !actorPhoneRaw) {
    return res.status(400).send(
      xmlHelper.buildErrorXml({ code: "ACTOR_REQUIRED", message: "<actor><username> and <actor><phone> are required" })
    );
  }
  const username = xmlHelper.unescapeXml(actorUsernameRaw);
  const phone = xmlHelper.unescapeXml(actorPhoneRaw);

  if (!/^07\d{8}$/.test(phone)) {
    return res.status(400).send(
      xmlHelper.buildErrorXml({ code: "INVALID_PHONE_FORMAT", message: "Phone must be a valid 10-digit number starting with 07" })
    );
  }

  // Per-user outage check (by phone OR username)
  if (serverState.getUserShutDownByPhone(phone) || serverState.getUserShutDownByUsername(username)) {
    return res.status(503).send(
      xmlHelper.buildErrorXml({
        code: "USER_SERVER_SHUTDOWN",
        message: "This user session is shut down.",
        scope: "user-only",
        dbConnectedBit: 0,
        dbDisconnectedBit: 1,
      })
    );
  }

  const sender = await User.findOne({ username });
  if (!sender) {
    return res.status(404).send(
      xmlHelper.buildErrorXml({ code: "USER_NOT_FOUND", message: `User '${username}' not found` })
    );
  }
  if (sender.phone !== phone) {
    return res.status(403).send(
      xmlHelper.buildErrorXml({ code: "ACTOR_MISMATCH", message: "Actor phone does not match the user record" })
    );
  }
  if (actorNameRaw !== null && actorNameRaw.trim() !== "") {
    const actorName = xmlHelper.unescapeXml(actorNameRaw);
    if (!sender.name || sender.name.trim().toLowerCase() !== actorName.trim().toLowerCase()) {
      return res.status(403).send(
        xmlHelper.buildErrorXml({ code: "ACTOR_MISMATCH", message: "Actor name does not match the user record" })
      );
    }
  }
  if (sender.status !== "active") {
    return res.status(403).send(
      xmlHelper.buildErrorXml({ code: "ACCOUNT_DEACTIVATED", message: "This account has been deactivated" })
    );
  }

  // 6. Transfer execution
  const transferSection = xmlHelper.extractSection(xmlBody, "transfer");
  const toRaw = transferSection ? xmlHelper.extractTag(transferSection, "to") : null;
  const amountRaw = transferSection ? xmlHelper.extractTag(transferSection, "amount") : null;
  const noteRaw = transferSection ? xmlHelper.extractTag(transferSection, "note") : null;
  const referenceRaw = transferSection ? xmlHelper.extractTag(transferSection, "reference") : null;
  const idemRaw = transferSection ? xmlHelper.extractTag(transferSection, "idempotencyKey") : null;

  const to = toRaw !== null ? xmlHelper.unescapeXml(toRaw) : undefined;
  const note = noteRaw !== null ? xmlHelper.unescapeXml(noteRaw) : undefined;
  const reference = referenceRaw !== null ? xmlHelper.unescapeXml(referenceRaw) : undefined;
  const idempotencyKey = idemRaw !== null ? xmlHelper.unescapeXml(idemRaw) : undefined;

  // Strict amount parsing: reject non-numeric strings like "abc"
  let amount;
  if (amountRaw === null || amountRaw.trim() === "") {
    amount = undefined; // moneyService will return VALIDATION_ERROR
  } else {
    const n = Number(amountRaw);
    if (!Number.isFinite(n)) {
      return res.status(400).send(
        xmlHelper.buildErrorXml({
          code: "INVALID_TYPE",
          message: "'amount' must be a finite number",
          details: { received: amountRaw },
        })
      );
    }
    amount = n;
  }

  const result = await moneyService.executeSendMoney({
    senderUser: sender,
    to,
    amount,
    note,
    reference,
    idempotencyKey,
  });

  if (result.body && result.body.success) {
    return res.status(result.statusCode).send(xmlHelper.buildSendMoneyResponseXml(result.body));
  }

  // error -> <error> XML with details = body minus { success, error, message }
  const b = result.body || {};
  const details = {};
  Object.keys(b).forEach((k) => {
    if (!["success", "error", "message"].includes(k)) details[k] = b[k];
  });
  return res.status(result.statusCode).send(
    xmlHelper.buildErrorXml({ code: b.error, message: b.message, details })
  );
});

// ============================================
//  CLEAN INTERNAL XML ENDPOINTS (Phase 8A)
//  Same strict order as /internal/money/send:
//  admin-gate (middleware) -> well-formedness -> <auth> -> DB -> per-user outage
// ============================================

// Shared gate: well-formedness + <auth> + DB check. Returns {ok} or {status, xml}.
function xmlAuthGate(xmlBody, rootTag) {
  if (!xmlHelper.isWellFormedBasicXml(xmlBody, rootTag)) {
    return { status: 400, xml: xmlHelper.buildErrorXml({ code: "INVALID_XML", message: "Request body is missing or not well-formed XML" }) };
  }
  const authSection = xmlHelper.extractSection(xmlBody, "auth");
  const u = authSection ? xmlHelper.extractTag(authSection, "username") : null;
  const p = authSection ? xmlHelper.extractTag(authSection, "password") : null;
  if (!authSection || !u || !p) {
    return { status: 401, xml: xmlHelper.buildErrorXml({ code: "XML_AUTH_REQUIRED", message: "<auth><username> and <auth><password> are required" }) };
  }
  if (xmlHelper.unescapeXml(u) !== process.env.XML_API_USERNAME || xmlHelper.unescapeXml(p) !== process.env.XML_API_PASSWORD) {
    return { status: 403, xml: xmlHelper.buildErrorXml({ code: "INVALID_XML_CREDENTIALS", message: "Invalid XML API credentials" }) };
  }
  if (mongoose.connection.readyState !== 1) {
    return { status: 503, xml: xmlHelper.buildErrorXml({ code: "DATABASE_DISCONNECTED", message: "Database is disconnected", dbConnectedBit: 0, dbDisconnectedBit: 1 }) };
  }
  return { ok: true };
}

// Convert a service error body into <error> XML.
function errFromBody(body) {
  const details = {};
  Object.keys(body).forEach((k) => {
    if (!["success", "error", "message"].includes(k)) details[k] = body[k];
  });
  return xmlHelper.buildErrorXml({ code: body.error, message: body.message, details });
}

// Validate an <actor> block (username + phone + active) incl. per-user outage.
// Returns {user} or {status, xml}.
async function resolveActor(xmlBody) {
  const actorSection = xmlHelper.extractSection(xmlBody, "actor");
  const uRaw = actorSection ? xmlHelper.extractTag(actorSection, "username") : null;
  const pRaw = actorSection ? xmlHelper.extractTag(actorSection, "phone") : null;
  if (!actorSection || !uRaw || !pRaw) {
    return { status: 400, xml: xmlHelper.buildErrorXml({ code: "ACTOR_REQUIRED", message: "<actor><username> and <actor><phone> are required" }) };
  }
  const username = xmlHelper.unescapeXml(uRaw);
  const phone = xmlHelper.unescapeXml(pRaw);
  if (!/^07\d{8}$/.test(phone)) {
    return { status: 400, xml: xmlHelper.buildErrorXml({ code: "INVALID_PHONE_FORMAT", message: "Phone must be a valid 10-digit number starting with 07" }) };
  }
  if (serverState.getUserShutDownByPhone(phone) || serverState.getUserShutDownByUsername(username)) {
    return { status: 503, xml: xmlHelper.buildErrorXml({ code: "USER_SERVER_SHUTDOWN", message: "This user session is shut down.", scope: "user-only", dbConnectedBit: 0, dbDisconnectedBit: 1 }) };
  }
  const user = await User.findOne({ username });
  if (!user) return { status: 404, xml: xmlHelper.buildErrorXml({ code: "USER_NOT_FOUND", message: `User '${username}' not found` }) };
  if (user.phone !== phone) return { status: 403, xml: xmlHelper.buildErrorXml({ code: "ACTOR_MISMATCH", message: "Actor phone does not match the user record" }) };
  if (user.status !== "active") return { status: 403, xml: xmlHelper.buildErrorXml({ code: "ACCOUNT_DEACTIVATED", message: "This account has been deactivated" }) };
  return { user };
}

// --- 3a. POST /internal/user/lookup ---
app.post("/internal/user/lookup", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "userLookupRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);

  const lookupSection = xmlHelper.extractSection(xmlBody, "lookup");
  const unameRaw = lookupSection ? xmlHelper.extractTag(lookupSection, "username") : null;
  if (!unameRaw) return res.status(400).send(xmlHelper.buildErrorXml({ code: "VALIDATION_ERROR", message: "<lookup><username> is required" }));
  const username = xmlHelper.unescapeXml(unameRaw);

  if (serverState.getUserShutDownByUsername(username)) {
    return res.status(503).send(xmlHelper.buildErrorXml({ code: "USER_SERVER_SHUTDOWN", message: "This user session is shut down.", scope: "user-only", dbConnectedBit: 0, dbDisconnectedBit: 1 }));
  }

  const result = await requestService.lookupUser(username);
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildUserLookupResponseXml(result.body.data));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// --- 3b. POST /internal/money/request ---
app.post("/internal/money/request", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "createMoneyRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);

  const actor = await resolveActor(xmlBody);
  if (!actor.user) return res.status(actor.status).send(actor.xml);

  const reqSection = xmlHelper.extractSection(xmlBody, "request");
  const fromRaw = reqSection ? xmlHelper.extractTag(reqSection, "from") : null;
  const amountRaw = reqSection ? xmlHelper.extractTag(reqSection, "amount") : null;
  const noteRaw = reqSection ? xmlHelper.extractTag(reqSection, "note") : null;
  const refRaw = reqSection ? xmlHelper.extractTag(reqSection, "reference") : null;
  const expRaw = reqSection ? xmlHelper.extractTag(reqSection, "expiresInSeconds") : null;

  const from = fromRaw !== null ? xmlHelper.unescapeXml(fromRaw) : undefined;
  const note = noteRaw !== null ? xmlHelper.unescapeXml(noteRaw) : undefined;
  const reference = refRaw !== null ? xmlHelper.unescapeXml(refRaw) : undefined;

  let amount;
  if (amountRaw === null || amountRaw.trim() === "") amount = undefined;
  else {
    const n = Number(amountRaw);
    if (!Number.isFinite(n)) return res.status(400).send(xmlHelper.buildErrorXml({ code: "INVALID_TYPE", message: "'amount' must be a finite number", details: { received: amountRaw } }));
    amount = n;
  }

  let expiresInSeconds;
  if (expRaw !== null && expRaw.trim() !== "") expiresInSeconds = Number(expRaw);

  const result = await requestService.createMoneyRequest({ requester: actor.user, from, amount, note, reference, expiresInSeconds });
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildCreateMoneyRequestResponseXml(result.body.data));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// --- 3c. POST /internal/money/request/lookup ---
app.post("/internal/money/request/lookup", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "requestLookupRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);

  // No per-user check (only a requestId is supplied; admin gate still applies).
  const lookupSection = xmlHelper.extractSection(xmlBody, "lookup");
  const ridRaw = lookupSection ? xmlHelper.extractTag(lookupSection, "requestId") : null;
  if (!ridRaw) return res.status(400).send(xmlHelper.buildErrorXml({ code: "VALIDATION_ERROR", message: "<lookup><requestId> is required" }));

  const result = await requestService.lookupRequest(xmlHelper.unescapeXml(ridRaw));
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildRequestLookupResponseXml(result.body.data));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// --- 3d. POST /internal/money/request/respond ---
app.post("/internal/money/request/respond", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "respondMoneyRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);

  const actor = await resolveActor(xmlBody);
  if (!actor.user) return res.status(actor.status).send(actor.xml);

  const respSection = xmlHelper.extractSection(xmlBody, "response");
  const ridRaw = respSection ? xmlHelper.extractTag(respSection, "requestId") : null;
  const actionRaw = respSection ? xmlHelper.extractTag(respSection, "action") : null;
  const amountRaw = respSection ? xmlHelper.extractTag(respSection, "amount") : null;
  if (!ridRaw) return res.status(400).send(xmlHelper.buildErrorXml({ code: "VALIDATION_ERROR", message: "<response><requestId> is required" }));

  const requestId = xmlHelper.unescapeXml(ridRaw);
  const action = actionRaw !== null ? xmlHelper.unescapeXml(actionRaw).trim() : null;

  let amount;
  if (amountRaw === null || amountRaw.trim() === "") amount = undefined;
  else {
    const n = Number(amountRaw);
    if (!Number.isFinite(n)) return res.status(400).send(xmlHelper.buildErrorXml({ code: "INVALID_TYPE", message: "'amount' must be a finite number", details: { received: amountRaw } }));
    amount = n;
  }

  const result = await requestService.respondMoneyRequest({ actor: actor.user, requestId, action, amount });
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildRespondMoneyRequestResponseXml(result.body.data));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// --- 3e. POST /internal/money/history ---
app.post("/internal/money/history", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "moneyHistoryRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);

  const querySection = xmlHelper.extractSection(xmlBody, "query");
  const unameRaw = querySection ? xmlHelper.extractTag(querySection, "username") : null;
  if (!unameRaw) return res.status(400).send(xmlHelper.buildErrorXml({ code: "VALIDATION_ERROR", message: "<query><username> is required" }));
  const username = xmlHelper.unescapeXml(unameRaw);

  if (serverState.getUserShutDownByUsername(username)) {
    return res.status(503).send(xmlHelper.buildErrorXml({ code: "USER_SERVER_SHUTDOWN", message: "This user session is shut down.", scope: "user-only", dbConnectedBit: 0, dbDisconnectedBit: 1 }));
  }

  const pageRaw = querySection ? xmlHelper.extractTag(querySection, "page") : null;
  const limitRaw = querySection ? xmlHelper.extractTag(querySection, "limit") : null;
  const result = await requestService.getHistory({ username, pageRaw, limitRaw });
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildHistoryResponseXml(result.body.data));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// ============================================
//  E-VOUCHER XML ENDPOINTS (Phase 9A)
//  Same strict order: admin-gate (middleware) -> well-formedness -> <auth>
//  -> DB -> <actor> validation (incl. per-user outage).
// ============================================

// --- POST /internal/evouchers/list ---
app.post("/internal/evouchers/list", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "listEVouchersRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);
  const actor = await resolveActor(xmlBody);
  if (!actor.user) return res.status(actor.status).send(actor.xml);

  const f = xmlHelper.extractSection(xmlBody, "filter");
  const filter = {};
  if (f) {
    const cat = xmlHelper.extractTag(f, "category");
    const prod = xmlHelper.extractTag(f, "product");
    const status = xmlHelper.extractTag(f, "status");
    const search = xmlHelper.extractTag(f, "search");
    if (cat) filter.category = xmlHelper.unescapeXml(cat);
    if (prod) filter.product = xmlHelper.unescapeXml(prod);
    if (status) filter.status = xmlHelper.unescapeXml(status);
    if (search) filter.search = xmlHelper.unescapeXml(search);
  }

  const result = await evoucherService.listVouchers(filter);
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildListEVouchersResponseXml(result.body.data.vouchers));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// --- POST /internal/evouchers/get ---
app.post("/internal/evouchers/get", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "getEVoucherRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);
  const actor = await resolveActor(xmlBody);
  if (!actor.user) return res.status(actor.status).send(actor.xml);

  const q = xmlHelper.extractSection(xmlBody, "query");
  const vidRaw = q ? xmlHelper.extractTag(q, "voucherId") : null;
  if (!vidRaw) return res.status(400).send(xmlHelper.buildErrorXml({ code: "VALIDATION_ERROR", message: "<query><voucherId> is required" }));

  const result = await evoucherService.getVoucher(xmlHelper.unescapeXml(vidRaw));
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildGetEVoucherResponseXml(result.body.data.voucher));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// --- POST /internal/evouchers/purchase ---
app.post("/internal/evouchers/purchase", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "purchaseEVoucherRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);
  const actor = await resolveActor(xmlBody);
  if (!actor.user) return res.status(actor.status).send(actor.xml);

  const p = xmlHelper.extractSection(xmlBody, "purchase");
  const vidRaw = p ? xmlHelper.extractTag(p, "voucherId") : null;
  if (!vidRaw) return res.status(400).send(xmlHelper.buildErrorXml({ code: "VALIDATION_ERROR", message: "<purchase><voucherId> is required" }));
  const voucherId = xmlHelper.unescapeXml(vidRaw);

  const promoRaw = p ? xmlHelper.extractTag(p, "promoCode") : null;
  const promoCode = promoRaw !== null ? xmlHelper.unescapeXml(promoRaw) : undefined;
  const idemRaw = p ? xmlHelper.extractTag(p, "idempotencyKey") : null;
  const idempotencyKey = idemRaw !== null ? xmlHelper.unescapeXml(idemRaw) : undefined;

  const result = await evoucherService.purchaseVoucher({ senderUser: actor.user, voucherId, promoCode, idempotencyKey });
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildPurchaseEVoucherResponseXml(result.body.data, result.body.idempotentReplay));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// --- POST /internal/evouchers/my-vouchers ---
app.post("/internal/evouchers/my-vouchers", async (req, res) => {
  res.set("Content-Type", "application/xml");
  const xmlBody = typeof req.body === "string" ? req.body : "";
  const gate = xmlAuthGate(xmlBody, "myEVouchersRequest");
  if (!gate.ok) return res.status(gate.status).send(gate.xml);
  const actor = await resolveActor(xmlBody);
  if (!actor.user) return res.status(actor.status).send(actor.xml);

  const q = xmlHelper.extractSection(xmlBody, "query");
  const pidRaw = q ? xmlHelper.extractTag(q, "purchaseId") : null;

  if (pidRaw) {
    const result = await evoucherService.getUserPurchase(actor.user._id, xmlHelper.unescapeXml(pidRaw));
    if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildMyEVoucherDetailResponseXml(result.body.data.purchase));
    return res.status(result.statusCode).send(errFromBody(result.body));
  }

  const result = await evoucherService.listUserPurchases(actor.user._id);
  if (result.body.success) return res.status(result.statusCode).send(xmlHelper.buildMyEVouchersResponseXml(result.body.data.purchases));
  return res.status(result.statusCode).send(errFromBody(result.body));
});

// ============================================
//  Helper: بناء رسالة خطأ بـ XML مع تفاصيل
// ============================================
function buildErrorXml(code, message, details) {
  const builder = new Builder({ rootName: "error", headless: false });
  const obj = { code, message };
  if (details) {
    obj.details = details;
  }
  return builder.buildObject(obj);
}

// Outage-state error XML with explicit DB bits
function buildStateXml(code, scope, message) {
  const builder = new Builder({ rootName: "error", headless: false });
  return builder.buildObject({
    code,
    scope,
    dbConnectedBit: 0,
    dbDisconnectedBit: 1,
    message,
  });
}

// ============================================
//  Handle 404
// ============================================
app.use((req, res) => {
  res.set("Content-Type", "application/xml");
  res.status(404).send(buildErrorXml(
    "ROUTE_NOT_FOUND",
    `${req.method} ${req.path} does not exist`,
    {
      availableEndpoints:
        "POST /internal/account, POST /internal/money/send, POST /internal/user/lookup, " +
        "POST /internal/money/request, POST /internal/money/request/lookup, " +
        "POST /internal/money/request/respond, POST /internal/money/history, " +
        "POST /internal/evouchers/list, POST /internal/evouchers/get, " +
        "POST /internal/evouchers/purchase, POST /internal/evouchers/my-vouchers, GET /api/server/health",
      contentType: "application/xml",
    }
  ));
});

// ============================================
//  START SERVER
// ============================================
// Internal XML service port. NEVER use process.env.PORT here — on Render that is
// the public web port and would collide (EADDRINUSE) with the gateway.
const PORT = process.env.INTERNAL_PORT || 4000;
app.listen(PORT, () => {
  console.log(`\n  Internal Service (XML - NO AUTHENTICATION!)`);
  console.log(`  Running on: http://localhost:${PORT}`);
  console.log(`  ----------------------------------------`);
  console.log(`  Endpoints:`);
  console.log(`    POST /internal/account                (XML in, XML out)`);
  console.log(`    POST /internal/money/send             (protected XML Send Money)`);
  console.log(`    POST /internal/user/lookup            (profile + live balance)`);
  console.log(`    POST /internal/money/request          (create money request)`);
  console.log(`    POST /internal/money/request/lookup   (lookup request by id)`);
  console.log(`    POST /internal/money/request/respond  (accept / reject)`);
  console.log(`    POST /internal/money/history          (paginated transactions)`);
  console.log(`    POST /internal/evouchers/list         (catalog, masked)`);
  console.log(`    POST /internal/evouchers/get          (one voucher, masked)`);
  console.log(`    POST /internal/evouchers/purchase     (buy 1, promo + idempotency)`);
  console.log(`    POST /internal/evouchers/my-vouchers  (purchases / detail)`);
  console.log(`    GET  /api/server/health`);
  console.log(`  ----------------------------------------`);
  console.log(`  WARNING: No security on this service!`);
  console.log(`  ----------------------------------------\n`);
});
