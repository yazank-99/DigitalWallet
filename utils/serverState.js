// ============================================
//  SHARED SERVER STATE (outage simulation)
//  A JSON file in the project root shared by ALL 3 servers so they agree on
//  global admin shutdown and per-user shutdown state across separate processes.
// ============================================

const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", ".server-shutdown.json");

function initialState() {
  return { adminShutdown: false, adminShutdownAt: null, userShutdowns: {} };
}

function read() {
  try {
    const raw = fs.readFileSync(FILE, "utf8");
    const state = JSON.parse(raw);
    if (!state.userShutdowns) state.userShutdowns = {};
    if (typeof state.adminShutdown !== "boolean") state.adminShutdown = false;
    if (state.adminShutdownAt === undefined) state.adminShutdownAt = null;
    return state;
  } catch (_) {
    return initialState();
  }
}

function write(state) {
  fs.writeFileSync(FILE, JSON.stringify(state, null, 2));
}

// ---- Admin (global) shutdown ----
function isAdminShutDown() {
  return read().adminShutdown === true;
}

function setAdminShutDown() {
  const state = read();
  state.adminShutdown = true;
  state.adminShutdownAt = new Date().toISOString();
  write(state);
}

function clearAdminShutDown() {
  const state = read();
  state.adminShutdown = false;
  state.adminShutdownAt = null;
  write(state);
}

function getAdminShutDownInfo() {
  const state = read();
  return { adminShutdown: state.adminShutdown, adminShutdownAt: state.adminShutdownAt };
}

// ---- Per-user shutdown ----
function setUserShutDown({ userId, username, phone }) {
  const state = read();
  state.userShutdowns[userId] = {
    userId,
    username,
    phone,
    dbDisconnectedBit: 1,
    shutdownAt: new Date().toISOString(),
  };
  write(state);
}

function clearUserShutDown(userId) {
  const state = read();
  delete state.userShutdowns[userId];
  write(state);
}

function getUserShutDownById(userId) {
  const state = read();
  return state.userShutdowns[userId] || null;
}

function getUserShutDownByPhone(phone) {
  const state = read();
  return Object.values(state.userShutdowns).find((u) => u.phone === phone) || null;
}

function getUserShutDownByUsername(username) {
  const state = read();
  return Object.values(state.userShutdowns).find((u) => u.username === username) || null;
}

function getUserShutDownCount() {
  const state = read();
  return Object.keys(state.userShutdowns).length;
}

// ---- Reset ----
function resetAll() {
  write(initialState());
}

module.exports = {
  isAdminShutDown,
  setAdminShutDown,
  clearAdminShutDown,
  getAdminShutDownInfo,
  setUserShutDown,
  clearUserShutDown,
  getUserShutDownById,
  getUserShutDownByPhone,
  getUserShutDownByUsername,
  getUserShutDownCount,
  resetAll,
};
