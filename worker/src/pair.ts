/**
 * Pairing: how the gateway's access key crosses the wire without ever being
 * transmitted in the clear.
 *
 * The flow the user sees is deliberately tiny — a six-digit code, typed once
 * into dsh locally — because that is the whole first-run configuration.
 *
 * What protects it:
 *
 *   the code    only rendered after the password login, 10 minutes, single
 *               use, five attempts. On its own six digits are ~20 bits, so
 *               those four properties are what make it a credential rather
 *               than a hint.
 *   the channel the gateway pushes over `/__link`, which is authenticated by
 *               the registration secret and never carries the access key —
 *               a control plane independent of the data plane.
 *   the envelope AES-GCM under a PBKDF2-SHA256 key derived from the code and a
 *               per-pairing salt, so even a logged or replayed frame yields
 *               nothing without the code.
 */

const PBKDF2_ITERATIONS = 100_000;
/** A pairing code stops being valid after this long. */
export const CODE_TTL_MS = 10 * 60 * 1000;
/** How long one access key may serve before the user must pair again. */
export const KEY_LIFETIME_MS = 180 * 24 * 60 * 60 * 1000;
/** Wrong guesses tolerated against one code. */
export const CODE_ATTEMPTS = 5;

export interface PairingCode {
  code: string;
  createdAt: number;
  attempts: number;
}

/** A fresh six-digit code. Uniform, not derived from anything guessable. */
export function newCode(now = Date.now()): PairingCode {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  // 000000–999999, with the leading zeros that make it exactly six digits.
  const code = String(bytes[0] % 1_000_000).padStart(6, "0");
  return { code, createdAt: now, attempts: 0 };
}

export function codeIsLive(pairing: PairingCode | undefined, now = Date.now()): boolean {
  if (pairing === undefined) return false;
  if (now - pairing.createdAt > CODE_TTL_MS) return false;
  return pairing.attempts < CODE_ATTEMPTS;
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

/** PBKDF2(code, salt) → AES-GCM key. The same derivation the gateway performs. */
async function deriveKey(code: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(code),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
}

/**
 * Recover the access key from one pairing frame.
 *
 * @returns the plaintext key, or null when the code does not open the envelope
 *   — which is also what a wrong code looks like, so the caller counts it.
 */
export async function openEnvelope(
  code: string,
  envelope: { salt: string; iv: string; blob: string },
): Promise<string | null> {
  try {
    const salt = fromBase64Url(envelope.salt);
    const iv = fromBase64Url(envelope.iv);
    const blob = fromBase64Url(envelope.blob);
    if (salt.byteLength < 8 || iv.byteLength !== 12 || blob.byteLength < 16) return null;
    const key = await deriveKey(code, salt);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, blob);
    const text = new TextDecoder().decode(plain);
    return text === "" ? null : text;
  } catch {
    return null;
  }
}
