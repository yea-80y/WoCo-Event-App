/**
 * Reads the kept copy behind a public page again by itself, so its next visitor does not wait
 * for Swarm: a few seconds after something dropped it, and, while it does not read whole, again
 * at growing waits. A save is when that happens: everything of that organiser's is read at once,
 * a few reads run out of time, and the page's next visitor waited 10 s (measured 2026-12-31).
 */
const MIN = 60_000;
/** After the last change: an edit is several saves, and the last one is the one to read. */
const SOON_MS = 4_000;
/** The first is long enough that bee is not asked for a missing chunk several times inside a minute (it then stops
 *  looking for one), and the last is shorter than a copy with something missing is kept (`keep: "briefly"`). */
const AGAIN_MS = [20_000, MIN, 2 * MIN, 4 * MIN];
/** About an hour. After that the next visitor's read, or the half-daily round, starts it over. */
const TRIES = 17;

let waits = { soon: SOON_MS, again: AGAIN_MS };

export interface Rereads {
  /** Its copy was dropped. */
  soon(key: string): void;
  /** One read of it ended, whoever asked for it. `again`: it is worth another. */
  ended(key: string, again: boolean): void;
}

/** `read` must report to `ended`, and must not be answered from what is kept. */
export function createRereads(read: (key: string) => Promise<unknown>): Rereads {
  /** `tries` = 0: the read after a change. No timer: that read is under way. */
  const due = new Map<string, { tries: number; timer?: NodeJS.Timeout }>();

  function plan(key: string, tries: number, ms: number): void {
    clearTimeout(due.get(key)?.timer);
    const timer = setTimeout(() => {
      due.set(key, { tries });
      void read(key);
    }, ms).unref();
    due.set(key, { tries, timer });
  }

  return {
    soon: (key) => plan(key, 0, waits.soon),
    ended(key, again) {
      const { tries, timer } = due.get(key) ?? { tries: 0 };
      if (timer && tries === 0) return; // it may have started before the change that one is for
      if (!again || tries >= TRIES) {
        clearTimeout(timer);
        due.delete(key);
      } else if (!timer) {
        plan(key, tries + 1, waits.again[Math.min(tries, waits.again.length - 1)]!);
      }
    },
  };
}

/** Tests only: the waits, for everything that rereads. */
export const __rereadsTestHooks = {
  setWaits(soon = SOON_MS, again = AGAIN_MS): void {
    waits = { soon, again };
  },
};
