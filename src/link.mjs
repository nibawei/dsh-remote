/**
 * The outbound link to the Cloudflare Worker.
 *
 * There is no longer a tunnel: nothing on this machine accepts a connection
 * from the internet. Instead this module dials out to the Worker and keeps one
 * WebSocket open. Phones reach the same Worker, and its relay object forwards
 * their requests down this socket.
 *
 * Two decisions keep the code small and the failure modes boring:
 *
 *   1. Relayed requests are handed to the plugin's *own* gateway listener on
 *      loopback rather than re-implementing the upstream rewrite. That listener
 *      already knows how to rewrite Host/Origin and mint the dsh session
 *      cookie, and it is the same code path a LAN browser takes — so there is
 *      one proxy implementation, not two.
 *   2. A nested browser WebSocket is dialled to that same listener, so dsh's
 *      `/api/remote.mux` RPC is carried without this module understanding a
 *      single frame of it.
 *
 * Wire protocol (mirrored by `worker/src/link.ts`):
 *   text frames    JSON control, discriminated by `t`
 *   binary frames  [u32 id][u8 kind][payload]
 *                  kind 0 request body, 1 response body,
 *                  2 browser→gateway, 3 gateway→browser
 */

import { request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { createBackoff, delayText, NUDGE_MS } from "./backoff.mjs";

/**
 * The header stamped on every request this module hands to the local listener.
 *
 * The socket is loopback — identical to a browser on this machine — and the
 * public Host is stripped on the way in, so this marker is the only way the
 * gateway can tell a phone arriving through the edge from the desktop GUI.
 * `src/status.mjs` reads it to answer "which gate let you in, and which one has
 * to let you out".
 */
export const RELAY_HEADER = "x-dsh-remote-via";

/**
 * The one interaction signal the edge issues today.
 *
 * The edge holds the issuance date of the access key and this machine does not,
 * so "your key is dead, pair again" can only come from that side. It rides the
 * heartbeat reply (see `worker/src/link.ts`) instead of needing its own channel.
 */
export const PAIR_SIGNAL = "pair-required";

/** Strip trailing slashes so `/__link` never doubles up. */
export function normalizeWorkerUrl(value) {
  const text = String(value ?? "").trim();
  if (text === "") return "";
  return text.replace(/\/+$/u, "");
}

/**
 * Derive the shell version from what dsh actually serves right now.
 *
 * The point is to notice that dsh itself was upgraded: its bundles are named
 * after a content hash (`index-5SrrfWpU.js`), so hashing the asset URLs in the
 * served HTML changes exactly when the shell changed. One local request, and
 * nothing over the link.
 *
 * @param {number} localPort - the gateway listener.
 * @param {string} [extra] - anything else that should rotate the version, such
 *   as this plugin's own version.
 * @returns {Promise<string>} a short stable token, or "" when undeterminable.
 */
export async function computeShellVersion(localPort, extra = "") {
  try {
    const response = await fetch(`http://127.0.0.1:${localPort}/`, {
      headers: { accept: "text/html" },
    });
    const html = await response.text();
    const assets = new Set();
    for (const match of html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))(?:[^"]*)"/gu)) {
      assets.add(match[1]);
    }
    if (assets.size === 0) return "";
    const hash = createHash("sha256");
    for (const asset of [...assets].sort()) hash.update(asset).update("\n");
    hash.update(extra);
    return hash.digest("hex").slice(0, 16);
  } catch {
    return "";
  }
}

/**
 * Seal the access key under the pairing code.
 *
 * PBKDF2-SHA256 with a per-pairing random salt, AES-GCM with a fresh IV. The
 * Worker derives the identical key from the code it is showing, so the secret
 * crosses the wire only as ciphertext — even the control channel never sees it.
 *
 * @returns {{salt: string, iv: string, blob: string}} base64url parts.
 */
export async function sealAccessKey(code, accessKey) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(code),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const blob = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(accessKey));
  const toB64 = (bytes) =>
    Buffer.from(bytes).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return { salt: toB64(salt), iv: toB64(iv), blob: toB64(new Uint8Array(blob)) };
}

/**
 * Drop the key the edge is holding.
 *
 * Called when the local access key is rotated. Without this the edge would keep
 * using a key this machine no longer honours, and the settings page would report
 * a pairing that is no longer real.
 */
export async function unpairEdge(input) {
  const base = normalizeWorkerUrl(input.workerUrl);
  if (base === "" || input.registerSecret === "") return { ok: false };
  try {
    const response = await fetch(`${base}/__unpair`, {
      method: "POST",
      headers: { authorization: `Bearer ${input.registerSecret}` },
    });
    return { ok: response.ok };
  } catch {
    return { ok: false };
  }
}

/**
 * Ask the edge what it thinks: is the gateway online from its side, and when
 * did it last hear from us?
 *
 * This costs one request through Cloudflare, so it is deliberately never
 * polled. It runs when the settings surface is opened — exactly the moment when
 * the two views disagreeing is the most useful thing to see.
 *
 * @param {{workerUrl: string, registerSecret: string, timeoutMs?: number}} input
 * @returns {Promise<{ok: boolean, online?: boolean, lastSeen?: number, hasAccessKey?: boolean, detail?: string}>}
 */
export async function fetchEdgeStatus(input) {
  const base = normalizeWorkerUrl(input.workerUrl);
  if (base === "" || input.registerSecret === "") return { ok: false, detail: "未配置 Worker" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 8000);
  try {
    const response = await fetch(`${base}/__status`, {
      headers: { authorization: `Bearer ${input.registerSecret}` },
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
    const body = await response.json();
    return {
      ok: true,
      online: body.online === true,
      lastSeen: Number(body.lastSeen) || 0,
      hasAccessKey: body.hasAccessKey === true,
      paired: body.paired === true,
      daysLeft: Number(body.daysLeft) || 0,
    };
  } catch (error) {
    return { ok: false, detail: error.name === "AbortError" ? "请求超时" : error.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tell the Worker which shell version the edge should serve.
 *
 * Called at start-up, after a reconnect, and at shutdown. This is the only
 * write into the shell cache, and it costs one request — which buys back all
 * the requests a page load would otherwise spend waking the relay.
 */
export async function publishShellVersion(input) {
  const base = normalizeWorkerUrl(input.workerUrl);
  if (base === "" || input.version === "") return { ok: false, detail: "未配置" };
  try {
    const response = await fetch(`${base}/__shell`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.registerSecret}`,
      },
      body: JSON.stringify({ version: input.version }),
    });
    return { ok: response.ok, detail: response.ok ? "" : `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, detail: error.message };
  }
}

const KIND_REQUEST_BODY = 0;
const KIND_RESPONSE_BODY = 1;
const KIND_WS_TO_GATEWAY_BINARY = 2;
const KIND_WS_TO_BROWSER_BINARY = 3;
/**
 * Text and binary travel as different kinds so the frame type survives the
 * relay. dsh's RPC is JSON in text frames — carrying it as bytes made the GUI
 * drop every reply, which presented as "sessions and workspaces don't sync".
 */
const KIND_WS_TO_GATEWAY_TEXT = 4;
const KIND_WS_TO_BROWSER_TEXT = 5;

/** Hop-by-hop headers that must not be relayed to the local listener. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
]);

function encodeBinary(id, kind, payload) {
  const out = new Uint8Array(5 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, id, false);
  out[4] = kind;
  out.set(payload, 5);
  return out;
}

function decodeBinary(buffer) {
  const id = new DataView(buffer).getUint32(0, false);
  return { id, kind: new Uint8Array(buffer)[4], payload: new Uint8Array(buffer).subarray(5) };
}

/** Keep only the well-formed signals; the list is optional and untrusted. */
function signalList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => item !== null && typeof item === "object" && typeof item.kind === "string");
}

/**
 * Supervise one outbound link.
 *
 * Redialling backs off (see `./backoff.mjs`): a link nobody can reach stops
 * costing a dial every five seconds, and `nudge()` is how a person who has just
 * walked up to the settings page pulls the next attempt forward instead of
 * waiting out a five-minute ceiling.
 *
 * @param {{
 *   workerUrl: string,
 *   registerSecret: string,
 *   accessKey: string,
 *   localPort: () => number | undefined,
 *   heartbeatMs?: number,
 *   retryMs?: number,
 *   maxRetryMs?: number,
 *   nudgeMs?: number,
 *   onStatus?: (event: {kind: string, detail?: string, paired?: boolean, daysLeft?: number, signals?: unknown[], retryInMs?: number}) => void,
 *   onSignal?: (signal: unknown) => void,
 *   onBeat?: (beat: {paired: boolean, daysLeft: number, signals: unknown[]}) => void,
 *   log?: (message: string) => void,
 * }} options
 * @returns {{stop: () => void, isUp: () => boolean, nudge: () => boolean}}
 */
export function startLink(options) {
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const retryMs = options.retryMs ?? undefined;
  const backoff = createBackoff({ base: retryMs, cap: options.maxRetryMs });
  const nudgeMs = options.nudgeMs ?? NUDGE_MS;
  const log = options.log ?? (() => {});

  let socket;
  let stopped = false;
  let heartbeat;
  let retryTimer;
  let sequence = 0;
  let up = false;
  /** When the last dial was started, so a nudge cannot become the schedule. */
  let lastAttempt = 0;
  /** Set while a pairing frame is in flight, so its reply can be paired up. */
  let pairWaiter;

  /** id → the in-flight local request, so a cancel can tear it down. */
  const pending = new Map();
  /** id → the local WebSocket relaying a browser socket. */
  const browsers = new Map();

  const localPort = () => {
    const port = options.localPort();
    if (port === undefined) throw new Error("the gateway listener is not bound yet");
    return port;
  };

  /** The dial-in URL. The secret rides in the query: the WebSocket API has no
   *  way to set an Authorization header, and this hop is TLS. */
  const dialUrl = () => {
    const base = String(options.workerUrl).replace(/\/+$/u, "").replace(/^http/u, "ws");
    return `${base}/__link?k=${encodeURIComponent(options.registerSecret)}`;
  };

  function sendText(message) {
    if (socket !== undefined && socket.readyState === 1) {
      socket.send(JSON.stringify(message));
      return true;
    }
    return false;
  }

  function failPending(reason) {
    for (const [id, entry] of pending) {
      pending.delete(id);
      try {
        entry.upstream?.destroy();
      } catch {
        // already gone
      }
      sendText({ t: "reserr", id, message: reason });
    }
    for (const [id, browser] of browsers) {
      browsers.delete(id);
      try {
        browser.close();
      } catch {
        // already gone
      }
    }
  }

  // ── relaying a request to the local listener ──────────────────────────────

  function onRequest(message) {
    const id = message.id;
    const entry = { headers: message.headers ?? {}, upstream: undefined, ended: false };
    pending.set(id, entry);

    const port = localPort();
    // Force an identity body from the origin.
    //
    // `content-encoding` does not survive the trip: the Worker rebuilds the
    // response around a streamed body, and the header is lost while the bytes
    // stay compressed. The browser then parses gzip as JavaScript and every
    // bundle dies with "Invalid or unexpected token". Negotiating no encoding
    // here makes the relay byte-transparent; Cloudflare still compresses the
    // phone-facing hop on its own, which is the leg that actually needs it.
    const requestHeaders = Object.fromEntries(
      Object.entries(entry.headers).filter(([name]) => {
        const lower = name.toLowerCase();
        return !HOP_BY_HOP.has(lower) && lower !== "accept-encoding";
      }),
    );
    requestHeaders["accept-encoding"] = "identity";
    // Say who forwarded this. The socket is loopback — identical to a browser
    // on this machine — and the public Host was dropped just above, so without
    // one explicit marker the listener cannot tell a phone arriving through the
    // edge from the desktop GUI. `src/status.mjs` answers "which gate let you
    // in, and which one has to let you out" from exactly this.
    requestHeaders[RELAY_HEADER] = "edge";

    const upstream = httpRequest({
      host: "127.0.0.1",
      port,
      method: message.method,
      path: message.url,
      headers: requestHeaders,
    });
    entry.upstream = upstream;

    upstream.on("response", (response) => {
      // Dropped on the way back:
      //   set-cookie       the phone's session belongs to the Worker, and this
      //                    listener injects dsh's own cookie on every request
      //   content-encoding / content-length / transfer-encoding
      //                    framing is rebuilt at the far end, and a stale
      //                    content-encoding is what corrupted every bundle
      const headers = {};
      for (const [name, value] of Object.entries(response.headers)) {
        const lower = name.toLowerCase();
        if (value === undefined) continue;
        if (lower === "set-cookie" || lower === "content-encoding"
          || lower === "content-length" || lower === "transfer-encoding") continue;
        headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      sendText({ t: "res", id, status: response.statusCode ?? 502, statusText: response.statusMessage, headers });

      response.on("data", (chunk) => {
        if (socket !== undefined && socket.readyState === 1) {
          socket.send(encodeBinary(id, KIND_RESPONSE_BODY, chunk));
        }
      });
      response.on("end", () => {
        pending.delete(id);
        sendText({ t: "resend", id });
      });
      response.on("error", () => {
        pending.delete(id);
        sendText({ t: "reserr", id, message: "local response failed" });
      });
    });

    upstream.on("error", (error) => {
      if (!pending.has(id)) return;
      pending.delete(id);
      sendText({ t: "reserr", id, message: error.message });
    });
  }

  function onRequestBody(id, payload) {
    const entry = pending.get(id);
    if (entry === undefined || entry.upstream === undefined) return;
    entry.upstream.write(payload);
  }

  function endRequestBody(id) {
    const entry = pending.get(id);
    if (entry === undefined || entry.upstream === undefined) return;
    entry.ended = true;
    entry.upstream.end();
  }

  // ── relaying a browser WebSocket ──────────────────────────────────────────

  function onWsOpen(message) {
    const id = message.id;
    const port = localPort();
    let local;
    try {
      // No headers needed: this hop is loopback, which the listener trusts.
      local = new WebSocket(`ws://127.0.0.1:${port}${message.url}`);
    } catch (error) {
      sendText({ t: "wsclose", id });
      log(`nested websocket failed: ${error.message}`);
      return;
    }
    browsers.set(id, local);

    local.addEventListener("open", () => {
      sendText({ t: "wsopen", id });
    });
    local.addEventListener("message", (event) => {
      const isText = typeof event.data === "string";
      const data = isText ? new TextEncoder().encode(event.data) : new Uint8Array(event.data);
      if (socket !== undefined && socket.readyState === 1) {
        socket.send(encodeBinary(id, isText ? KIND_WS_TO_BROWSER_TEXT : KIND_WS_TO_BROWSER_BINARY, data));
      }
    });
    local.addEventListener("close", () => {
      browsers.delete(id);
      sendText({ t: "wsclose", id });
    });
    local.addEventListener("error", () => {
      browsers.delete(id);
      sendText({ t: "wsclose", id });
    });
  }

  /**
   * @param {number} id
   * @param {Uint8Array} payload
   * @param {boolean} isText - send a text frame, so JSON RPC stays parseable.
   */
  function onWsToGateway(id, payload, isText) {
    const local = browsers.get(id);
    if (local === undefined || local.readyState !== 1) return;
    // A string argument is what makes Node emit a text frame rather than binary.
    local.send(isText ? new TextDecoder().decode(payload) : payload);
  }

  // ── the socket itself ─────────────────────────────────────────────────────

  function onMessage(event) {
    if (typeof event.data === "string") {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      switch (message.t) {
        case "welcome": {
          up = true;
          // The greeting, not the TCP connect, is what "the edge is there"
          // means: a relay that accepts and immediately closes is still broken,
          // and resetting the schedule on `open` would make it a five-second
          // loop. This is also the only line that makes the backoff recede.
          backoff.reset();
          // A socket that has just come up is the first chance the edge has had
          // to say anything, so its greeting is handed over in one piece: the
          // key state *and* the instructions that came with it. Splitting them
          // would let the status handler record one instruction and the signal
          // handler another, which spends a second prompt from the budget for
          // the same connection.
          options.onStatus?.({
            kind: "up",
            detail: `linked to ${options.workerUrl}`,
            // Undefined, not false, when the edge stays quiet about it: the
            // greeting of an older deployment may carry no answer at all.
            paired: typeof message.paired === "boolean" ? message.paired : undefined,
            daysLeft: Number(message.daysLeft) || undefined,
            signals: signalList(message.signals),
          });
          log(`link up (${options.workerUrl})`);
          return;
        }
        case "pong": {
          // The heartbeat's reply. Interaction signals are piggybacked here so
          // the gateway never has to ask a second time.
          const signals = signalList(message.signals);
          for (const signal of signals) options.onSignal?.(signal);
          // The reply is the only thing the gateway gets every 30 s, so the
          // edge's own key status rides along. Without it this side would keep
          // believing a key is missing after it was paired somewhere else.
          options.onBeat?.({
            // Left undefined when the edge does not say: an older deployment
            // omits it, and "absent" must not be read as "no key" — that would
            // make the settings page report a pairing problem every 30 s.
            paired: typeof message.paired === "boolean" ? message.paired : undefined,
            daysLeft: Number(message.daysLeft) || undefined,
            signals,
          });
          return;
        }
        case "paired": {
          const waiter = pairWaiter;
          pairWaiter = undefined;
          waiter?.resolve({ ok: true, expiresAt: Number(message.expiresAt) || 0 });
          return;
        }
        case "pair-failed": {
          const waiter = pairWaiter;
          pairWaiter = undefined;
          waiter?.resolve({ ok: false, reason: typeof message.reason === "string" ? message.reason : "unknown" });
          return;
        }
        case "req":
          return onRequest(message);
        case "reqend":
          return endRequestBody(message.id);
        case "cancel":
          return cancelRequest(message.id);
        case "wsopen":
          return onWsOpen(message);
        case "wsclose": {
          const local = browsers.get(message.id);
          browsers.delete(message.id);
          try {
            local?.close();
          } catch {
            // already gone
          }
          return;
        }
        default:
          return;
      }
    }

    const { id, kind, payload } = decodeBinary(event.data);
    if (kind === KIND_REQUEST_BODY) onRequestBody(id, payload);
    else if (kind === KIND_WS_TO_GATEWAY_TEXT) onWsToGateway(id, payload, true);
    else if (kind === KIND_WS_TO_GATEWAY_BINARY) onWsToGateway(id, payload, false);
  }

  function cancelRequest(id) {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    try {
      entry.upstream?.destroy();
    } catch {
      // already gone
    }
  }

  function connect() {
    if (stopped) return false;
    // One socket at a time. Only `nudge` can reach this while a dial is still
    // in flight, and a second socket would leak the first one's close handler.
    if (socket !== undefined && (socket.readyState === 0 || socket.readyState === 1)) return false;
    lastAttempt = Date.now();
    options.onStatus?.({ kind: "dialing", detail: options.workerUrl });
    let next;
    try {
      next = new WebSocket(dialUrl());
    } catch (error) {
      scheduleRetry(`dial failed: ${error.message}`);
      return true;
    }
    next.binaryType = "arraybuffer";
    socket = next;

    next.addEventListener("open", () => {
      // No access key in this frame any more: the object accepts one only
      // through a pairing envelope, so that re-authorisation is enforced rather
      // than optional.
      sendText({ t: "hello" });
      // Beat once at once. Coming online is precisely the moment the edge can
      // say whether it still holds a usable key, and waiting a full interval to
      // ask would leave an expired pairing undiscovered for 30 s every start.
      beat();
    });
    next.addEventListener("message", onMessage);
    next.addEventListener("error", () => {
      // A close event carries the retry for a socket that was up. A dial that
      // never connected has none: `error` (refused, or the name does not
      // resolve) is dispatched and the socket is left in CONNECTING for ever.
      // Without this branch a link that started while the edge was unreachable
      // would sit at "拨号中" until dsh was restarted — the one state the whole
      // retry schedule is for.
      if (next.readyState !== 1) down(next, "dial failed");
    });
    next.addEventListener("close", () => down(next, "link closed"));

    startHeartbeat();
    return true;
  }

  /**
   * One socket went away, for whatever reason.
   *
   * Both `close` and a failed `error` land here, and only the current socket
   * may schedule anything: a torn-down socket can still report afterwards, and
   * two schedules would double every wait the backoff computed.
   */
  function down(instance, reason) {
    if (instance !== socket) return;
    const wasUp = up;
    up = false;
    socket = undefined;
    stopHeartbeat();
    failPending("link down");
    // Dropping the reference is what lets `connect` dial again; the close is
    // best-effort, since a socket that never opened may refuse it.
    try {
      instance.close();
    } catch {
      // already gone
    }
    if (stopped) return;
    if (wasUp) options.onStatus?.({ kind: "dropped", detail: reason });
    scheduleRetry(reason);
  }

  /** One heartbeat. A failed send means the socket is already dying; `down`
   *  owns the reconnect, so there is nothing else to do here. */
  function beat() {
    sequence += 1;
    sendText({ t: "ping", seq: sequence });
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeat = setInterval(beat, heartbeatMs);
    heartbeat.unref?.();
  }

  function stopHeartbeat() {
    if (heartbeat !== undefined) clearInterval(heartbeat);
    heartbeat = undefined;
  }

  /**
   * Queue the next dial, further away every time.
   *
   * The wait is reported with the event: the settings page says "5 分钟后再试"
   * instead of a bare "断开，重试中", which is the difference between a link that
   * looks stuck and one that is visibly waiting.
   */
  function scheduleRetry(reason) {
    if (stopped || retryTimer !== undefined) return;
    const { delay, failures } = backoff.next();
    options.onStatus?.({ kind: "retrying", detail: reason, retryInMs: delay });
    log(`link retry #${failures} in ${delayText(delay) ?? `${delay}ms`}`);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, delay);
    retryTimer.unref?.();
  }

  /**
   * Try again now, because someone is looking.
   *
   * Opening the settings page, tapping the status ball, or arriving on the LAN
   * listener while the link is down are all signs of a person waiting for an
   * answer. Without this, a link that backed off to five minutes would stay
   * down for up to five minutes after the network came back, and the person
   * staring at the page has no way to tell that from a broken edge.
   *
   * Rate-limited (`nudgeMs`), because the settings page polls while it is open:
   * one person opening one page must not become the five-second schedule this
   * backoff exists to replace. The counter starts over — the wait was for a
   * machine nobody stood at, and that is no longer the situation.
   *
   * @returns {boolean} whether a dial was actually started.
   */
  function nudge() {
    if (stopped || up) return false;
    // A dial already in flight is the attempt this nudge would have started.
    if (socket !== undefined && (socket.readyState === 0 || socket.readyState === 1)) return false;
    if (Date.now() - lastAttempt < nudgeMs) return false;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    backoff.reset();
    return connect();
  }

  connect();

  return {
    stop() {
      stopped = true;
      stopHeartbeat();
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      failPending("link stopped");
      try {
        socket?.close();
      } catch {
        // already gone
      }
    },
    isUp: () => up,
    nudge,
    /**
     * Pair with the edge using the six-digit code it is showing.
     *
     * @returns {Promise<{ok: boolean, expiresAt?: number, reason?: string}>}
     */
    async pair(code, accessKey) {
      if (socket === undefined || socket.readyState !== 1) {
        return { ok: false, reason: "link-down" };
      }
      const envelope = await sealAccessKey(String(code), String(accessKey));
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pairWaiter = undefined;
          resolve({ ok: false, reason: "timeout" });
        }, 15_000);
        pairWaiter = {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        };
        sendText({ t: "pair", envelope });
      });
    },
  };
}
