// ============================================
//  SINGLE-SERVICE LAUNCHER FOR RENDER (Free Tier)
//  Runs BOTH processes inside one Node.js Web Service:
//    1. internal-service.js  -> INTERNAL_PORT (4000), internal-only
//    2. gateway.js           -> process.env.PORT (public, injected by Render)
//
//  Does NOT run buggy-api.js or seed.js.
//  Boots clean, waits for the internal service, then starts the gateway.
//  If either child crashes unexpectedly, the whole service exits(1) so Render
//  restarts it instead of lingering in a broken 502 state.
// ============================================

const { spawn } = require("child_process");
const http = require("http");
const path = require("path");
const serverState = require("./utils/serverState");

const INTERNAL_PORT = process.env.INTERNAL_PORT || 4000;
const INTERNAL_HOST = "127.0.0.1";
const READINESS_TIMEOUT_MS = 30000; // max time to wait for the internal service
const READINESS_INTERVAL_MS = 500;

let shuttingDown = false;
const children = [];

console.log("============================================");
console.log("  Wallet API - Render single-service launcher");
console.log("============================================\n");

// 1. Always boot in a clean state (matches start.js)
serverState.resetAll();
console.log("  [state] shutdown flags reset\n");

// ---- Graceful shutdown of all children ----
function killAll(signal) {
  for (const c of children) {
    try {
      if (c && !c.killed) c.kill(signal || "SIGTERM");
    } catch (_) {}
  }
}

// ---- Fail-fast crash guard ----
// If a child exits outside an intentional shutdown, take the whole service down
// so Render detects the crash and auto-restarts it.
function wireCrashGuard(child, label) {
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(
      `\n  [fatal] ${label} exited unexpectedly (code=${code}, signal=${signal}). ` +
        `Shutting down the service so Render can restart it.`
    );
    shuttingDown = true;
    killAll("SIGTERM");
    process.exit(1);
  });
  child.on("error", (err) => {
    if (shuttingDown) return;
    console.error(`\n  [fatal] Failed to spawn ${label}: ${err.message}`);
    shuttingDown = true;
    killAll("SIGTERM");
    process.exit(1);
  });
}

// ---- Poll the internal service until it responds (or time out) ----
function waitForInternalReady() {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + READINESS_TIMEOUT_MS;

    const attempt = () => {
      if (shuttingDown) return; // aborted by a crash
      const req = http.get(
        { host: INTERNAL_HOST, port: INTERNAL_PORT, path: "/api/server/health", timeout: 2000 },
        (res) => {
          // Any HTTP response means the socket is listening and handling requests.
          res.resume();
          console.log(`  [ready] internal service responding on ${INTERNAL_HOST}:${INTERNAL_PORT}\n`);
          resolve();
        }
      );
      req.on("error", retry);
      req.on("timeout", () => {
        req.destroy();
        retry();
      });
    };

    const retry = () => {
      if (Date.now() >= deadline) {
        return reject(new Error(`internal service did not become ready within ${READINESS_TIMEOUT_MS}ms`));
      }
      setTimeout(attempt, READINESS_INTERVAL_MS);
    };

    attempt();
  });
}

// ---- 2. Spawn internal-service.js first ----
// Force INTERNAL_PORT=4000 and strip PORT from its env so it can never
// accidentally bind to Render's public port.
const internalEnv = { ...process.env, INTERNAL_PORT: String(INTERNAL_PORT) };
delete internalEnv.PORT;

const internal = spawn("node", [path.join(__dirname, "internal-service.js")], {
  stdio: "inherit",
  env: internalEnv,
});
children.push(internal);
wireCrashGuard(internal, "internal-service.js");

// ---- 3. Wait for readiness, then spawn gateway.js ----
waitForInternalReady()
  .then(() => {
    if (shuttingDown) return;

    // Gateway inherits Render's PORT; default INTERNAL_XML_URL if unset.
    const gatewayEnv = { ...process.env };
    if (!gatewayEnv.INTERNAL_XML_URL) {
      gatewayEnv.INTERNAL_XML_URL = `http://${INTERNAL_HOST}:${INTERNAL_PORT}`;
    }

    const gateway = spawn("node", [path.join(__dirname, "gateway.js")], {
      stdio: "inherit",
      env: gatewayEnv,
    });
    children.push(gateway);
    wireCrashGuard(gateway, "gateway.js");
  })
  .catch((err) => {
    console.error(`\n  [fatal] ${err.message}`);
    shuttingDown = true;
    killAll("SIGTERM");
    process.exit(1);
  });

// ---- 5/6. Handle intentional shutdown signals from Render ----
function handleSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  [${signal}] shutting down both child processes...`);
  killAll(signal);
  // Give children a moment to exit cleanly, then force-exit.
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGTERM", () => handleSignal("SIGTERM"));
process.on("SIGINT", () => handleSignal("SIGINT"));
