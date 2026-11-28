/* ============================================================
   Digital Wallet — shared live API client (Port 3000 gateway)
   Same-origin by default; override with window.WALLET_API_BASE if hosted.
   ============================================================ */
(function () {
  const API_BASE = window.WALLET_API_BASE || "";
  const SS = window.sessionStorage;

  function ssGet(k) { try { return SS.getItem(k); } catch (e) { return null; } }
  function ssSet(k, v) { try { SS.setItem(k, v); } catch (e) {} }
  function ssDel(k) { try { SS.removeItem(k); } catch (e) {} }

  function getToken() { return ssGet("walletToken"); }
  function setToken(t) { ssSet("walletToken", t); }

  function getPending() { try { return JSON.parse(ssGet("walletPendingAuth") || "null"); } catch (e) { return null; } }
  function setPending(o) { ssSet("walletPendingAuth", JSON.stringify(o)); }
  function clearPending() { ssDel("walletPendingAuth"); }

  function getUser() { try { return JSON.parse(ssGet("walletUser") || "null"); } catch (e) { return null; } }
  function setUser(o) { ssSet("walletUser", JSON.stringify(o)); }

  // The auth flow (request-otp → verify-otp → login) shares ONE public-token
  // session on the server, so we cache and reuse the same public token.
  function getPublicToken() { return ssGet("walletPublicToken"); }
  function setPublicToken(t) { ssSet("walletPublicToken", t); }
  function clearPublicToken() { ssDel("walletPublicToken"); }

  async function ensurePublicToken() {
    let t = getPublicToken();
    if (t) return t;
    const res = await fetch(API_BASE + "/api/auth/public-token", { method: "POST" });
    const j = await res.json().catch(() => ({}));
    t = j && j.data && j.data.publicToken;
    if (t) setPublicToken(t);
    return t;
  }

  function clearSession() {
    ["walletToken", "walletPendingAuth", "walletUser", "walletPublicToken"].forEach(ssDel);
  }

  async function apiRequest(path, opts) {
    opts = opts || {};
    const headers = Object.assign({}, opts.headers || {});
    let body = opts.body;
    if (body !== undefined && body !== null && typeof body !== "string") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    if (opts.authMode === "public") {
      const pt = await ensurePublicToken();
      if (pt) headers["X-Public-Token"] = pt;
    } else if (opts.authMode === "bearer") {
      const tk = getToken();
      if (tk) headers["Authorization"] = "Bearer " + tk;
    }

    let res;
    try {
      res = await fetch(API_BASE + path, { method: opts.method || "GET", headers, body });
    } catch (e) {
      return { ok: false, status: 0, networkError: true, body: { message: "Service temporarily unavailable" } };
    }
    let data = {};
    try { data = await res.json(); } catch (e) { data = {}; }

    // Auto-handle expired/invalid bearer session on the dashboard
    if (res.status === 401 && opts.authMode === "bearer") {
      clearSession();
      if (typeof window.walletToast === "function") walletToast("Session expired. Please sign in again.", "error");
      setTimeout(function () { location.replace("/index.html"); }, 500);
    }
    return { ok: res.ok, status: res.status, body: data };
  }

  // Clean, user-friendly message (never leaks status codes / JSON / paths)
  function message(result, fallback) {
    if (result && result.body && result.body.message) return result.body.message;
    if (result && (result.networkError || result.status === 0 || result.status === 502 || result.status === 503)) {
      return "Service temporarily unavailable";
    }
    return fallback || "Something went wrong. Please try again";
  }

  // Disable a button while a request is in flight (prevents double-submits)
  function busy(btn, isBusy, busyLabel) {
    if (!btn) return;
    if (isBusy) {
      btn.dataset.prevLabel = btn.dataset.prevLabel || btn.innerHTML;
      btn.disabled = true;
      if (busyLabel) btn.innerHTML = busyLabel;
    } else {
      btn.disabled = false;
      if (btn.dataset.prevLabel) { btn.innerHTML = btn.dataset.prevLabel; delete btn.dataset.prevLabel; }
    }
  }

  window.WalletAPI = {
    API_BASE,
    apiRequest,
    ensurePublicToken,
    getToken, setToken,
    getPending, setPending, clearPending,
    getUser, setUser,
    getPublicToken, setPublicToken, clearPublicToken,
    clearSession,
    message,
    busy,
  };
})();
