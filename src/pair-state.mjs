/**
 * The gateway's answer to "does the edge still accept our access key?", and how
 * often it is allowed to interrupt.
 *
 * Only the edge can answer the first question: the key was issued there, and
 * this machine keeps no expiry of its own. So this module holds no expiry
 * arithmetic — it records the instruction the edge sends, and forgets it when
 * the edge reports a usable key again.
 *
 * `at` is the instruction's identity: a new instruction — a fresh connection, a
 * change of reason — gets a new stamp, and the dialog is handed out at most once
 * per stamp. That is what makes closing it final, with no timer and no client
 * memory holding the state.
 *
 * The second question is the cap. The instruction comes from the far end, so
 * without a limit the far end decides how often it may put a dialog in front of
 * the person at this machine, and "once per heartbeat" is not a limit. Two
 * hand-outs per ten minutes is enough to be seen and too few to nag. The
 * settings page still states the condition at all times: only the interruption
 * is rationed, and only the automatic one — pressing 「填配对码」 is the user's
 * own doing and never counts.
 *
 * The budget is spent when a prompt is handed to a caller, never when the edge
 * merely repeats itself. An earlier revision spent it on every poll that
 * answered "yes", which let two page loads exhaust the quota before anything
 * was on screen — and then the dialog could not come up at all for ten minutes.
 */

/** How many prompts may be handed out inside one window. */
export const PROMPT_LIMIT = 2;
/** The rolling window the limit applies to. */
export const PROMPT_WINDOW_MS = 10 * 60 * 1000;

/**
 * @param {() => number} [now] - injectable clock, so a test need not sleep.
 */
export function createPairState(now = Date.now) {
  /** @type {{reason: "missing" | "expired", at: number, granted: boolean, shown: boolean} | undefined} */
  let current;
  /** When prompts were handed out, oldest first. */
  let handed = [];

  return {
    /**
     * Record the edge's instruction.
     *
     * @param {string} reason - `"expired"`, or anything else meaning "no key".
     * @param {boolean} [force] - treat this as a new instruction even when the
     *   reason is unchanged. A fresh connection does: the remote is reporting
     *   on the link it just accepted, and that report is what the prompt exists
     *   to answer. Without it, a machine whose key died while it was offline
     *   would stay silent until the next expiry.
     * @returns {boolean} whether anything changed, so the caller only logs news.
     */
    note(reason, force = false) {
      const next = reason === "expired" ? "expired" : "missing";
      if (!force && current !== undefined && current.reason === next) return false;
      current = { reason: next, at: now(), granted: false, shown: false };
      return true;
    },
    /** Forget the instruction: the edge holds a key it accepts. */
    clear() {
      if (current === undefined) return false;
      current = undefined;
      // A new pairing cycle gets a fresh budget. Nothing about a key that no
      // longer exists should keep rationing the next one.
      handed = [];
      return true;
    },
    /** The standing instruction as a plain object, or null. */
    get value() {
      return current === undefined ? null : { ...current };
    },
    /**
     * The answer to one `/remote/api/pair-state` poll.
     *
     * @param {{local?: boolean, peek?: boolean}} [input] - `local` is whether
     *   the caller is this machine, the only place a six-digit code is typed.
     *   `peek` asks the same question without taking the prompt: a diagnostic
     *   request must not swallow the one hand-out the instruction gets.
     * @returns {{local: boolean, needed: boolean, reason: string, since: number, retryAt: number}}
     */
    answer(input = {}) {
      const local = input.local === true;
      const peek = input.peek === true;
      const instruction = current;

      if (instruction === undefined) {
        return { local, needed: false, reason: "", since: 0, retryAt: 0 };
      }

      const base = { local, reason: instruction.reason, since: instruction.at, retryAt: 0 };
      if (!local) return { ...base, needed: false };

      // Already handed out for this instruction: a reload is not a way to
      // summon the dialog again, and it costs nothing.
      if (instruction.shown) return { ...base, needed: false };

      const at = now();
      // Drop hand-outs that have fallen out of the window, on every path: a
      // peek must read the same quota a real hand-out would see.
      handed = handed.filter((stamp) => at - stamp < PROMPT_WINDOW_MS);
      const room = instruction.granted || handed.length < PROMPT_LIMIT;

      if (peek) return { ...base, needed: room };

      if (!instruction.granted) {
        if (!room) {
          // The quota for this window is gone. The instruction keeps standing,
          // so a poll after the window slides still gets to show it once.
          return { ...base, needed: false, retryAt: handed[0] + PROMPT_WINDOW_MS };
        }
        handed.push(at);
        instruction.granted = true;
      }

      instruction.shown = true;
      return { ...base, needed: true };
    },
  };
}
