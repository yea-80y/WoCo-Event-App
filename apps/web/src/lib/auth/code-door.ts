/**
 * Putting a recovery code on an account (two doors PR 3; Fable 12-12, plan check 12-29): the order, and what the person
 * is told when it stops. Every read, write and prompt comes in through {@link CodeDoorIo}, so this runs under node.
 *
 * THE ORDER, AND WHY.
 *  1. Everything that can refuse without the code comes before the code is made: a person copies it out and checks it,
 *     and a refusal after that leaves them holding one that opens nothing. So: room on the account, the passkey's own
 *     record, the current keys, and the fresh confirm.
 *  2. The confirm is before the code window, never after it: the person has just finished with one window, and a second
 *     passkey sheet there reads as something having gone wrong.
 *  3. The key ring is stored, read back and opened with the code's own key BEFORE the change that names it onchain.
 *     After that change the account's keys are only what that ring says.
 *  4. The code's envelope is written last before the send (`added-passkey-record.ts` says why for a passkey: it cannot
 *     be taken back, and is found from the code alone).
 *  5. The record that says "this key is a code" goes only once the chain lists the key.
 *  6. "Done" is said from what was read back - the chain, the ring it names, the envelope, the record - never from
 *     what was sent.
 *  7. Replacing: the new code is proved before the old one goes. Unproved, the old one stays.
 *
 * A code is a way to recover, not a way to sign in: no device record, no login kind, nothing kept on this device.
 */
import type { RecoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import type { RemovalRead } from "@woco/shared/keyring/doors";
import { MAX_CO_OWNERS, MAX_ORDINARY_OWNERS } from "@woco/shared/safe/stack";
import { envelopeInTime } from "./added-passkey-record.js";

export type CodeDoorStep = "checking" | "confirming" | "making" | "saving" | "adding" | "proving" | "replacing";

/** The code's door as this flow holds it: zeroed when the flow ends, however it ends. */
export interface CodeDoor {
  /** Its owner key's address, lowercase. */
  address: string;
  keys: RecoveryCodeDoorKeys;
}

/** `R` is the stored key ring that carries the code (`RingChange`). */
export interface CodeDoorIo<R> {
  /** Everything about the account that would refuse the code, read fresh. Throws the refusal, in words. */
  room(replacing: string | null): Promise<void>;
  /** The passkey confirm every change of who controls the account asks for. */
  confirm(): Promise<void>;
  /** This passkey's own record (`requirePasskeyRecord`), after the confirm proved which passkey it is. */
  passkeyRecord(): Promise<"written" | "present" | "conflict" | "unavailable">;
  /** The current keys confirmed, and any change of this account's keys already under way finished. */
  settle(): Promise<void>;
  /** The code window: the person keeps the code and enters it once. Throws when closed. */
  make(): Promise<CodeDoor>;
  /** Still the same sign-in as when this began. */
  still(): boolean;
  /** The account's ring with the code in it (and this passkey, where there was none), stored. */
  ring(door: CodeDoor): Promise<R>;
  /** The stored ring, read back by its reference, opens with the code's own key. */
  ringOpens(door: CodeDoor, ring: R): Promise<boolean>;
  /** The key and the ring onto the account in one change. `envelope` runs right before it is sent. */
  add(door: CodeDoor, ring: R, envelope: (secsLeft: () => number) => Promise<void>): Promise<{ sent: boolean; listedAt: number }>;
  /** The code's envelope, first write. */
  envelope(door: CodeDoor): Promise<void>;
  /** After `add` threw past the envelope: true only when the key is certainly not on the account. */
  certainlyOff(e: unknown, door: CodeDoor): boolean;
  /** This device takes the ring it just named as the account's; false when it did not. */
  adopt(ring: R): Promise<boolean>;
  /** Write the record that says this key is a code. */
  label(door: CodeDoor): Promise<void>;
  labelled(door: CodeDoor): Promise<boolean>;
  /** The chain (at or after `listedAt`) lists the code, and the ring it names opens with the code's own key. */
  opensAccount(door: CodeDoor, listedAt: number): Promise<boolean>;
  /** The envelope, read back with the code's own keys, names this account and seed. */
  envelopeOpens(door: CodeDoor): Promise<boolean>;
  /** The old code off, and the account onto new keys it never sees. */
  removeOld(key: string, door: CodeDoor): Promise<{ newCodeKept: boolean }>;
  sleep(ms: number): Promise<void>;
}

export interface CodeDoorResult {
  address: string;
  /** Read back after the change: the account lists the code, and the code opens its keys and its envelope. */
  proved: boolean;
  /** Its record is stored: the account shows it as a recovery code. */
  labelled: boolean;
  /** Replacing: the old code is off. Null when nothing was being replaced. */
  replaced: boolean | null;
  /** What stopped the old code's removal once it had begun: the code may be off the account all the same. */
  oldCodeProblem: string | null;
}

/** When a write or a read-back after the change is tried, in ms from the one before: a new chunk takes a moment to be served. */
export const CODE_DOOR_TRIES_MS = [0, 2_000, 5_000, 10_000] as const;

export const CODE_RECORD_CONFLICT_MESSAGE =
  "This passkey's saved details point to a different account, so a recovery code can't be made with it. Sign in with another of your passkeys, or add a new one first.";
export const CODE_RECORD_UNREAD_MESSAGE = "Couldn't check this passkey just now, so no recovery code was made. Try again in a moment.";
/**
 * The person has just kept a code and passed its check, so this says plainly that it does not work - and to destroy it,
 * with the reason: its envelope may have been written before the change failed (point 4 above), and that opens the
 * account's first secret.
 */
export const CODE_NOT_ADDED_MESSAGE =
  "Your recovery code wasn't added to your account, so it won't get you back in. Delete the code and the kit you just saved - they could still open some of your account's private data - then make a new one.";
export const CODE_MAYBE_ADDED_MESSAGE =
  "We couldn't tell yet whether your recovery code was added. Keep the code and the kit for now, and look at Your passkeys in a few minutes. A passkey there that you don't recognise is this code: remove it. Then delete the code and the kit, and make a new one.";
export const CODE_ACCOUNT_CHANGED_MESSAGE = "You signed out or changed account while the code was being made.";

/**
 * Why the account cannot take a code now, from one fresh read; null when it can. Asked before the code is made, for
 * both limits the change would meet after it: the account's ways in (the last one kept free, except when `replacing`,
 * whose old code goes in the same press) and the key ring's entries, which also count keys taken off but not finished.
 */
export function codeDoorRefusal(
  read: Pick<RemovalRead, "owners" | "ringEntries">,
  self: string,
  replacing: string | null,
): "too-many" | "ring-full" | "not-listed" | null {
  const owners = read.owners.map((o) => o.toLowerCase());
  const entries = (read.ringEntries ?? []).map((o) => o.toLowerCase());
  if (replacing !== null && !owners.includes(replacing.toLowerCase())) return "not-listed";
  if (owners.length >= (replacing === null ? MAX_ORDINARY_OWNERS : MAX_CO_OWNERS)) return "too-many";
  // This passkey goes in with the code when it has no entry yet (`ringForChange`).
  const joining = entries.includes(self.toLowerCase()) ? 1 : 2;
  return entries.length + joining > MAX_CO_OWNERS ? "ring-full" : null;
}

/** The code was made and checked, and is certainly not on the account. */
export class CodeNotAddedError extends Error {
  constructor(readonly reason: unknown) {
    super(CODE_NOT_ADDED_MESSAGE);
    this.name = "CodeNotAddedError";
  }
}

/** The code was made and checked, and the change that adds it may still land. */
export class CodeMaybeAddedError extends Error {
  constructor(readonly reason: unknown) {
    super(CODE_MAYBE_ADDED_MESSAGE);
    this.name = "CodeMaybeAddedError";
  }
}

/** Try `f` until it says yes, a few times. A throw is a no. */
async function until(sleep: (ms: number) => Promise<void>, what: string, f: () => Promise<boolean>): Promise<boolean> {
  for (const ms of CODE_DOOR_TRIES_MS) {
    if (ms > 0) await sleep(ms);
    try {
      if (await f()) return true;
    } catch (e) {
      console.warn(`[auth] recovery code, ${what}:`, e);
    }
  }
  return false;
}

export async function addCodeDoor<R>(
  io: CodeDoorIo<R>,
  opts: { replace?: string; onStep?: (step: CodeDoorStep) => void } = {},
): Promise<CodeDoorResult> {
  const step = (s: CodeDoorStep) => opts.onStep?.(s);
  const old = opts.replace?.toLowerCase() ?? null;

  step("checking");
  await io.room(old);
  step("confirming");
  await io.confirm();
  step("checking");
  const record = await io.passkeyRecord();
  if (record === "conflict") throw new Error(CODE_RECORD_CONFLICT_MESSAGE);
  if (record === "unavailable") throw new Error(CODE_RECORD_UNREAD_MESSAGE);
  await io.settle();

  step("making");
  const door = await io.make();
  try {
    const { listedAt, ring } = await put(io, door, step);

    step("proving");
    const adopted = await io.adopt(ring).catch((e) => (console.warn("[auth] own ring not recorded (non-fatal):", e), false));
    let written = false;
    const [labelled, opens, envelope] = await Promise.all([
      until(io.sleep, "its record", async () => {
        if (!written) await io.label(door);
        written = true;
        return io.labelled(door);
      }),
      until(io.sleep, "the account read back", () => io.opensAccount(door, listedAt)),
      until(io.sleep, "its envelope read back", () => io.envelopeOpens(door)),
    ]);
    const proved = opens && envelope;
    const done = { address: door.address, proved, labelled };
    if (old === null) return { ...done, replaced: null, oldCodeProblem: null };
    // A code nobody could read back, or that the account cannot tell is one, never costs the person the old one. Without
    // its own ring taken here the removal would ask for the passkey again, over the window still showing the new code.
    // And never a removal on an account signed in here since.
    if (!proved || !labelled || !adopted || !io.still()) return { ...done, replaced: false, oldCodeProblem: null };

    step("replacing");
    try {
      const { newCodeKept } = await io.removeOld(old, door);
      // Proved before the account moved to new keys: a new code left out of those opens nothing any more.
      return { ...done, proved: newCodeKept, replaced: true, oldCodeProblem: null };
    } catch (e) {
      console.warn("[auth] the old recovery code was not removed:", e);
      return { ...done, replaced: false, oldCodeProblem: e instanceof Error ? e.message : String(e) };
    }
  } finally {
    for (const k of Object.values(door.keys) as Uint8Array[]) k.fill(0);
  }
}

/** From the checked code to the account: past here every failure is one of the two errors that say what to do with it. */
async function put<R>(io: CodeDoorIo<R>, door: CodeDoor, step: (s: CodeDoorStep) => void): Promise<{ ring: R; listedAt: number }> {
  // Set as the envelope is written, the last thing before the send: until then nothing can have reached the account.
  let sending = false;
  try {
    if (!io.still()) throw new Error(CODE_ACCOUNT_CHANGED_MESSAGE);
    step("saving");
    const ring = await io.ring(door);
    if (!(await until(io.sleep, "the stored keys read back", () => io.ringOpens(door, ring)))) {
      throw new Error("the stored key ring does not open with the code");
    }
    if (!io.still()) throw new Error(CODE_ACCOUNT_CHANGED_MESSAGE);
    step("adding");
    const { sent, listedAt } = await io.add(door, ring, async (secsLeft) => {
      const failed = await envelopeInTime({ envelope: () => io.envelope(door), sleep: io.sleep }, secsLeft);
      if (failed) throw failed.why instanceof Error ? failed.why : new Error(String(failed.why));
      sending = true;
    });
    // A new key is never listed before its own add: a change with nothing to send means this is not one.
    if (!sent) throw new Error("the recovery code's key was already on the account");
    return { ring, listedAt };
  } catch (e) {
    console.warn("[auth] recovery code not added:", e);
    throw !sending || io.certainlyOff(e, door) ? new CodeNotAddedError(e) : new CodeMaybeAddedError(e);
  }
}
