/**
 * Credential checking.
 *
 * Only the password comparison lives here. Sessions are stateless signed
 * cookies (see `session.ts`), so nothing in this file touches storage, and
 * login throttling is delegated to the relay object, which already holds
 * per-gateway state.
 */

import type { Env } from "./types";

/** Lowercase hex SHA-512 — the encoding the stored digest uses. */
export async function sha512Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-512", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Compare two secrets without leaking where they first differ.
 *
 * Comparing with `===` short-circuits on the first mismatching byte, which is
 * enough to recover a digest one byte at a time given a timing oracle.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

/**
 * Check one credential pair.
 *
 * The password is hashed before the comparison either way, so a wrong username
 * costs the same as a wrong password and the response time does not reveal
 * which of the two was wrong.
 */
export async function verifyCredentials(env: Env, account: string, password: string): Promise<boolean> {
  const expected = (env.PASSWORD_SHA512 ?? "").toLowerCase();
  if (expected === "") return false;
  const digest = await sha512Hex(password);
  const passwordOk = timingSafeEqual(digest, expected);
  const accountOk = typeof env.ACCOUNT_NAME === "string" && account === env.ACCOUNT_NAME;
  return passwordOk && accountOk;
}

/** Extract a bearer token, if the header carries one. */
export function bearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}
