/**
 * The pairing prompt: a six-digit box this machine can be asked to show.
 *
 * Served by the gateway at a stable path and self-contained — its own stylesheet
 * included — because the one thing learned the hard way is that this must not
 * depend on anything else having been loaded:
 *
 *   1. the host puts a `<script src>` for it in the document it serves, and
 *   2. the plugin's client bundle asks for the same file when it applies.
 *
 * Two tracks for one script. Each can fail on its own: the document may be
 * fetched before the plugin's HTML tap is registered, and a component mounted
 * through a slot may never mount at all (the first version of this prompt was
 * one, and it never appeared). Whichever track arrives first starts the watcher;
 * the global latch makes the second a no-op.
 *
 * The decision is not made here. The gateway rations hand-outs and refuses
 * callers that are not this machine; this script only draws the box and posts
 * the digits.
 */

(function () {
  "use strict";

  if (window.__dshrPairPrompt === true) return;
  window.__dshrPairPrompt = true;

  var STYLE =
    ".dshr-modal{position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;" +
    "justify-content:center;padding:20px;background:rgba(8,10,14,.62);" +
    "-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);" +
    "font:14px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif}" +
    ".dshr-modal-card{width:100%;max-width:360px;padding:22px 20px;border-radius:16px;" +
    "border:1px solid #2c3441;background:#161a21;color:#e7ebf3;box-shadow:0 18px 48px rgba(0,0,0,.5)}" +
    ".dshr-modal-card h2{margin:0 0 8px;font-size:17px}" +
    ".dshr-modal-card p{margin:0 0 14px;font-size:13px;color:#8b95a7}" +
    ".dshr-modal-card input{width:100%;height:48px;padding:0 14px;box-sizing:border-box;" +
    "font:600 21px/1 ui-monospace,Menlo,monospace;letter-spacing:.32em;text-indent:.32em;" +
    "text-align:center;color:#e7ebf3;background:#0f1115;border:1px solid #3a4455;border-radius:10px}" +
    ".dshr-modal-card input:focus{outline:none;border-color:#3f63f5}" +
    ".dshr-modal-err{min-height:18px;margin-top:8px;font-size:12.5px;color:#ff7a7a}" +
    ".dshr-modal-actions{display:flex;gap:10px;margin-top:6px}" +
    ".dshr-modal-actions button{flex:1;height:40px;border-radius:9px;font:inherit;font-weight:600;cursor:pointer}" +
    ".dshr-primary{border:1px solid #3f63f5;background:#3f63f5;color:#ffffff}" +
    ".dshr-ghost{border:1px solid #3a4455;background:#1c2333;color:#e8ecf5;font-weight:500}" +
    ".dshr-modal-actions button:disabled{opacity:.6;cursor:default}";

  /** Wire reasons, in words: `too-many-attempts` is not a thing to show a person. */
  var ERRORS = {
    "wrong-code": "配对码不对，看手机上那 6 位。",
    "code-expired": "这个配对码已经失效了，在手机上刷新页面拿一个新的。",
    "too-many-attempts": "错太多次了，这个码已经作废；在手机上刷新页面拿一个新的。",
    "bad-envelope": "配对请求格式不对，再试一次。",
    "link-down": "还没连上远端，等链路恢复再试。",
    "timeout": "远端没有回应，稍后再试。"
  };

  function ensureStyle() {
    if (document.getElementById("dshr-pair-style") !== null) return;
    var style = document.createElement("style");
    style.id = "dshr-pair-style";
    style.textContent = STYLE;
    (document.head || document.body).appendChild(style);
  }

  function close() {
    var overlay = document.getElementById("dshr-pair-modal");
    if (overlay !== null && overlay.parentNode !== null) overlay.parentNode.removeChild(overlay);
  }

  /**
   * Draw the six-digit box.
   *
   * Submission happens on the sixth digit: the code is exactly six, and making
   * someone reach for a button after typing six digits earns nothing.
   */
  function show(reason) {
    if (document.getElementById("dshr-pair-modal") !== null) return;
    if (document.body === null || document.body === undefined) return;
    ensureStyle();

    var overlay = document.createElement("div");
    overlay.id = "dshr-pair-modal";
    overlay.className = "dshr-modal";
    overlay.innerHTML =
      '<div class="dshr-modal-card" role="dialog" aria-modal="true">' +
        "<h2>" + (reason === "expired" ? "访问密钥已过期" : "远端需要配对") + "</h2>" +
        "<p>" + (reason === "expired"
          ? "公网入口已经打不开了。在手机上打开公网地址，登录后页面会显示一个 6 位配对码——把它填进来。"
          : "远端还没有这台机器的访问密钥。在手机上打开公网地址，登录后页面会显示一个 6 位配对码。") + "</p>" +
        '<input id="dshr-pair-input" inputmode="numeric" autocomplete="one-time-code" ' +
          'maxlength="6" placeholder="000000" aria-label="6 位配对码">' +
        '<div class="dshr-modal-err" id="dshr-pair-err"></div>' +
        '<div class="dshr-modal-actions">' +
          '<button type="button" class="dshr-ghost" id="dshr-pair-later">稍后</button>' +
          '<button type="button" class="dshr-primary" id="dshr-pair-go">配对</button>' +
        "</div>" +
      "</div>";

    document.body.appendChild(overlay);

    var input = overlay.querySelector("#dshr-pair-input");
    var error = overlay.querySelector("#dshr-pair-err");
    var go = overlay.querySelector("#dshr-pair-go");
    var busy = false;
    try { input.focus(); } catch (ignored) { /* not focusable yet */ }

    function submit() {
      if (busy) return;
      var code = String(input.value || "").replace(/\D/gu, "").slice(0, 6);
      if (code.length !== 6) {
        error.textContent = "配对码是手机上显示的 6 位数字";
        return;
      }
      busy = true;
      go.disabled = true;
      go.textContent = "配对中…";
      fetch("/remote/api/pair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: code })
      })
        .then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            if (response.ok && data && data.ok === true) return true;
            throw new Error((data && (data.reason || data.error)) || "HTTP " + response.status);
          });
        })
        .then(function () {
          // The gateway has already cleared the instruction; the next poll sees
          // that, and nothing further happens here.
          close();
        })
        .catch(function (e) {
          busy = false;
          go.disabled = false;
          go.textContent = "配对";
          input.value = "";
          error.textContent = ERRORS[e.message] || "配对失败：" + e.message;
          try { input.focus(); } catch (ignored) { /* not focusable */ }
        });
    }

    go.addEventListener("click", submit);
    input.addEventListener("input", function () {
      var digits = String(input.value || "").replace(/\D/gu, "").slice(0, 6);
      if (digits !== input.value) input.value = digits;
      error.textContent = "";
      if (digits.length === 6) submit();
    });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter") submit();
    });
    overlay.querySelector("#dshr-pair-later").addEventListener("click", close);
    // Clicking the scrim dismisses, like every other modal in the app.
    overlay.addEventListener("click", function (event) {
      if (event.target === overlay) close();
    });
  }

  /**
   * Ask the gateway whether the edge wants a code, and keep asking.
   *
   * Six seconds is below the interval at which a person notices a dialog is
   * late. A page that is told it is not this machine stops asking — every
   * request from a phone wakes the relay object.
   */
  function start() {
    var timer = null;
    var stopped = false;
    /** The instruction the open dialog belongs to. */
    var stamp = 0;

    function stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
    }

    function tick() {
      fetch("/remote/api/pair-state", { credentials: "same-origin" })
        .then(function (response) { return response.ok ? response.json() : null; })
        .then(function (data) {
          if (stopped || data === null) return;
          if (data.local !== true) { stop(); return; }
          var open = document.getElementById("dshr-pair-modal");
          if (data.needed === true) {
            stamp = data.since;
            if (open === null) show(data.reason);
            return;
          }
          // Not handed one now. Close only when the instruction is gone or has
          // been replaced — "already shown" must not pull the box away while
          // someone is typing six digits.
          if (open !== null && data.since !== stamp) close();
        })
        .catch(function () {
          // A failed poll says nothing about the pairing; keep waiting.
        });
    }

    tick();
    timer = setInterval(tick, 6000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
