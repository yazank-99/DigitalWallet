// ============================================
//  START ALL SERVERS
//  يشغّل الـ Gateway والـ Internal Service والـ Buggy API معاً
//  أمر واحد: node start.js
// ============================================

const { spawn } = require("child_process");
const path = require("path");
const serverState = require("./utils/serverState");

console.log("============================================");
console.log("  Wallet API Demo - Starting...");
console.log("============================================\n");

// Clear any stale shutdown flags from a previous run before launching the servers
serverState.resetAll();
console.log("  [state] shutdown flags reset\n");

// تشغيل الـ Gateway (Port 3000)
const gateway = spawn("node", [path.join(__dirname, "gateway.js")], {
  stdio: "inherit",
});

// تشغيل الـ Internal Service (Port 4000)
const internal = spawn("node", [path.join(__dirname, "internal-service.js")], {
  stdio: "inherit",
});

// تشغيل الـ Buggy API (Port 5000)
const buggy = spawn("node", [path.join(__dirname, "buggy-api.js")], {
  stdio: "inherit",
});

const children = [gateway, internal, buggy];

function killAll() {
  for (const c of children) {
    try { c.kill(); } catch (_) {}
  }
}

// إذا أحد السيرفرات وقف
gateway.on("close", (code) => {
  console.log(`Gateway stopped with code ${code}`);
  killAll();
});

internal.on("close", (code) => {
  console.log(`Internal service stopped with code ${code}`);
  killAll();
});

buggy.on("close", (code) => {
  console.log(`Buggy API stopped with code ${code}`);
  killAll();
});

// Ctrl+C يوقف الكل
process.on("SIGINT", () => {
  console.log("\n Shutting down all servers...");
  killAll();
  process.exit();
});
