
const { spawn } = require("child_process");
const path = require("path");
const serverState = require("./utils/serverState");

console.log("============================================");
console.log("  Wallet API Demo - Starting...");
console.log("============================================\n");


serverState.resetAll();
console.log("  [state] shutdown flags reset\n");


const gateway = spawn("node", [path.join(__dirname, "gateway.js")], {
  stdio: "inherit",
});


const internal = spawn("node", [path.join(__dirname, "internal-service.js")], {
  stdio: "inherit",
});


const buggy = spawn("node", [path.join(__dirname, "buggy-api.js")], {
  stdio: "inherit",
});

const children = [gateway, internal, buggy];

function killAll() {
  for (const c of children) {
    try { c.kill(); } catch (_) {}
  }
}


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


process.on("SIGINT", () => {
  console.log("\n Shutting down all servers...");
  killAll();
  process.exit();
});
