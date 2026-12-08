/**
 * Writes this tab holds back for a moment (#186, Fable 12-07 removal design): from a passkey removal's first copy
 * until this device takes the account's new keys, nothing is signed under the keys being left. An edit saved there
 * after its feed was copied would be lost when the account moves to the new keys. Checked where every client-signed
 * chunk leaves (`postSignedSoc`), and up front where an action begins, so nothing half-starts.
 *
 * In memory, this tab only: another device's edit in that window is not held (rare, and the design accepts it).
 */

export const WRITES_HELD_MESSAGE = "Your account is being secured - try again in a minute.";

export class WritesHeldError extends Error {
  constructor() {
    super(WRITES_HELD_MESSAGE);
    this.name = "WritesHeldError";
  }
}

const held = new Map<string, number>();
const norm = (owner: string) => owner.toLowerCase().replace(/^0x/, "");

/** Hold writes signed by `owner` until the returned release (called more than once, it releases once). */
export function holdWritesBy(owner: string): () => void {
  const k = norm(owner);
  held.set(k, (held.get(k) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (held.get(k) ?? 1) - 1;
    if (n <= 0) held.delete(k);
    else held.set(k, n);
  };
}

/** Throws {@link WritesHeldError} while writes signed by `owner` are held. */
export function assertWritable(owner: string): void {
  if (held.has(norm(owner))) throw new WritesHeldError();
}

/** Any write held in this tab: for the start of an action, before anything is sent. */
export function writesHeld(): boolean {
  return held.size > 0;
}
