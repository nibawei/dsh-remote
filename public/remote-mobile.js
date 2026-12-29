/*
 * Mobile comfort layer for the dsh web GUI, injected by the dsh remote gateway.
 *
 * Two jobs, both of them things the GUI cannot know:
 *
 *   1. Touch target sizing for the icon rail. An earlier revision tried to
 *      convert the sidebar into a fixed overlay instead; that measurably broke
 *      the conversation pane's positioning (x=320, width=390 inside a 390px
 *      viewport), so the layout is left entirely to the GUI.
 *   2. The status ball, mounted on every page the gateway serves to a device
 *      that is not this machine. It is the only reachable UI for "which gate am
 *      I behind, is the link alive, and how do I sign out".
 *
 * The ball never polls. Every request from a phone travels through the relay and
 * wakes the Durable Object, so the status is asked for when the sheet is opened
 * — one request, and only when someone actually wants to know.
 */

(function () {
  "use strict";

  var MIN_TARGET = 44;

  /** Where the status endpoint lives on the gateway (see `apiStatus` in index.js). */
  var STATUS_URL = "/remote/api/status";

  /**
   * Where a sign-out posts.
   *
   * One URL for both gates on purpose: the Cloudflare Worker answers `/__logout`
   * itself before a request can reach this machine, and the gateway registers
   * the same path for the LAN and tunnel entries (it clears the plugin's own
   * cookie there). Falling back to a guess would mean a button that quietly
   * does nothing in one of the two modes.
   */
  var SIGN_OUT_URL = "/__logout";

  /** Remembered ball position, as an absolute top-left in CSS pixels. */
  var POSITION_KEY = "dshr-ball-position";

  /** Movement below this is a tap, not a drag. */
  var DRAG_SLOP = 6;

  /**
   * Give the icon rail's controls a finger-sized height.
   *
   * Height only, and that is not a detail: this used to set `minWidth` too,
   * which measured 35px-wide sidebar rows being stretched to 44 inside their
   * own 35px lane (clientWidth 35 / scrollWidth 44 on logoRow, panelList and
   * sectionHeader), so the frame grew to 780px inside a 390px viewport. The
   * `x <= 80` guard below does not exclude the sidebar — it opens at the left
   * edge — so every one of those rows got the inline style.
   *
   * An inline style also outranks the stylesheet, so fixing the CSS alone
   * changed nothing.
   */
  function enlargeRailTargets() {
    var nodes = document.querySelectorAll('button[aria-label], [role="button"][aria-label]');
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      if (el.dataset.dshrSized === "1") continue;
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.height >= MIN_TARGET) {
        el.dataset.dshrSized = "1";
        continue;
      }
      el.style.minHeight = MIN_TARGET + "px";
      el.dataset.dshrSized = "1";
    }
  }

  /** True when this page is the local GUI, not one reached over the relay. */
  function isLocalPage() {
    // The test harness loads this file under Node, where there is no `location`.
    if (typeof location === "undefined" || location === null) return false;
    var host = location.hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  }

  /** localStorage throws in private mode on iOS; a lost position is not fatal. */
  function readStoredPosition() {
    try {
      var raw = window.localStorage.getItem(POSITION_KEY);
      if (typeof raw !== "string") return undefined;
      var parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object") return undefined;
      if (typeof parsed.x !== "number" || typeof parsed.y !== "number") return undefined;
      return parsed;
    } catch (error) {
      return undefined;
    }
  }

  function writeStoredPosition(position) {
    try {
      window.localStorage.setItem(POSITION_KEY, JSON.stringify(position));
    } catch (error) {
      // Not durable here — the ball still moves, it just forgets after a reload.
    }
  }

  /**
   * The status ball and its sheet.
   *
   * Mounted only off loopback: on this machine the GUI is one window away from
   * the settings page, and a floating control over a desktop app is in the way.
   */
  function mountBall() {
    // The test harness loads this file under a deliberately minimal `document`
    // stub. Only the real browser has what is needed here.
    if (typeof document.createElement !== "function" || document.body === undefined || document.body === null) {
      return;
    }
    if (document.getElementById("dshr-ball") !== null) return;

    var ball = document.createElement("button");
    ball.id = "dshr-ball";
    ball.type = "button";
    ball.className = "dshrb-ball";
    ball.setAttribute("aria-label", "远程访问状态");
    ball.textContent = "dsh";
    var dot = document.createElement("span");
    dot.className = "dshrb-ball-dot";
    ball.appendChild(dot);

    var scrim = document.createElement("div");
    scrim.className = "dshrb-shade";
    scrim.setAttribute("hidden", "hidden");

    var sheet = document.createElement("div");
    sheet.id = "dshr-sheet";
    sheet.className = "dshrb-sheet";
    sheet.setAttribute("hidden", "hidden");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "远程访问状态");

    /** One label/value line. Returns the value node so it can be rewritten. */
    function line(label) {
      var row = document.createElement("div");
      row.className = "dshrb-row";
      var name = document.createElement("span");
      name.className = "dshrb-k";
      name.textContent = label;
      var value = document.createElement("span");
      value.className = "dshrb-v";
      value.textContent = "—";
      row.appendChild(name);
      row.appendChild(value);
      sheet.appendChild(row);
      return { name: name, value: value };
    }

    var linkRow = line("链路");
    var entryRow = line("入口");
    var authRow = line("密钥");

    var hint = document.createElement("div");
    hint.className = "dshrb-hint";
    hint.textContent = "打开这一栏时才查询一次，不会定时轮询。";
    sheet.appendChild(hint);

    var actions = document.createElement("div");
    actions.className = "dshrb-actions";

    var refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "dshrb-ghost";
    refresh.textContent = "刷新";

    var signOut = document.createElement("button");
    signOut.type = "button";
    signOut.className = "dshrb-signout";
    signOut.textContent = "退出登录";

    actions.appendChild(refresh);
    actions.appendChild(signOut);
    sheet.appendChild(actions);

    document.body.appendChild(scrim);
    document.body.appendChild(sheet);
    document.body.appendChild(ball);

    // ── rendering one answer ────────────────────────────────────────────────

    function entryLabel(state) {
      if (state.mode === "edge") return "中继 · " + (state.entry || "Cloudflare");
      if (state.mode === "lan") return "局域网 · " + (state.entry || location.host);
      if (state.mode === "local") return "本机 · " + (state.entry || location.host);
      return "隧道 · " + (state.entry || location.host);
    }

    function render(state, roundTrip) {
      var online = state.online !== false;
      ball.dataset.state = online ? "ok" : "warn";

      if (state.mode === "edge") {
        linkRow.value.textContent = (online ? state.link || "已连接" : state.link || "已断开") +
          " · " + roundTrip + " ms";
        authRow.name.textContent = "密钥";
        // "Not paired" is only an answer when the link is up and the edge said
        // so. With the link down this side has not heard anything, and showing a
        // definitive "未配对" would send the user pairing for no reason.
        authRow.value.textContent = online === false
          ? "未知"
          : state.paired === true
            ? "已配对 · 剩 " + (state.daysLeft || 0) + " 天"
            : "未配对";
        if (online && state.paired !== true) {
          hint.textContent = "远端没有可用密钥。去电脑上的「设置 → 远程访问」配对一次。";
        } else if (!online) {
          hint.textContent = state.detail === undefined
            ? "链路断了，正在重连。"
            : "链路断了：" + state.detail;
        } else {
          hint.textContent = "退出登录会清除远端会话，下次要重新输用户名密码。";
        }
      } else {
        var word = state.mode === "lan" ? "直连" : state.mode === "tunnel" ? "隧道" : "本机";
        linkRow.value.textContent = word + " · " + roundTrip + " ms";
        authRow.name.textContent = "登录";
        var auth = state.auth || {};
        if (auth.via === "key") authRow.value.textContent = "本次用密钥进入";
        else if (auth.via === "loopback") authRow.value.textContent = "本机，不需要";
        else authRow.value.textContent = "记住 " + (auth.days || 0) + " 天";
        hint.textContent = "退出登录会清除这台设备的凭据，下次要重新扫码。";
      }
      entryRow.value.textContent = entryLabel(state);
    }

    function renderFailure() {
      ball.dataset.state = "bad";
      linkRow.value.textContent = "连不上";
      entryRow.value.textContent = location.host;
      authRow.value.textContent = "未知";
      hint.textContent = "这一页已经打不开网关——电脑上的 dsh 关了，或者链路断了。";
    }

    function check() {
      linkRow.value.textContent = "检查中…";
      var started = Date.now();
      /*
       * The timestamp is not decoration. The edge caches any 200 it relays for a
       * year unless the gateway marked it `no-store` (it does) — and an edge
       * deployment that predates that fix would otherwise answer this with the
       * first reading it ever saw, forever. A fresh cache key per open makes the
       * reading live on every deployment, current or old.
       */
      fetch(STATUS_URL + "?t=" + started, { credentials: "same-origin", cache: "no-store" })
        .then(function (response) {
          if (!response.ok) throw new Error("HTTP " + response.status);
          return response.json();
        })
        .then(function (state) {
          render(state, Math.max(1, Date.now() - started));
        })
        .catch(function () {
          renderFailure();
        });
    }

    // ── opening and closing ─────────────────────────────────────────────────

    function open() {
      scrim.removeAttribute("hidden");
      sheet.removeAttribute("hidden");
      ball.setAttribute("aria-expanded", "true");
      check();
    }

    function close() {
      scrim.setAttribute("hidden", "hidden");
      sheet.setAttribute("hidden", "hidden");
      ball.setAttribute("aria-expanded", "false");
    }

    function isOpen() {
      return !sheet.hasAttribute("hidden");
    }

    // A form POST, not a link: a GET that mutates state is a CSRF target, and
    // any page could otherwise sign the user out with an <img> tag.
    signOut.addEventListener("click", function () {
      signOut.disabled = true;
      signOut.textContent = "正在退出…";
      var form = document.createElement("form");
      form.method = "POST";
      form.action = SIGN_OUT_URL;
      document.body.appendChild(form);
      form.submit();
    });

    refresh.addEventListener("click", check);

    scrim.addEventListener("click", close);

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && isOpen()) close();
    });

    // ── the ball itself: tap to open, drag to move ──────────────────────────

    var drag;
    /** Set when a drag ends, so the click it produces does not reopen the sheet. */
    var swallowClick = false;

    function place(x, y) {
      // 46 is the ball's own size; the clamp keeps it fully on screen at any
      // orientation, including after the keyboard shrinks the viewport.
      var size = ball.offsetWidth || 46;
      var maxX = Math.max(0, window.innerWidth - size);
      var maxY = Math.max(0, window.innerHeight - size);
      var left = Math.min(Math.max(0, x), maxX);
      var top = Math.min(Math.max(0, y), maxY);
      ball.style.left = left + "px";
      ball.style.top = top + "px";
      // Once placed by hand, the CSS corner offsets would fight the new
      // coordinates — a fixed element honours both.
      ball.style.right = "auto";
      ball.style.bottom = "auto";
      return { x: Math.round(left), y: Math.round(top) };
    }

    var stored = readStoredPosition();
    if (stored !== undefined) place(stored.x, stored.y);

    ball.addEventListener("pointerdown", function (event) {
      if (typeof event.pointerId !== "number") return;
      if (event.button !== undefined && event.button !== 0) return;
      // A drag that ended off the ball produces no click, so the flag from the
      // last one must not survive into the next interaction.
      swallowClick = false;
      var rect = ball.getBoundingClientRect();
      drag = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: rect.left,
        originY: rect.top,
        moved: false
      };
      // Touch pointers are implicitly captured by their target; asking for it
      // explicitly does the same for a mouse, so a fast drag that leaves the
      // 46px disc keeps reporting to this ball instead of to whatever it is
      // now over. Failure is not fatal — the document listeners below still see
      // every move that stays inside the window.
      try {
        ball.setPointerCapture(event.pointerId);
      } catch (error) {
        // Older engines: implicit capture and bubbling carry the drag instead.
      }
      ball.dataset.dragging = "1";
    });

    document.addEventListener("pointermove", function (event) {
      if (drag === undefined || event.pointerId !== drag.id) return;
      var dx = event.clientX - drag.startX;
      var dy = event.clientY - drag.startY;
      if (!drag.moved && Math.abs(dx) < DRAG_SLOP && Math.abs(dy) < DRAG_SLOP) return;
      drag.moved = true;
      // A drag is a deliberate move, so the sheet gets out of the way instead
      // of floating over the spot being chosen.
      if (isOpen()) close();
      place(drag.originX + dx, drag.originY + dy);
    });

    document.addEventListener("pointerup", function (event) {
      if (drag === undefined || event.pointerId !== drag.id) return;
      var moved = drag.moved;
      drag = undefined;
      delete ball.dataset.dragging;
      if (!moved) return;
      swallowClick = true;
      var rect = ball.getBoundingClientRect();
      writeStoredPosition(place(rect.left, rect.top));
      event.preventDefault();
    });

    ball.addEventListener("pointercancel", function () {
      drag = undefined;
      delete ball.dataset.dragging;
    });

    ball.addEventListener("click", function (event) {
      if (swallowClick) {
        swallowClick = false;
        event.preventDefault();
        return;
      }
      if (isOpen()) close();
      else open();
    });

    window.addEventListener("resize", function () {
      // Only a hand-placed ball needs re-clamping: an untouched one is anchored
      // to the corner by the stylesheet and must stay there. iOS fires `resize`
      // while the address bar collapses, so this has to be quiet.
      if (ball.style.left === "") return;
      var rect = ball.getBoundingClientRect();
      place(rect.left, rect.top);
    });
  }

  function start() {
    enlargeRailTargets();
    // The ball belongs to the remote view. The pairing prompt is a script of
    // its own (`/remote/pair-prompt.js`), loaded from the document and again by
    // the plugin's client bundle — so it still runs when this inline copy is
    // missing, which is what happens when a window fetches its document before
    // this plugin's HTML tap is registered at boot.
    if (!isLocalPage()) mountBall();

    var attempts = 0;
    var poll = setInterval(function () {
      attempts += 1;
      enlargeRailTargets();
      if (attempts > 40) clearInterval(poll);
    }, 500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }

  window.addEventListener("resize", enlargeRailTargets);
})();
