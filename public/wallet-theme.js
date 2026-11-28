/* ============================================================
   Digital Wallet — shared theme + tiny UI helpers (NO backend)
   Theme persists in localStorage across all pages.
   ============================================================ */
(function () {
  var KEY = "walletTheme";

  var SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  var MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

  function current() {
    try { return localStorage.getItem(KEY) || "light"; } catch (e) { return "light"; }
  }
  function apply(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem(KEY, theme); } catch (e) {}
    updateIcons(theme);
  }
  function updateIcons(theme) {
    var t = theme || current();
    var btns = document.querySelectorAll(".theme-toggle");
    for (var i = 0; i < btns.length; i++) btns[i].innerHTML = t === "dark" ? SUN : MOON;
  }

  // apply immediately (head script may have set it already; keep in sync)
  apply(current());

  window.toggleTheme = function () {
    apply(current() === "dark" ? "light" : "dark");
  };

  // password show/hide
  var EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/></svg>';
  window.togglePwd = function (inputId, btn) {
    var inp = document.getElementById(inputId);
    if (!inp) return;
    var show = inp.type === "password";
    inp.type = show ? "text" : "password";
    btn.innerHTML = show ? EYE_OFF : EYE;
  };
  window.WALLET_EYE = EYE;

  // toast
  window.walletToast = function (message, type) {
    type = type || "success";
    var c = document.getElementById("toast-container");
    if (!c) {
      c = document.createElement("div");
      c.id = "toast-container";
      document.body.appendChild(c);
    }
    var icons = {
      success: '<path d="M20 6 9 17l-5-5"/>',
      error: '<path d="M18 6 6 18M6 6l12 12"/>',
      info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    };
    var el = document.createElement("div");
    el.className = "toast " + type;
    el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' + (icons[type] || icons.success) + "</svg><span>" + message + "</span>";
    c.appendChild(el);
    setTimeout(function () {
      el.style.transition = "opacity .35s, transform .35s";
      el.style.opacity = "0";
      el.style.transform = "translateX(20px)";
      setTimeout(function () { el.remove(); }, 350);
    }, 3000);
  };

  // set toggle icons once DOM is ready
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { updateIcons(); });
  } else {
    updateIcons();
  }
})();
