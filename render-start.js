
const { spawn } = require("child_process");
const http = require("http");
const path = require("path");
const serverState = require("./utils/serverState");

const INTERNAL_PORT = process.env.INTERNAL_PORT || 4000;
const INTERNAL_HOST = "127.0.0.1";
const READINESS_TIMEOUT_MS = 30000;
const READINESS_INTERVAL_MS = 500;

let shuttingDown = false;
const children = [];

console.log("============================================");
console.log("  Wallet API - Render single-service launcher");
console.log("============================================\n");


serverState.resetAll();
console.log("  [state] shutdown flags reset\n");


function killAll(signal) {
  for (const c of children) {
    try {
      if (c && !c.killed) c.kill(signal || "SIGTERM");
    } catch (_) {}
  }
}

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


function waitForInternalReady() {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + READINESS_TIMEOUT_MS;

    const attempt = () => {
      if (shuttingDown) return;
      const req = http.get(
        { host: INTERNAL_HOST, port: INTERNAL_PORT, path: "/api/server/health", timeout: 2000 },
        (res) => {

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

const internalEnv = { ...process.env, INTERNAL_PORT: String(INTERNAL_PORT) };
delete internalEnv.PORT;

const internal = spawn("node", [path.join(__dirname, "internal-service.js")], {
  stdio: "inherit",
  env: internalEnv,
});
children.push(internal);
wireCrashGuard(internal, "internal-service.js");


waitForInternalReady()
  .then(() => {
    if (shuttingDown) return;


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


function handleSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  [${signal}] shutting down both child processes...`);
  killAll(signal);

  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGTERM", () => handleSignal("SIGTERM"));
process.on("SIGINT", () => handleSignal("SIGINT"));
