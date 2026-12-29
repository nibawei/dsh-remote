/**
 * What the status ball on the phone is allowed to know.
 *
 * A page served by this gateway arrived over one of three routes, and they do
 * not share a way out:
 *
 *   edge    the Cloudflare Worker relayed it. The session belongs to the edge,
 *           this machine never sees a cookie, and only `/__logout` clears it.
 *   lan     a browser on this network hit the listener directly. The credential
 *           is this plugin's own signed cookie.
 *   tunnel  cloudflared or `ssh -R` delivered it from loopback but kept the
 *           public Host — same cookie as `lan`, a different name on screen.
 *
 * The browser cannot work that out on its own (an opaque hostname is all it
 * sees), so the decision is made here, where the socket and the Host are both
 * visible, and handed over as `mode`.
 *
 * Signing out deliberately does *not* depend on this: both gates answer
 * `/__logout`, so the button has exactly one destination and one failure mode.
 *
 * Everything in the reply is either already in memory or comes from the signed
 * cookie this request carried — no storage read, no extra request.
 */

import { isLocalAuthority } from "./config.mjs";
import { RELAY_HEADER } from "./link.mjs";

/**
 * Which way in this request took.
 *
 * @param {{socket?: {remoteAddress?: string}, headers?: Record<string, unknown>}} request
 * @returns {{mode: "edge" | "local" | "lan" | "tunnel", entry: string}}
 */
export function classifyEntry(request) {
  const remote = request?.socket?.remoteAddress ?? "";
  const fromLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const host = typeof request?.headers?.host === "string" ? request.headers.host : "";

  if (fromLoopback && request?.headers?.[RELAY_HEADER] === "edge") return { mode: "edge", entry: host };
  // Loopback plus a loopback Host is the GUI running on this machine — the one
  // place the ball is deliberately not mounted, but the endpoint still answers
  // honestly if a script asks.
  if (fromLoopback && isLocalAuthority(host)) return { mode: "local", entry: host };
  if (isLocalAuthority(host)) return { mode: "lan", entry: host };
  return { mode: "tunnel", entry: host };
}

/** Days until an epoch-milliseconds instant, rounded up, never negative. */
function daysUntil(instant, now) {
  if (typeof instant !== "number" || !Number.isFinite(instant)) return undefined;
  return Math.max(0, Math.ceil((instant - now) / 86_400_000));
}

/** Hostname (with port) of a URL, or "" when it does not parse. */
function hostOf(value) {
  if (typeof value !== "string" || value === "") return "";
  try {
    return new URL(value).host;
  } catch {
    return "";
  }
}

/**
 * Build the status reply.
 *
 * @param {{
 *   request: {socket?: {remoteAddress?: string}, headers?: Record<string, unknown>},
 *   store: {worker?: {url?: string}, cookieDays?: number},
 *   runtime: {link?: string, linkDetail?: string, paired?: boolean, daysLeft?: number},
 *   via?: "loopback" | "cookie" | "header" | "key",
 *   expiresAt?: number,
 *   online?: boolean,
 *   now?: number,
 * }} input
 */
export function remoteStatus(input) {
  const now = input.now ?? Date.now();
  const { mode, entry } = classifyEntry(input.request);
  const edge = mode === "edge";
  const runtime = input.runtime ?? {};
  const cookieDays = Number(input.store?.cookieDays ?? 0) || 0;

  const payload = {
    ok: true,
    mode,
    // The name the phone is actually using. Through the relay the Host header
    // has been stripped by the link hop, so the Worker's configured address is
    // the only truthful answer.
    entry: edge ? hostOf(input.store?.worker?.url) : entry,
    // Off the relay, the fact that this request arrived at all is the proof
    // that the gateway is up; `online` is only a question worth asking about
    // the outbound link.
    online: edge ? input.online === true : true,
  };

  if (edge) {
    payload.link = typeof runtime.link === "string" ? runtime.link : "";
    payload.detail = typeof runtime.linkDetail === "string" ? runtime.linkDetail : undefined;
    payload.paired = runtime.paired === true;
    payload.daysLeft = Number(runtime.daysLeft ?? 0) || 0;
  } else {
    // How this device got in, and how long that lasts. `cookie` is the durable
    // case; `key` is the one request that still carries `?k=` before the 303
    // exchanges it; `loopback` cannot happen on a phone.
    const via = input.via ?? "cookie";
    payload.auth = {
      via,
      // A cookie carries its own expiry, so that is the answer. Otherwise fall
      // back to the configured lifetime — the only case left is a request that
      // arrived with `?k=`, which is about to be exchanged for one anyway.
      days: via === "cookie" ? (daysUntil(input.expiresAt, now) ?? cookieDays) : 0,
    };
  }

  // Ship no nulls: an absent key means "this gate has no answer for that", and
  // the panel shows only the rows it actually received. A `null` would render
  // as a blank value next to a label that looks like a failure.
  for (const key of Object.keys(payload)) {
    if (payload[key] === undefined) delete payload[key];
  }
  return payload;
}
