/**
 * Writes this tab holds back for a moment (#186, Fable 12-07 removal design): from a passkey removal's first copy
 * until this device takes the account's new keys, nothing is signed under the keys being left. An edit saved there
 * after its feed was copied would be lost when the account moves to the new keys. Checked where every client-signed
 * chunk leaves (`postSignedSoc`), and up front where an action begins, so nothing half-starts.
 *
 * In memory, this tab only: another device's edit in that window is not held (rare, and the design accepts it).
 */

export const WRITES_HELD_MESSAGE = "Your account is being secured - try again in a few minutes.";

export class WritesHeldError extends Error {
  constructor() {
    super(WRITES_HELD_MESSAGE);
    this.name = "WritesHeldError";
  }
}

/** A write signed by a key whose account is no longer the one signed in here (Fable 12-07 sign-off, finding 3). */
export class WritesStoppedError extends Error {
  constructor() {
    super("This write belongs to an account that is no longer signed in here.");
    this.name = "WritesStoppedError";
  }
}

const held = new Map<string, number>();
const bound = new Map<string, Set<() => boolean>>();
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

/**
 * Writes signed by `owner` go out only while `alive()` holds: a passkey removal binds its new key to "this account is
 * still the one signed in here", so a chunk it signed - a paced retry included - is never relayed on another
 * account's session (F4). Released by the returned function (more than once is fine).
 */
export function bindWritesTo(owner: string, alive: () => boolean): () => void {
  const k = norm(owner);
  let set = bound.get(k);
  if (!set) bound.set(k, (set = new Set()));
  const check = () => alive();
  set.add(check);
  return () => {
    const s = bound.get(k);
    if (!s) return;
    s.delete(check);
    if (s.size === 0) bound.delete(k);
  };
}

/**
 * Throws {@link WritesHeldError} while writes signed by `owner` are held, and {@link WritesStoppedError} when `owner`
 * is bound to an account no longer signed in here. Checked where every client-signed chunk leaves, each send.
 */
export function assertWritable(owner: string): void {
  const k = norm(owner);
  if (held.has(k)) throw new WritesHeldError();
  const checks = bound.get(k);
  if (checks) for (const alive of checks) if (!alive()) throw new WritesStoppedError();
}

/** Any write held in this tab: the cheap first look before {@link writesHeldBy}. */
export function writesHeld(): boolean {
  return held.size > 0;
}

/**
 * Writes signed by `owner` held in this tab: for the start of an action, asked of the signer it would sign with, so a
 * hold on keys this device has since left, or on another account's, never stops it (Fable 12-08 gap 1 consult).
 */
export function writesHeldBy(owner: string | null | undefined): boolean {
  return !!owner && held.has(norm(owner));
}
