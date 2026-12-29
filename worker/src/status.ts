/**
 * The `/status` page.
 *
 * Why it exists: everything else this Worker serves is either the app itself or
 * a gate in front of it. When the app does not come up there is no screen left
 * to ask — the shell needs a live gateway, so an offline machine answers the
 * waiting page and an unpaired one answers the pairing page. This page answers
 * the question those two raise: *what exactly is broken, and what is healthy?*
 *
 * It is deliberately **not** the same thing as `GET /__status`:
 *
 *   /__status   machine-readable, authenticated by `REGISTER_SECRET`, used by the
 *               gateway and by scripts. Unchanged.
 *   /status     the human page. Behind the same password session as everything
 *               else, readable on a phone, no gateway involvement at all.
 *
 * A status page that needed the thing it reports on would be useless, so this
 * one reaches only the relay object (one cheap in-memory read) and the shell
 * version in the edge cache — never the gateway.
 *
 * Nothing secret reaches the markup: no access key, no register secret, no
 * password digest. `paired` is a boolean and the account name is the label on
 * the login form.
 */

import { page } from "./theme";

/** Everything the page and the JSON answer are built from. */
export interface StatusInput {
  /** The gateway answered within its five-minute window. */
  online: boolean;
  /** Epoch ms of the last message from the gateway, 0 when never seen. */
  lastSeen: number;
  /** The relay holds a key that has not expired. */
  paired: boolean;
  /** Epoch ms when the held key stops being accepted; 0 when none. */
  keyExpiresAt: number;
  /** Whole days left on that key, already clamped at 0 by the relay. */
  daysLeft: number;
  /** The shell version the gateway last reported (`0` before the first push). */
  shellVersion: string;
  /** The single account name, from `ACCOUNT_NAME`. */
  account: string;
  /** The address this request arrived on. */
  entry: string;
  /** Cloudflare edge location code (`HKG`), when the platform provides one. */
  colo: string;
  /** Two-letter country of the caller, when the platform provides one. */
  country: string;
  /** Server time, so the client never has to trust its own clock for deltas. */
  now: number;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escape one interpolation for HTML text or an attribute value. */
function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/**
 * How long ago an instant was, in Chinese, on the server's clock.
 *
 * Timezone-free on purpose: a relative reading is the one thing that means the
 * same thing in every timezone, and the Worker has no idea where the phone is.
 * Absolute instants are rendered client-side from `<time data-ts="…">`.
 */
export function humanAgo(then: number, now: number): string {
  if (!Number.isFinite(then) || then <= 0) return "从未";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 10) return "刚刚";
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/** One line describing the access key: paired-and-good, expired, or absent. */
export function keyState(input: Pick<StatusInput, "paired" | "keyExpiresAt" | "daysLeft">): string {
  if (input.paired) return input.daysLeft <= 0 ? "已配对" : `已配对 · 剩 ${input.daysLeft} 天`;
  return input.keyExpiresAt === 0 ? "未配对" : "已过期";
}

/**
 * The machine-readable form, served at `/status?format=json`.
 *
 * Field names follow the gateway's own `/remote/api/status` vocabulary
 * (`online`, `paired`, `daysLeft`, `entry`) so the two readings of "link state"
 * do not need a translation table.
 */
export function statusPayload(input: StatusInput): Record<string, unknown> {
  return {
    ok: true,
    online: input.online,
    lastSeen: input.lastSeen,
    lastSeenAgoMs: input.lastSeen <= 0 ? null : Math.max(0, input.now - input.lastSeen),
    paired: input.paired,
    daysLeft: input.daysLeft,
    keyExpiresAt: input.keyExpiresAt,
    shellVersion: input.shellVersion,
    account: input.account,
    entry: input.entry,
    edge: { colo: input.colo, country: input.country },
    now: input.now,
  };
}

/** One fact row. `value` is escaped here, so callers pass plain text. */
function row(label: string, value: string, options: { mono?: boolean; live?: string } = {}): string {
  const className = options.mono === true ? ' class="mono"' : "";
  const live = options.live === undefined ? "" : ` data-live="${esc(options.live)}"`;
  return `<div class="status-row"><dt>${esc(label)}</dt><dd${className}${live}>${esc(value)}</dd></div>`;
}

/**
 * The page itself.
 *
 * First paint is the truth at request time; the script below keeps it current.
 * A page that only reports on load would be read as stale exactly when it
 * matters (right after the machine comes back).
 */
export function renderStatus(input: StatusInput): string {
  const state = input.online ? "online" : "offline";
  const stateLabel = input.online ? "在线" : "离线";
  const lastSeenNote = input.lastSeen <= 0 ? "还没有收到过网关的心跳" : `${humanAgo(input.lastSeen, input.now)}有过心跳`;
  const edge = [input.colo, input.country].filter((part) => part !== "").join(" · ");
  // Always rendered, hidden while the link is up: the page's own poll flips the
  // state in place, so the advice has to be able to appear without a reload.
  const offlineNote = `<p class="auth-hint" data-live-block="offline"${input.online ? " hidden" : ""}>网关每 30 秒发一次心跳，超过 5 分钟没有心跳才算离线。如果这一行一直是红的，检查电脑上的 dsh 是否在运行、它的「设置 → 远程访问」链路是否正常。</p>`;

  return page({
    title: "状态 · dsh",
    body: `<div class="auth"><div class="auth-card">
  <div class="auth-mark">dsh</div>
  <h1>状态</h1>
  <p class="auth-sub">这台机器的远端链路。</p>

  <div class="status-hero" data-state="${state}" data-live-state="${state}">
    <span class="status-dot"></span>
    <span class="status-hero-label" data-live="stateLabel">${esc(stateLabel)}</span>
    <span class="status-hero-note" data-live="lastSeen">${esc(lastSeenNote)}</span>
  </div>

  <dl class="status-rows">
    ${row("访问密钥", keyState(input), { live: "keyState" })}
    ${row("外壳版本", input.shellVersion === "0" ? "还没有上报" : input.shellVersion, { mono: true, live: "shellVersion" })}
    ${row("边缘机房", edge === "" ? "未知" : edge)}
    ${row("远端地址", input.entry, { mono: true })}
    ${row("账号", input.account)}
    <div class="status-row"><dt>服务器时间</dt><dd><time data-ts="${input.now}">${humanAgo(input.now, input.now)}</time></dd></div>
    ${
      input.keyExpiresAt <= 0
        ? ""
        : `<div class="status-row"><dt>密钥到期</dt><dd><time data-ts="${input.keyExpiresAt}">${esc(keyState(input))}</time></dd></div>`
    }
  </dl>

  ${input.paired ? "" : `<p class="auth-hint">没有可用的访问密钥，打开应用会让你重新配对。</p>`}
  ${offlineNote}
  <p class="auth-hint">每 10 秒自动刷新一次；切到后台就暂停，省掉不必需的中继唤醒。</p>

  <div class="status-actions">
    <a class="auth-btn" href="/">打开应用</a>
    <a class="auth-btn auth-btn--quiet" href="/__pair">查看配对码</a>
    <form method="post" action="/__logout"><button class="auth-btn auth-btn--quiet" type="submit">退出登录</button></form>
  </div>
</div></div>
<script>
/*
 * Keep the live half current without reloading.
 *
 * Absolute instants come from the server as epoch milliseconds and are rendered
 * here, on the phone, so the timezone is the reader's. Relative readings are
 * advanced from lastSeenAgoMs plus the time since this fetch, which keeps them
 * correct even when the phone's clock is wrong.
 */
(function () {
  var POLL_MS = 10000;
  var timer = null;

  function ago(ms) {
    if (ms === null || ms === undefined) return "还没有收到过网关的心跳";
    var seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 10) return "刚刚有过心跳";
    if (seconds < 60) return seconds + " 秒前有过心跳";
    var minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + " 分钟前有过心跳";
    var hours = Math.round(minutes / 60);
    if (hours < 24) return hours + " 小时前有过心跳";
    return Math.round(hours / 24) + " 天前有过心跳";
  }

  function localise() {
    var nodes = document.querySelectorAll("time[data-ts]");
    for (var i = 0; i < nodes.length; i++) {
      var ts = Number(nodes[i].getAttribute("data-ts"));
      if (!isFinite(ts) || ts <= 0) continue;
      var date = new Date(ts);
      nodes[i].textContent = date.toLocaleString(undefined, {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
      });
    }
  }

  function setLive(name, text) {
    var node = document.querySelector('[data-live="' + name + '"]');
    if (node !== null) node.textContent = text;
  }

  function paint(state, fetchedAt) {
    var online = state.online === true;
    var hero = document.querySelector(".status-hero");
    if (hero !== null) {
      hero.setAttribute("data-state", online ? "online" : "offline");
      hero.setAttribute("data-live-state", online ? "online" : "offline");
    }
    setLive("stateLabel", online ? "在线" : "离线");
    setLive("lastSeen", ago(state.lastSeenAgoMs === null || state.lastSeenAgoMs === undefined
      ? null
      : state.lastSeenAgoMs + (Date.now() - fetchedAt)));
    setLive("keyState", state.paired === true
      ? (Number(state.daysLeft) > 0 ? "已配对 · 剩 " + state.daysLeft + " 天" : "已配对")
      : (Number(state.keyExpiresAt) === 0 ? "未配对" : "已过期"));
    setLive("shellVersion", state.shellVersion === "0" ? "还没有上报" : String(state.shellVersion));
    var advice = document.querySelectorAll('[data-live-block="offline"]');
    for (var i = 0; i < advice.length; i++) advice[i].hidden = online;
  }

  function poll() {
    var fetchedAt = Date.now();
    fetch("/status?format=json", { credentials: "same-origin", headers: { accept: "application/json" } })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (state) { if (state !== null) paint(state, fetchedAt); })
      .catch(function () { /* keep the last reading; try again next tick */ });
  }

  function start() {
    if (timer !== null) return;
    timer = setInterval(poll, POLL_MS);
  }

  function stop() {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  localise();
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") {
      poll();
      start();
    } else {
      stop();
    }
  });
  if (document.visibilityState === "visible") start();
})();
</script>`,
  });
}
