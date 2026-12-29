/**
 * Stateless session cookies.
 *
 * The previous revision kept sessions in KV, which meant a KV read on every
 * single request the GUI made. That is the dominant cost of this whole design,
 * so the session is now a signed value the Worker can verify without asking
 * anything: `v1.<payload>.<mac>`, where the MAC is HMAC-SHA256.
 *
 * The trade-off is real and deliberate: an individual session cannot be
 * revoked before it expires. Rotating the signing key invalidates every session
 * at once, which is the same lever the access key already offers.
 *
 * The signing key is derived from the registration secret rather than stored
 * separately, so there is one secret to set and the two uses are separated by
 * an HKDF info string.
 */

import type { Env } from "./types";

const COOKIE_NAME = "session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const encoder = new TextEncoder();

function b64url(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromB64url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

/** Derive the cookie-signing key from the one secret the deploy already sets. */
async function signingKey(env: Env): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.REGISTER_SECRET),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode("dsh-remote/session-key/v1"),
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

export interface Session {
  account: string;
  expires: number;
}

/** Mint a signed cookie value for one account. */
export async function mintSession(env: Env, account: string, now = Date.now()): Promise<string> {
  const payload = JSON.stringify({ account, expires: now + SESSION_TTL_SECONDS * 1000 });
  const body = b64url(encoder.encode(payload));
  const mac = await crypto.subtle.sign("HMAC", await signingKey(env), encoder.encode(body));
  return `v1.${body}.${b64url(mac)}`;
}

/**
 * Verify a cookie value. No storage is consulted.
 *
 * @returns the session, or null when the value is malformed, forged or expired.
 */
export async function verifySession(env: Env, value: string | null): Promise<Session | null> {
  if (value === null) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const [, body, mac] = parts;

  let ok: boolean;
  try {
    ok = await crypto.subtle.verify("HMAC", await signingKey(env), fromB64url(mac), encoder.encode(body));
  } catch {
    return null;
  }
  if (!ok) return null;

  try {
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body))) as Session;
    if (typeof payload.expires !== "number" || payload.expires < Date.now()) return null;
    if (typeof payload.account !== "string") return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(request: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const header = request.headers.get("Cookie");
  if (header === null) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

export async function sessionFromRequest(request: Request, env: Env): Promise<Session | null> {
  return verifySession(env, parseCookies(request)[COOKIE_NAME] ?? null);
}

export function sessionCookie(value: string, maxAge = SESSION_TTL_SECONDS): string {
  return `${COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function clearCookie(): string {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export { COOKIE_NAME, constantTimeEqual };
