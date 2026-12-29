/**
 * How long to wait before the next redial.
 *
 * A link whose far end is unreachable used to redial every five seconds and
 * never stop: ~17 000 attempts a day for a machine nobody is standing at. That
 * is the state it enters when the laptop is on a plane, when the Worker was
 * deleted, or when the edge's hostname stopped resolving — and it is exactly
 * the state in which nobody is waiting for the answer.
 *
 * Doubling with a ceiling keeps the useful part quick and the useless part
 * cheap: the first retry is still five seconds (a blip, a Wi-Fi roam, a
 * restart), while a link that has been down for an hour costs one dial every
 * five minutes instead of 720. The ceiling cannot be "stop": the connection is
 * outbound only, so nothing on the far side can wake a machine that has stopped
 * dialling. A sleeping gateway would need someone to restart dsh by hand.
 *
 * The counter is reset by *success*, never by an attempt. A relay that accepts
 * the socket and closes it immediately is still broken, and resetting on
 * `open` would turn that into a five-second loop that never recedes.
 */

/** First wait after a failed dial; also the floor for the ceiling. */
export const RETRY_MS = 5_000;
/** Longest wait between two dials — one every five minutes. */
export const MAX_RETRY_MS = 5 * 60_000;
/** A person asking for a retry right now may not ask again this soon. */
export const NUDGE_MS = 20_000;

/**
 * The wait after `failures` consecutive failures: base, base×2, base×4 … … cap.
 *
 * @param {number} failures - consecutive failures, 0 for the first retry.
 * @param {number} [base] - first wait.
 * @param {number} [cap] - ceiling; never below `base`.
 * @returns {number} milliseconds to wait.
 */
export function retryDelay(failures, base = RETRY_MS, cap = MAX_RETRY_MS) {
  const index = Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 0;
  // 2**index overflows to Infinity well before anything real waits this long;
  // the cap turns it into a plain number again.
  return Math.min(base * 2 ** index, Math.max(base, cap));
}

/**
 * Human wording for a wait, for the settings page and the status ball.
 *
 * @param {number} ms
 * @returns {string | undefined} `"45 秒"`, `"2 分钟"`, or undefined for junk.
 */
export function delayText(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}

/**
 * One supervisor's view of "we keep failing": the counter, and the wait it
 * implies. Both socket supervisors (the link and the tunnels) use this so their
 * two schedules cannot drift apart.
 *
 * @param {{base?: number, cap?: number}} [options]
 */
export function createBackoff(options = {}) {
  const base = options.base ?? RETRY_MS;
  const cap = options.cap ?? MAX_RETRY_MS;
  let failures = 0;

  return {
    /** The wait to use now, and the counter it came from. */
    next() {
      const delay = retryDelay(failures, base, cap);
      failures += 1;
      return { delay, failures };
    },
    /** Something worked: the next failure starts from the floor again. */
    reset() {
      failures = 0;
    },
    get failures() {
      return failures;
    },
  };
}
