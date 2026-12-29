/**
 * The relay Durable Object.
 *
 * There is no inbound tunnel any more. The gateway on this machine dials *out*
 * to the Worker and keeps one WebSocket open; phones talk to the same Worker.
 * Those two never reach each other directly — this object is the only path
 * between them, and it is the only thing that can hold the gateway's socket
 * across requests (a plain Worker invocation cannot).
 *
 * Two constraints shaped the design:
 *
 *   Free-plan duration budget. 13,000 GB-s/day, and a resident object costs
 *   ~11,059 GB-s/day — 85% of it. So both socket kinds use the WebSocket
 *   *hibernation* API (`state.acceptWebSocket`), which stops the duration clock
 *   while nothing is happening.
 *
 *   Free-plan CPU. 10 ms per request. Bodies therefore travel as binary frames
 *   with a length-prefixed id, never base64 inside JSON: the GUI's own bundle is
 *   several megabytes and re-encoding it would blow the budget on its own.
 *
 * Frame protocol (see `docs/link-protocol.md`):
 *
 *   text frames   JSON control messages, discriminated by `t`
 *   binary frames [u32 requestId][u8 kind][payload]
 *                 kind 0 = request body, 1 = response body,
 *                 2 = browser→gateway WS payload, 3 = gateway→browser WS payload
 */

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";
import { CODE_ATTEMPTS, KEY_LIFETIME_MS, codeIsLive, newCode, openEnvelope, type PairingCode } from "./pair";

/** A gateway that has not spoken for this long is treated as gone. */
const GATEWAY_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * `lastSeen` is kept in memory on every heartbeat but only written to storage
 * this often. The worst case after an eviction is a stale reading well inside
 * the timeout, and it costs ~720 row-writes/day instead of ~2,880.
 */
const PERSIST_INTERVAL_MS = 120_000;

const KIND_REQUEST_BODY = 0;
const KIND_RESPONSE_BODY = 1;
const KIND_WS_TO_GATEWAY_BINARY = 2;
const KIND_WS_TO_BROWSER_BINARY = 3;
/**
 * Text and binary are distinct kinds, not one kind plus a flag.
 *
 * dsh's RPC is JSON in *text* frames. Collapsing both into bytes made the
 * browser receive Blobs where it expected strings, so the shell rendered while
 * every session and workspace list came back empty — a transport bug wearing
 * the costume of a data-sync bug.
 */
const KIND_WS_TO_GATEWAY_TEXT = 4;
const KIND_WS_TO_BROWSER_TEXT = 5;

const TAG_GATEWAY = "gateway";
const TAG_BROWSER_PREFIX = "browser:";

/**
 * An instruction the gateway has to act on, carried by the heartbeat reply.
 *
 * The heartbeat is the only vehicle for this on purpose: the gateway cannot see
 * its own key's expiry — only this object knows the issuance date — and a push
 * would need a second channel. Riding the beat also means a lost frame or a
 * reconnect cannot lose the instruction: it is re-sent on every beat while the
 * condition holds, and stops by itself once a key is paired.
 */
export interface InteractionSignal {
  kind: "pair-required";
  /** `missing`: never paired. `expired`: the 180-day life ran out. */
  reason: "missing" | "expired";
  /** When the dead key had been due to expire, so the page can say how old. */
  expiresAt: number;
}

/** Failed logins tolerated per client inside one window. */
const FAIL_LIMIT = 10;
const FAIL_WINDOW_MS = 5 * 60 * 1000;

interface PendingHttp {
  head: Promise<ResponseInit>;
  queue: Uint8Array[];
  controller?: ReadableStreamDefaultController<Uint8Array>;
  settled: boolean;
  resolveHead: (init: ResponseInit) => void;
  rejectHead: (error: Error) => void;
  /** Aborts the upstream work when the phone goes away. */
  cancel: () => void;
}

function decodeBinary(buffer: ArrayBuffer): { id: number; kind: number; payload: Uint8Array } {
  const view = new Uint8Array(buffer);
  const id = new DataView(buffer).getUint32(0, false);
  return { id, kind: view[4], payload: view.subarray(5) };
}

function encodeBinary(id: number, kind: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, id, false);
  out[4] = kind;
  out.set(payload, 5);
  return out;
}

export class GatewayLink extends DurableObject<Env> {
  /** Wall-clock of the last message from the gateway. */
  private lastSeen = 0;
  private lastPersist = 0;
  private accessKey = "";
  /** When the current access key stops being accepted. 0 means never paired. */
  private keyExpiresAt = 0;
  /** The pairing code currently on offer, if any. Persisted: hibernation may
   *  evict this object between the page showing the code and the user typing
   *  it into dsh. */
  private pairing: PairingCode | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingHttp>();
  /** Browser WebSocket id → the hibernatable socket, so the gateway can target it. */
  private readonly browserSockets = new Map<number, WebSocket>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Restore across evictions: hibernation can drop the instance at any time.
    ctx.blockConcurrencyWhile(async () => {
      this.lastSeen = (await ctx.storage.get<number>("lastSeen")) ?? 0;
      this.accessKey = (await ctx.storage.get<string>("accessKey")) ?? "";
      this.keyExpiresAt = (await ctx.storage.get<number>("keyExpiresAt")) ?? 0;
      this.pairing = (await ctx.storage.get<PairingCode>("pairing")) ?? undefined;
    });
  }

  /** The gateway socket, if one is currently attached. */
  private gatewaySocket(): WebSocket | undefined {
    return this.ctx.getWebSockets(TAG_GATEWAY)[0];
  }

  private gatewayOnline(): boolean {
    if (this.gatewaySocket() === undefined) return false;
    return Date.now() - this.lastSeen <= GATEWAY_TIMEOUT_MS;
  }

  /** Failed-login counters, keyed by client. In memory on purpose: restarting
   *  the counter costs nothing, and storage writes are the thing to avoid. */
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  /** Honest answer to "may this gateway serve data right now?". */
  private keyValid(now = Date.now()): boolean {
    return this.accessKey !== "" && now < this.keyExpiresAt;
  }

  /**
   * What the gateway should be told to do, if anything.
   *
   * An expired key is not an error here: it is the designed end of a 180-day
   * authorisation, and the whole point is that the machine re-pairs instead of
   * failing silently. Both heartbeat replies and `welcome` carry this, so the
   * instruction arrives whether the socket was already up (expiry) or has just
   * come back (first run, or expired while offline).
   */
  private interactionSignals(): InteractionSignal[] {
    if (this.keyValid()) return [];
    return [{
      kind: "pair-required",
      reason: this.accessKey === "" ? "missing" : "expired",
      expiresAt: this.keyExpiresAt,
    }];
  }

  /** Days left on the current key, or 0 when there is none. */
  private daysLeft(): number {
    if (this.keyExpiresAt === 0) return 0;
    return Math.max(0, Math.ceil((this.keyExpiresAt - Date.now()) / 86_400_000));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal endpoints, reached only from index.ts after it has checked the
    // registration secret.
    if (url.pathname === "/__status") {
      return Response.json({
        ...(await this.status()),
        paired: this.keyValid(),
        keyExpiresAt: this.keyExpiresAt,
        daysLeft: this.daysLeft(),
      });
    }
    // A live pairing code, or a fresh one. Reached only from index.ts, which
    // has already checked the password session — the code must never be
    // readable by an unauthenticated caller.
    if (url.pathname === "/__pair-code") {
      const live = codeIsLive(this.pairing);
      if (live && request.method !== "POST") {
        return Response.json({ code: this.pairing!.code, createdAt: this.pairing!.createdAt });
      }
      if (!live) {
        this.pairing = newCode();
        await this.ctx.storage.put("pairing", this.pairing);
      }
      return Response.json({ code: this.pairing!.code, createdAt: this.pairing!.createdAt });
    }
    if (url.pathname === "/__throttle") {
      return this.throttle(request);
    }
    // Rotation happens on the gateway, so the key held here would be the stale
    // one. Dropping it forces a re-pair rather than letting the edge report a
    // key the gateway no longer honours.
    if (url.pathname === "/__unpair") {
      this.accessKey = "";
      this.keyExpiresAt = 0;
      await this.ctx.storage.put({ accessKey: "", keyExpiresAt: 0 });
      return Response.json({ ok: true });
    }

    // The gateway dialling in. `/__link` is the only upgrade this object takes
    // from the machine itself; it is authenticated by index.ts before it gets
    // here.
    if (url.pathname === "/__link") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      // Hibernation, not accept(): keeps the duration clock stopped.
      this.ctx.acceptWebSocket(server, [TAG_GATEWAY]);
      this.lastSeen = Date.now();
      return new Response(null, { status: 101, webSocket: client });
    }

    // A browser opening the GUI's RPC socket.
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return this.openBrowserSocket(request);
    }

    return this.relayHttp(request);
  }

  /**
   * Reserve one login attempt for a client.
   *
   * Two shapes on one endpoint: a bare `{ip}` asks whether the client may try,
   * `{ip, fail:true}` records that the attempt failed. Keeping both here means
   * the counter never leaves memory.
   */
  private async throttle(request: Request): Promise<Response> {
    let body: { ip?: unknown; fail?: unknown };
    try {
      body = (await request.json()) as { ip?: unknown; fail?: unknown };
    } catch {
      return Response.json({ allowed: true });
    }
    const ip = typeof body.ip === "string" ? body.ip : "unknown";
    const now = Date.now();
    const entry = this.failures.get(ip);

    if (body.fail === true) {
      const current = entry !== undefined && entry.resetAt > now ? entry.count : 0;
      this.failures.set(ip, { count: current + 1, resetAt: now + FAIL_WINDOW_MS });
      return Response.json({ ok: true });
    }

    if (entry === undefined || entry.resetAt <= now) {
      this.failures.delete(ip);
      return Response.json({ allowed: true });
    }
    if (entry.count >= FAIL_LIMIT) {
      return Response.json({ allowed: false, retryAfter: Math.ceil((entry.resetAt - now) / 1000) });
    }
    // Opportunistic sweep: this map is per-client and would otherwise only grow.
    if (this.failures.size > 512) {
      for (const [key, value] of this.failures) {
        if (value.resetAt <= now) this.failures.delete(key);
      }
    }
    return Response.json({ allowed: true });
  }

  // ── the gateway link ──────────────────────────────────────────────────────

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tags = this.ctx.getTags(ws);

    if (tags.includes(TAG_GATEWAY)) {
      this.lastSeen = Date.now();
      this.maybePersist();
      if (typeof message === "string") this.onGatewayControl(ws, message);
      else this.onGatewayBody(message);
      return;
    }

    // A frame from a browser socket belongs to the gateway.
    const id = this.browserIdFor(tags);
    if (id === undefined) return;
    const socket = this.gatewaySocket();
    if (socket === undefined) {
      ws.close(1011, "gateway offline");
      return;
    }
    const payload = typeof message === "string"
      ? new TextEncoder().encode(message)
      : new Uint8Array(message);
    const kind = typeof message === "string" ? KIND_WS_TO_GATEWAY_TEXT : KIND_WS_TO_GATEWAY_BINARY;
    socket.send(encodeBinary(id, kind, payload));
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes(TAG_GATEWAY)) {
      this.failAll("gateway disconnected");
      return;
    }
    const id = this.browserIdFor(tags);
    if (id === undefined) return;
    this.browserSockets.delete(id);
    this.gatewaySocket()?.send(JSON.stringify({ t: "wsclose", id }));
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  private browserIdFor(tags: string[]): number | undefined {
    for (const tag of tags) {
      if (tag.startsWith(TAG_BROWSER_PREFIX)) return Number(tag.slice(TAG_BROWSER_PREFIX.length));
    }
    return undefined;
  }

  private maybePersist(): void {
    const now = Date.now();
    if (now - this.lastPersist < PERSIST_INTERVAL_MS) return;
    this.lastPersist = now;
    // Fire and forget: a slow write must not delay the heartbeat path.
    this.ctx.storage.put("lastSeen", now).catch(() => {});
  }

  private onGatewayControl(ws: WebSocket, raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    switch (message.t) {
      case "hello": {
        // Deliberately does NOT adopt an access key from this frame any more.
        // Pairing is the only way a key enters the object; accepting one here
        // would leave a second, undocumented door and make the 180-day
        // re-authorisation unenforceable.
        this.lastSeen = Date.now();
        ws.send(JSON.stringify({
          t: "welcome",
          ts: this.lastSeen,
          paired: this.keyValid(),
          daysLeft: this.daysLeft(),
          // The same instruction a beat would carry: a gateway that comes back
          // after its key expired must not have to wait 30 s to learn it.
          signals: this.interactionSignals(),
        }));
        return;
      }
      case "pong":
      case "ping": {
        // Heartbeat. Any pending interaction signals ride back on the reply, so
        // the gateway never needs a second request to ask "anything for me?".
        // `paired`/`daysLeft` ride along too: the reply is the one thing the
        // gateway gets every 30 s, and it is how a key paired from another
        // machine stops looking unpaired on this side.
        ws.send(JSON.stringify({
          t: "pong",
          echo: message.seq ?? null,
          ts: Date.now(),
          paired: this.keyValid(),
          daysLeft: this.daysLeft(),
          signals: this.interactionSignals(),
        }));
        return;
      }
      case "pair": {
        // The one frame that carries a secret. It is opened with the code the
        // page is showing; a failure counts against that code's attempt budget.
        void this.acceptPair(ws, message);
        return;
      }
      case "res": {
        const id = Number(message.id);
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        pending.resolveHead({
          status: Number(message.status) || 502,
          statusText: typeof message.statusText === "string" ? message.statusText : undefined,
          headers: new Headers((message.headers ?? {}) as Record<string, string>),
        });
        return;
      }
      case "resend": {
        const id = Number(message.id);
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        pending.settled = true;
        this.pending.delete(id);
        pending.controller?.close();
        return;
      }
      case "reserr": {
        const id = Number(message.id);
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        this.pending.delete(id);
        pending.rejectHead(new Error(typeof message.message === "string" ? message.message : "gateway error"));
        return;
      }
      case "wsopen": {
        const id = Number(message.id);
        const socket = this.browserSockets.get(id);
        if (socket === undefined) return;
        socket.accept();
        return;
      }
      case "wsclose": {
        const id = Number(message.id);
        this.browserSockets.get(id)?.close();
        this.browserSockets.delete(id);
        return;
      }
      default:
        return;
    }
  }

  /**
   * Open one pairing envelope and, if it holds a key, adopt it.
   *
   * The code is single-use on success and loses an attempt on failure, so a
   * six-digit secret cannot be worn down by brute force: five wrong guesses
   * invalidate it and the page must issue a new one.
   */
  private async acceptPair(ws: WebSocket, message: Record<string, unknown>): Promise<void> {
    const fail = (reason: string) => {
      ws.send(JSON.stringify({ t: "pair-failed", reason }));
    };

    if (!codeIsLive(this.pairing)) {
      fail("code-expired");
      return;
    }
    const envelope = message.envelope as { salt?: unknown; iv?: unknown; blob?: unknown } | undefined;
    if (
      envelope === undefined ||
      typeof envelope.salt !== "string" ||
      typeof envelope.iv !== "string" ||
      typeof envelope.blob !== "string"
    ) {
      fail("bad-envelope");
      return;
    }

    const pairing = this.pairing!;
    const key = await openEnvelope(pairing.code, {
      salt: envelope.salt,
      iv: envelope.iv,
      blob: envelope.blob,
    });

    if (key === null) {
      pairing.attempts += 1;
      await this.ctx.storage.put("pairing", pairing);
      fail(pairing.attempts >= CODE_ATTEMPTS ? "too-many-attempts" : "wrong-code");
      return;
    }

    // Success: adopt the key and retire the code — it must never work twice.
    this.accessKey = key;
    const now = Date.now();
    this.keyExpiresAt = now + KEY_LIFETIME_MS;
    this.pairing = undefined;
    await this.ctx.storage.put({
      accessKey: this.accessKey,
      pairedAt: now,
      keyExpiresAt: this.keyExpiresAt,
      pairing: undefined,
    });
    ws.send(JSON.stringify({ t: "paired", expiresAt: this.keyExpiresAt, ts: now }));
  }

  private onGatewayBody(buffer: ArrayBuffer): void {
    const { id, kind, payload } = decodeBinary(buffer);

    if (kind === KIND_RESPONSE_BODY) {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      if (pending.controller !== undefined) pending.controller.enqueue(payload);
      else pending.queue.push(payload);
      return;
    }

    if (kind === KIND_WS_TO_BROWSER_BINARY || kind === KIND_WS_TO_BROWSER_TEXT) {
      const socket = this.browserSockets.get(id);
      if (socket === undefined) return;
      // Rebuild the original frame type: a string arrives as a text frame, so
      // the GUI's JSON parser sees a string and not a Blob.
      socket.send(kind === KIND_WS_TO_BROWSER_TEXT ? new TextDecoder().decode(payload) : payload);
    }
  }

  private failAll(reason: string): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.rejectHead(new Error(reason));
    }
    for (const socket of this.browserSockets.values()) socket.close(1011, "gateway disconnected");
    this.browserSockets.clear();
  }

  // ── relaying ──────────────────────────────────────────────────────────────

  private async relayHttp(request: Request): Promise<Response> {
    // No usable access key means the page must ask the user to pair again. This
    // is checked before anything else: serving a request with a missing or
    // expired key would reach the gateway and be refused there, which reads as
    // "broken" rather than "re-authorise".
    if (!this.keyValid()) {
      return new Response(
        JSON.stringify({ error: "pair required", reason: "pair-required" }),
        { status: 428, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } },
      );
    }

    const socket = this.gatewaySocket();
    if (socket === undefined || !this.gatewayOnline()) {
      return new Response(
        JSON.stringify({ error: "gateway offline", lastSeen: this.lastSeen }),
        { status: 503, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    const id = this.nextId++;
    const url = new URL(request.url);
    const headers: Record<string, string> = {};
    for (const [name, value] of request.headers) {
      // `host` must describe the gateway, not the edge; the hop-by-hop pair is
      // meaningless over the link and is rebuilt at the far end.
      if (name === "host" || name === "upgrade" || name === "connection") continue;
      headers[name] = value;
    }
    if (this.accessKey !== "") headers["x-dsh-remote-key"] = this.accessKey;

    let resolveHead!: (init: ResponseInit) => void;
    let rejectHead!: (error: Error) => void;
    const head = new Promise<ResponseInit>((resolve, reject) => {
      resolveHead = resolve;
      rejectHead = reject;
    });

    const pending: PendingHttp = {
      head,
      queue: [],
      settled: false,
      resolveHead,
      rejectHead,
      cancel: () => {
        socket.send(JSON.stringify({ t: "cancel", id }));
        this.pending.delete(id);
      },
    };
    this.pending.set(id, pending);

    socket.send(JSON.stringify({
      t: "req",
      id,
      method: request.method,
      url: url.pathname + url.search,
      headers,
    }));

    // Stream the request body out in the background so a large upload does not
    // delay the response head.
    if (request.body !== null) {
      void this.pumpRequestBody(socket, id, request.body);
    } else {
      socket.send(JSON.stringify({ t: "reqend", id }));
    }

    let init: ResponseInit;
    try {
      init = await head;
    } catch (error) {
      this.pending.delete(id);
      return new Response(
        JSON.stringify({ error: error instanceof Error ? error.message : "gateway error" }),
        { status: 502, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        pending.controller = controller;
        for (const chunk of pending.queue) controller.enqueue(chunk);
        pending.queue.length = 0;
      },
      cancel: () => {
        // The phone went away; tell the gateway so it tears down the upstream
        // socket instead of leaving dsh writing into a dead connection.
        if (!pending.settled) pending.cancel();
      },
    });

    return new Response(stream, init);
  }

  private async pumpRequestBody(socket: WebSocket, id: number, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined && value.byteLength > 0) {
          socket.send(encodeBinary(id, KIND_REQUEST_BODY, value));
        }
      }
      socket.send(JSON.stringify({ t: "reqend", id }));
    } catch {
      this.pending.delete(id);
      try {
        socket.send(JSON.stringify({ t: "cancel", id }));
      } catch {
        // socket already gone
      }
    } finally {
      reader.releaseLock?.();
    }
  }

  private openBrowserSocket(request: Request): Response {
    const socket = this.gatewaySocket();
    if (socket === undefined || !this.gatewayOnline()) {
      return new Response("gateway offline", { status: 503 });
    }

    const id = this.nextId++;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [`${TAG_BROWSER_PREFIX}${id}`]);
    this.browserSockets.set(id, server);

    const url = new URL(request.url);
    socket.send(JSON.stringify({
      t: "wsopen",
      id,
      url: url.pathname + url.search,
      headers: Object.fromEntries(
        [...request.headers].filter(([name]) => name !== "host" && name !== "upgrade" && name !== "connection"),
      ),
      accessKey: this.accessKey,
    }));

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Status for the settings page: is the machine reachable right now? */
  async status(): Promise<{ online: boolean; lastSeen: number; hasAccessKey: boolean }> {
    return {
      online: this.gatewayOnline(),
      lastSeen: this.lastSeen,
      hasAccessKey: this.accessKey !== "",
    };
  }
}
