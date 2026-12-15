/**
 * One passkey removal at a time for an account in this browser (#186, Fable 12-07 risk 6): two tabs resuming the same
 * removal would deploy every website twice and record the second's refusals as failures. Held from the press (or the
 * resume at open) until the background finish ends.
 *
 * Web Locks span every tab of the origin; where a browser has none, a set in this tab is the fallback.
 */

export const REMOVAL_BUSY_MESSAGE = "WoCo is still finishing your last passkey removal - try again in a few minutes.";

/** The part of `navigator.locks` used here. */
export interface LockManagerLike {
  request(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => unknown): Promise<unknown>;
}

const heldHere = new Set<string>();

function lockName(account: string): string {
  return `woco:passkey-removal:${account.toLowerCase()}`;
}

function takeHere(name: string): (() => void) | null {
  if (heldHere.has(name)) return null;
  heldHere.add(name);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    heldHere.delete(name);
  };
}

/**
 * The account's removal lock, or null when another tab (or this one) holds it. The returned release may be called
 * more than once.
 */
export async function takeRemovalLock(
  account: string,
  locks: LockManagerLike | undefined = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks,
): Promise<(() => void) | null> {
  const name = lockName(account);
  if (!locks?.request) return takeHere(name);
  try {
    return await new Promise<(() => void) | null>((resolve, reject) => {
      locks
        .request(name, { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(null);
            return;
          }
          // Held until released: the callback's promise is the lock's life.
          return new Promise<void>((release) => {
            let released = false;
            resolve(() => {
              if (released) return;
              released = true;
              release();
            });
          });
        })
        .catch(reject);
    });
  } catch (e) {
    // A browser that refuses locks here (a sandboxed frame): this tab's own set still stops a second runner in it.
    console.warn("[keyring] the removal lock could not be taken across tabs:", e);
    return takeHere(name);
  }
}
