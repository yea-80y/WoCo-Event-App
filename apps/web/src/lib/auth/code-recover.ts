/**
 * Getting back into an account with a recovery code (two doors PR 4; Fable 12-11 design, plan check 12-29): the order,
 * and what the person is told when it stops. Two steps with a seam between them (seam-test rule):
 *
 *   A  {@link openWithCode}  the code's keys open the account. Reads only.
 *   B  {@link putPasskeyOn}  a passkey, handed in as a PARAMETER, becomes a way in, signed by the code's owner key.
 *
 * A code is a way back in, never a way to sign in: B ends with a passkey the account lists, and the store signs in as
 * that passkey by the same rule as a linked device's (`runSafeLinkSignIn`).
 *
 * WHO IS BELIEVED. The code's envelope and the kit's address only say WHICH account to ask about. The chain says
 * whether the code is still one of its ways in, and which key ring is the account's; the ring, opened with the code's
 * own box key, gives the account's secrets. The envelope's seed must be the ring's generation 0 (T2.6): two answers
 * that disagree write nothing.
 *
 * ORDER IN B, as any add's: the ring stored and opened again with the new passkey's own key, then (inside the change's
 * minute) the device record, the envelope last, then the send. Nothing but the ring - unnamed until the change lands,
 * and sealed - is written before the change is ready to go.
 *
 * WHAT IS CERTAIN. Before the envelope is written nothing was sent, so every failure is "not added". After it, only a
 * final read that shows the key off the account is; anything else is "maybe", and "Try again" with the SAME passkey
 * finds out: if the account lists it by then, it only signs in.
 */
import type { KeyRing, KeyRingMember } from "@woco/shared/keyring/ring";
import { MAX_RECOVERY_OWNERS } from "@woco/shared/safe/stack";
import type { SafeAccountState } from "@woco/shared/safe/account-state";
import type { AccountChain } from "./account-chain.js";
import { addedPasskeyRecord } from "./added-passkey-record.js";
import type { CodeDoor } from "./code-door.js";
import type { LinkSecret } from "./pairing-channel.js";
import { SafeAccountChangedError, SafeOpDeadError, SafeOpRefusedError } from "./safe-account.js";
import type { SafePortabilityRead } from "./safe-portability.js";
import { safeSignInRefusalMessage, signInStanding, type SafeStandingReader } from "./safe-signin.js";
import { ShownError } from "../shown-error.js";

// ── What the person is told ─────────────────────────────────────────────────

export type CodeRecoverRefusal =
  /** Nothing says which account: the screen asks for the kit's address. */
  | "no-account"
  | "unread-account"
  | "not-at-address"
  | "not-listed"
  | "left-out"
  | "mismatch"
  | "full"
  | "threshold"
  | "not-ours"
  | "unread";

// About 1 mistyped code in 1,024 still passes the code's own check (must-do 5): "no account" always says to look again.
const MESSAGES: Readonly<Record<CodeRecoverRefusal, string>> = Object.freeze({
  "no-account":
    "We found no account for this code. Check each character against your copy - one wrong character can still look like a real code. If they all match, enter your account address from your recovery kit.",
  "unread-account": "Couldn't look up this code just now. Try again in a moment, or enter your account address from your recovery kit.",
  "not-at-address":
    "This code doesn't open the account at that address. Check each character of the code and of the address against your copy. If you've made more than one code, only the newest works.",
  "not-listed":
    "This code isn't on your account any more - it was replaced or removed, or adding it never finished. If you have a newer code, use that one.",
  "left-out": "This code can't open your account's newest keys, so it can't get you back in. If you have a newer code, use that one.",
  mismatch: "What this code opens doesn't match your account, so nothing was changed. If you have a newer code, use that one.",
  full: "Your account can't take another way in until an old one is removed, on a device that's signed in. Nothing was changed.",
  threshold: safeSignInRefusalMessage("threshold"),
  "not-ours": safeSignInRefusalMessage("not-ours"),
  unread: "Couldn't check your account just now. Nothing was changed - try again in a moment.",
});

/** The code did not open an account. Nothing was written, whatever the reason. */
export class CodeRecoverRefusedError extends ShownError {
  constructor(readonly reason: CodeRecoverRefusal) {
    super(MESSAGES[reason]);
    this.name = "CodeRecoverRefusedError";
  }
}

export const RECOVER_CLOSED_MESSAGE = "Your recovery was closed. Enter your code again to start over.";
export const PASSKEY_NOT_ADDED_MESSAGE = "Your new passkey wasn't added to your account. Try again - your recovery code still works.";
export const PASSKEY_MAYBE_ADDED_MESSAGE =
  "We couldn't tell yet whether your new passkey was added. Wait a minute, then press Try again. Your recovery code still works.";

/** The passkey is certainly not on the account. A reason written for the person is what they see. */
export class PasskeyNotAddedError extends ShownError {
  constructor(readonly reason: unknown) {
    super(isWorded(reason) && reason.message ? reason.message : PASSKEY_NOT_ADDED_MESSAGE);
    this.name = "PasskeyNotAddedError";
  }
}

/** The change that adds the passkey may still land. */
export class PasskeyMaybeAddedError extends ShownError {
  constructor(readonly reason: unknown) {
    super(PASSKEY_MAYBE_ADDED_MESSAGE);
    this.name = "PasskeyMaybeAddedError";
  }
}

function isWorded(e: unknown): e is Error {
  return e instanceof ShownError || e instanceof SafeOpRefusedError || e instanceof SafeAccountChangedError || e instanceof SafeOpDeadError;
}

/** The kit's "Account:" address as typed or pasted, or null when it is not one. */
export function kitAddress(text: string): string | null {
  const a = text.trim().replace(/^account:\s*/i, "").toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(a) && !/^0x0{40}$/.test(a) ? a : null;
}

// ── A: the code opens the account ───────────────────────────────────────────

export interface OpenWithCodeIo {
  /** The code's envelope, read with its own keys (`readSafePortability`: thorough). */
  readEnvelope(door: CodeDoor): Promise<SafePortabilityRead>;
  /** The account read on its chain (`safeSignInReader`). */
  read: SafeStandingReader;
  /** A ring by reference, checked against its own bytes. */
  fetchRing(ref: string): Promise<KeyRing>;
  sleep(ms: number): Promise<void>;
}

/** What the code opened. Holds the account's secrets: kept in memory only, dropped when the recovery ends. */
export interface OpenedAccount {
  account: string;
  /** S_0. */
  seed: string;
  chain: AccountChain;
  state: SafeAccountState;
  ring: KeyRing;
}

/** When the ring is fetched, in ms from the try before. */
export const RECOVER_RING_TRIES_MS = [0, 1_500, 4_000] as const;

const hex = (b: Uint8Array) => {
  let s = "0x";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
};

async function tries<T>(sleep: (ms: number) => Promise<void>, f: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (const ms of RECOVER_RING_TRIES_MS) {
    if (ms > 0) await sleep(ms);
    try {
      return await f();
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** `account` as the chain has it now, opened with the code's key; `seed`: what its generation 0 must be, when known. */
async function openAccount(
  io: OpenWithCodeIo,
  door: CodeDoor,
  account: string,
  known: { seed: string | null; from: "envelope" | "address"; minBlock?: number },
): Promise<OpenedAccount> {
  const floor = known.minBlock;
  const read: SafeStandingReader = floor === undefined ? io.read : (a, min) => io.read(a, Math.max(min ?? 0, floor));
  const { standing, state } = await signInStanding(read, account, door.address, { sleep: io.sleep });
  switch (standing) {
    case "owner":
      break;
    case "threshold":
    case "not-ours":
      throw new CodeRecoverRefusedError(standing);
    case "unread":
      throw new CodeRecoverRefusedError("unread");
    default:
      // T3.4: whatever the envelope or the kit says, a key the account does not list opens nothing and writes nothing.
      throw new CodeRecoverRefusedError(known.from === "envelope" ? "not-listed" : "not-at-address");
  }
  // A code goes on in the same change as the ring that carries it, so a listed code without a ring is not one of ours.
  if (!state?.ring) throw new CodeRecoverRefusedError("left-out");
  const ref = state.ring;
  const [{ openKeyRing, KeyRingOpenError }, { passkeyBoxKeypairFromSeed }] = await Promise.all([
    import("@woco/shared/keyring/ring"),
    import("@woco/shared/keyring/account-secret"),
  ]);
  const ring = await tries(io.sleep, () => io.fetchRing(ref)).catch((e) => {
    console.warn("[auth] recovery: the account's key ring could not be read:", e);
    throw new CodeRecoverRefusedError("unread");
  });
  const box = passkeyBoxKeypairFromSeed(door.keys.boxSeed);
  let opened: Awaited<ReturnType<typeof openKeyRing>>;
  try {
    opened = await openKeyRing(ring, { expectedParent: account, coOwner: door.address, boxSecretKey: box.secretKey });
  } catch (e) {
    if (!(e instanceof KeyRingOpenError)) throw e;
    console.warn("[auth] recovery: the code does not open the account's key ring:", e.reason);
    throw new CodeRecoverRefusedError(e.reason === "not-enrolled" ? "left-out" : "mismatch");
  } finally {
    box.secretKey.fill(0);
  }
  try {
    const first = opened.gen === 0 ? opened.secret : opened.prior[0];
    // T2.6. A ring whose generation 0 this code cannot read has no seed to hand on either.
    if (!first || (known.seed !== null && hex(first) !== known.seed)) throw new CodeRecoverRefusedError("mismatch");
    const secrets: string[] = [];
    for (let g = 1; g < opened.gen; g++) secrets.push(opened.prior[g] ? hex(opened.prior[g]!) : "");
    if (opened.gen > 0) secrets.push(hex(opened.secret));
    return { account, seed: hex(first), chain: { ringRef: ref, gen: opened.gen, secrets }, state, ring };
  } finally {
    opened.secret.fill(0);
    for (const p of opened.prior) p?.fill(0);
  }
}

/** Room for `key`: the account's ways in and the ring's entries, which also count keys taken off but not finished. */
function checkRoom(o: OpenedAccount, key: string | null): void {
  const has = (list: readonly string[]) => key !== null && list.some((k) => k.toLowerCase() === key);
  const { owners } = o.state;
  const entries = o.ring.entries.map((e) => e.statement.coOwner);
  if ((!has(owners) && owners.length >= MAX_RECOVERY_OWNERS) || (!has(entries) && entries.length >= MAX_RECOVERY_OWNERS)) {
    throw new CodeRecoverRefusedError("full");
  }
}

/**
 * Step A. Which account: the code's own envelope, else `address` (the kit's, or what a password manager kept beside the
 * code). Throws {@link CodeRecoverRefusedError}; "no-account" and "unread-account" mean the screen should ask for the
 * address and call again.
 */
export async function openWithCode(io: OpenWithCodeIo, door: CodeDoor, address: string | null): Promise<OpenedAccount> {
  const envelope = await io.readEnvelope(door).catch((e): SafePortabilityRead => ({ status: "unreadable", reason: String(e) }));
  if (envelope.status !== "found") console.warn(`[auth] recovery: the code's envelope is ${envelope.status}`);
  const named = envelope.status === "found" ? envelope.value : null;
  const account = named?.account ?? address?.toLowerCase() ?? null;
  if (!account) throw new CodeRecoverRefusedError(envelope.status === "absent" ? "no-account" : "unread-account");
  const opened = await openAccount(io, door, account, { seed: named?.identitySeed ?? null, from: named ? "envelope" : "address" });
  checkRoom(opened, null);
  return opened;
}

// ── B: a passkey becomes a way in ───────────────────────────────────────────

export type RecoverStep = "checking" | "saving" | "adding";

/** `P`: the passkey as the live half holds it. Only its address is this module's business. */
export interface PutPasskeyIo<P extends { address: string }> extends OpenWithCodeIo {
  /** The code's own short session (`code-session.ts`), new for every try. */
  begin(door: CodeDoor, account: string): Promise<void>;
  /** Write the record that says this key is a code, if it is not there (must-do 3). Only ever called for a listed code. */
  heal(door: CodeDoor, account: string): Promise<void>;
  /** The passkey as a member of the account's key ring: only its holder can make this. */
  member(account: string, passkey: P): Promise<KeyRingMember>;
  storeRing(ring: KeyRing): Promise<string>;
  /** The stored ring, read back by its reference, opens with the passkey's own box key. */
  ringOpens(account: string, ref: string, passkey: P): Promise<boolean>;
  /** The key and the ring onto the account in one change; `record` runs right before it is sent. */
  add(
    door: CodeDoor,
    account: string,
    key: string,
    ring: { prev: string; next: string },
    record: (plannedAt: number, secsLeft: () => number) => Promise<{ nonce: string }>,
    revoke: () => Promise<void>,
  ): Promise<{ sent: boolean; listedAt: number }>;
  /** The passkey's device record, signed by the code's owner key. */
  grant(door: CodeDoor, account: string, passkey: P, plannedAt: number): Promise<{ nonce: string }>;
  revoke(door: CodeDoor, account: string, passkey: P, grantNonce: string): Promise<void>;
  /** The passkey's own envelope, first write. */
  envelope(account: string, seed: string, passkey: P): Promise<void>;
  /** After `add` threw past the envelope: true only when the key is certainly not on the account. */
  certainlyOff(e: unknown, key: string): boolean;
}

/** What the store signs in with: `listedAt` and the chain as a linked device's answer carries them. */
export type RecoveredAccount = LinkSecret & { chain: AccountChain; listedAt: number };

/**
 * Step B. The account is read again first: a person takes their time over a passkey. A passkey the account lists
 * already, in its ring - a try before this one that landed after all - is done, and nothing is sent.
 */
export async function putPasskeyOn<P extends { address: string }>(
  io: PutPasskeyIo<P>,
  door: CodeDoor,
  opened: Pick<OpenedAccount, "account" | "seed" | "state">,
  passkey: P,
  onStep: (s: RecoverStep) => void = () => {},
): Promise<RecoveredAccount> {
  const { account, seed } = opened;
  const key = passkey.address.toLowerCase();
  onStep("checking");
  await io.begin(door, account).catch((e) => {
    throw new PasskeyNotAddedError(e);
  });
  let healed: Promise<void> | null = null;
  for (let again = false; ; again = true) {
    const now = await openAccount(io, door, account, { seed, from: "envelope", minBlock: opened.state.block });
    // The chain lists the code: its record may be written. Beside the change, never in its way.
    healed ??= io.heal(door, account).catch((e) => console.warn("[auth] recovery: the code's own record was not healed:", e));
    const listed = now.state.owners.some((o) => o.toLowerCase() === key);
    if (listed && now.ring.entries.some((e) => e.statement.coOwner === key)) {
      await healed;
      return { parent: account, seed, chain: now.chain, listedAt: now.state.block };
    }
    checkRoom(now, key);
    try {
      const done = await put(io, door, now, passkey, key, onStep);
      await healed;
      return done;
    } catch (e) {
      // Changed by another device between the read and the change: read and planned once more, as nothing was changed.
      if (!again && e instanceof PasskeyNotAddedError && e.reason instanceof SafeAccountChangedError) continue;
      throw e;
    }
  }
}

async function put<P extends { address: string }>(
  io: PutPasskeyIo<P>,
  door: CodeDoor,
  now: OpenedAccount,
  passkey: P,
  key: string,
  onStep: (s: RecoverStep) => void,
): Promise<RecoveredAccount> {
  const { account, seed, chain } = now;
  // Set as the envelope is written, the last thing before the send: until then nothing can have reached the account.
  let sending = false;
  try {
    onStep("saving");
    const { ringWithMembers } = await import("../keyring/members.js");
    const ring = await ringWithMembers({
      parent: account,
      seed,
      chain,
      current: { ref: chain.ringRef, ring: now.ring },
      onChain: [...now.state.owners, key],
      add: [await io.member(account, passkey)],
      carryUnlisted: true,
      recovery: true,
    });
    const next = await io.storeRing(ring);
    // After the change the account's keys are only what this ring says: the passkey must open it first.
    if (!(await tries(io.sleep, async () => {
      if (!(await io.ringOpens(account, next, passkey))) throw new Error("not opened");
      return true;
    }))) throw new Error("the stored key ring does not open with the new passkey");

    onStep("adding");
    let grantNonce: string | null = null;
    const { sent, listedAt } = await io.add(
      door,
      account,
      key,
      { prev: chain.ringRef, next },
      (plannedAt, secsLeft) =>
        addedPasskeyRecord(
          {
            grant: async (at) => {
              const g = await io.grant(door, account, passkey, at);
              grantNonce = g.nonce;
              return g;
            },
            envelope: async () => {
              await io.envelope(account, seed, passkey);
              sending = true;
            },
            revoke: (nonce) => io.revoke(door, account, passkey, nonce),
            sleep: io.sleep,
          },
          plannedAt,
          secsLeft,
        ),
      async () => {
        if (grantNonce !== null) await io.revoke(door, account, passkey, grantNonce);
      },
    );
    return { parent: account, seed, chain: sent ? { ...chain, ringRef: next } : chain, listedAt };
  } catch (e) {
    console.warn("[auth] recovery: the new passkey was not added:", e);
    throw !sending || io.certainlyOff(e, key) ? new PasskeyNotAddedError(e) : new PasskeyMaybeAddedError(e);
  }
}
