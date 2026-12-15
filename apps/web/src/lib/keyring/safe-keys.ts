/**
 * The key-ring flows' Safe side (5b4b): the ring's members from the account's own owner list on Base, the ring
 * named alone (enrolment, giving keys), the removal's flip with ledger v3's account key, and the check at unlock
 * that replaces the v2 catch-up (Fable 5b4 consult Q3 c: "a read at unlock ... never an automatic move").
 *
 * Lazy, with `account-keys.ts`; the store lends its Safe account through a `SafeCoOwnerHost`.
 */
import { anchorToRingRef } from "@woco/shared/keyring/anchor";
import type { SafeBlockTag } from "@woco/shared/safe/account-state";
import type { SafeRingMove } from "@woco/shared/safe/calls";
import { prepareSafeOp, readAccount, SafeOpDeadError, safeRingMembers, type SafeAccountKeyMove, type SafeOpResult } from "../auth/safe-account.js";
import { prepareRemoveCoOwnersWithRing, type SafeCoOwnerHost } from "../auth/safe-co-owner-flows.js";
import { builtOnFlip as sharedBuiltOnFlip } from "./ring-lineage.js";

const ZERO_ADDRESS = `0x${"0".repeat(40)}`;

/**
 * The same host for a write nobody tapped for (an unlock's enrolment, a removal resumed): a refusal to sponsor
 * because the account is locked is a quiet `SafeOpLockedError`, never the unlock sheet out of nowhere (5b5).
 */
export function quietSafeHost(h: SafeCoOwnerHost): SafeCoOwnerHost {
  return { ...h, env: async () => ({ ...(await h.env()), sponsorHooks: undefined }) };
}

async function opened(h: SafeCoOwnerHost) {
  const account = h.account();
  const signer = h.signer();
  if (!account || !signer) throw new Error(h.lockedMessage());
  return { env: await h.env(), account: account.toLowerCase(), signer };
}

/** Who the ring is sealed to: every owner once deployed, else the key that created the account. Throws unread. */
export async function safeRingListed(h: SafeCoOwnerHost): Promise<string[]> {
  const { env, account, signer } = await opened(h);
  return safeRingMembers(env, account, signer.address);
}

/**
 * The account's owners from a read at or above `minBlock` (a removal's flip block: a read behind it would show the
 * removed passkeys still on). Lower case; throws unread or when every RPC is behind.
 */
export async function safeListedAt(h: SafeCoOwnerHost, minBlock: number): Promise<string[]> {
  const account = h.account();
  if (!account) throw new Error(h.lockedMessage());
  const s = await readAccount(await h.env(), account.toLowerCase(), minBlock);
  return s.owners.map((o) => o.toLowerCase());
}

/**
 * Ledger v3's account key for this account (the key every event's terms follow) from a read at or above `minBlock`,
 * lower case; null when none is set. Throws unread or when every RPC is behind - a lagging node only means "try
 * again", never a wrong answer (Fable delta check of a1d395e7).
 */
export async function safeAccountKeyAt(h: SafeCoOwnerHost, minBlock: number): Promise<string | null> {
  const account = h.account();
  if (!account) throw new Error(h.lockedMessage());
  const s = await readAccount(await h.env(), account.toLowerCase(), minBlock);
  const key = s.accountKey?.key?.toLowerCase();
  return !key || key === ZERO_ADDRESS ? null : key;
}

/** The anchor onto `ring`, alone: the same generation (enrolment, giving keys), so no account key rides. */
export async function safeSetRing(h: SafeCoOwnerHost, ring: SafeRingMove): Promise<{ confirmed: boolean }> {
  const { env, account, signer } = await opened(h);
  const prepared = await prepareSafeOp(env, account, signer, { kind: "ring", ring });
  if (prepared.kind === "op") await prepared.send();
  return { confirmed: true };
}

/** A rotation's account key: the new generation's organiser key, null only when no ledger is pinned. */
export function safeAccountKeyMove(ledger: string | null, key: string, outgoing: string): SafeAccountKeyMove | null {
  return ledger ? { ledger, key: key.toLowerCase(), outgoing: outgoing.toLowerCase() } : null;
}

/**
 * The removal's flip: `going` off, the anchor onto `ring` and the account key with them - one op. A ring move without
 * the key is refused here (Fable 13, 16): the allowlist cannot tell it from giving keys, and it would leave every
 * event on a key the removed passkey derives. With no ledger pinned (Base before 5c) there is nowhere for that key to
 * go, so the flip is refused too: never a removal that looks done with the events left behind. `accountKeyIssue`:
 * the op landed, the key read back is not the planned one (reported, never repaired).
 */
export async function safeFlip(
  h: SafeCoOwnerHost,
  going: readonly string[],
  ring: SafeRingMove,
  move: SafeAccountKeyMove | null,
): Promise<{ confirmed: true; block: number; accountKeyIssue?: string }> {
  const ledger = (await h.env()).pins.ledger2;
  if (!ledger) throw new Error("safe rotation: no ledger pinned - the events' key would have nowhere to go");
  if (move?.ledger.toLowerCase() !== ledger.toLowerCase()) {
    throw new Error("safe rotation: with a ledger pinned the flip must carry the account key");
  }
  const prepared = await prepareRemoveCoOwnersWithRing(h, going, ring, move);
  let r: SafeOpResult;
  try {
    r = await prepared.send();
  } catch (e) {
    // Sent: only an op past its validity on chain provably never lands (`SafeOpDeadError`). Anything else - no
    // answer, a read that failed after it, "the account changed" - may have landed (Fable 12-08 gap 1 consult).
    if (!(e instanceof SafeOpDeadError) && typeof e === "object" && e !== null) sentMayHaveLanded.add(e);
    throw e;
  }
  return { confirmed: true, block: r.block, ...(r.accountKeyIssue ? { accountKeyIssue: r.accountKeyIssue } : {}) };
}

const sentMayHaveLanded = new WeakSet<object>();

/**
 * Whether `e`, thrown by {@link safeFlip}, leaves its op able to have landed: thrown after the op was sent, and not a
 * proven death. Everything thrown before the send (a cancelled confirm, a refused sponsor, a failed read) is false.
 */
export function safeFlipMayHaveLanded(e: unknown): boolean {
  return typeof e === "object" && e !== null && sentMayHaveLanded.has(e);
}

/** How long a removal waits for Base's `safe` head to hold its flip, and how often it looks (5b4b-1b). */
export const SAFE_FLIP_HOLD_WAIT_MS = 5 * 60_000;
export const SAFE_FLIP_HOLD_POLL_MS = 4_000;

export type SafeFlipVerdict = "held" | "reorged" | "unconfirmed";

/** What the wait reads: the account's ring and owners at a head and that head's block, and a stored ring's record. */
export interface SafeFlipHoldIo {
  /** `floor` as the env's: an RPC whose head is below it is passed over for the next. */
  read(tag: SafeBlockTag, floor: number): Promise<{ ring: string | null; block: number }>;
  /**
   * "held" at the safe read of `block`: every later read of the account on this device is then at or above it (the
   * device floor), so a lagging RPC cannot show the removed passkeys still on (Fable 5b4b-2 sign-off R1). Never throws.
   */
  heldAt?(block: number): Promise<void> | void;
  /** A stored ring's generation and the ring it replaced (null: none before it). */
  ring(ref: string): Promise<{ gen: number; prev: string | null }>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const sameRing = (a: string | null, b: string | null) => (a?.toLowerCase() ?? null) === (b?.toLowerCase() ?? null);

/** {@link sharedBuiltOnFlip} over the hold's own ring reads. */
function builtOnFlip(io: SafeFlipHoldIo, ring: string | null, flip: { prev: string | null; next: string; gen: number }): Promise<boolean> {
  return sharedBuiltOnFlip((r) => io.ring(r), ring, flip);
}

/**
 * Does Base's `safe` head hold the removal's flip (audit 1290 I-7; Fable 5b4b-1 sign-off Q7)? A block above it can
 * still be reorged away, and this device cannot step back a generation once it adopts the new keys - so the flip
 * counts only from here. The RING alone decides (an honest client moves it only in that op; the account key is the
 * unlock check's):
 * - "held": the new ring at the safe head - or, past the flip's block, a ring built on it (another passkey moved on
 *   from ours; this device only ever goes forward from there). Whether a going passkey is on the account again is
 *   not this question (Fable 5b4b-2 consult Q4): added back after the flip, or an owner still that anchored our
 *   ring, the answer is the same - the removal finishes for the passkeys that are off, and each later step that
 *   names passkeys reads the list itself (a re-add can land after this verdict).
 * - "reorged": past the flip's block with a ring not built on ours, and the head has no ring built on ours either.
 *   A head that has one means the op went into a later block: that block is waited for instead. A head read below
 *   the block (every RPC behind: the env gives its best) is no answer.
 * - "unconfirmed": no answer either way within {@link SAFE_FLIP_HOLD_WAIT_MS}.
 * `block`: where the flip landed; null or 0 (a resume that lost it) = the first head read that shows a ring built on
 * the flip, and until one does, never "reorged". A failed read (a stored ring too) is tried again, never an answer.
 */
export async function safeFlipHeld(
  io: SafeFlipHoldIo,
  flip: { prev: string | null; next: string; gen: number; block: number | null },
): Promise<SafeFlipVerdict> {
  const end = io.now() + SAFE_FLIP_HOLD_WAIT_MS;
  const held = async (block: number): Promise<"held"> => {
    try {
      await io.heldAt?.(block);
    } catch {
      /* the floor is a guard for the reads after: never the verdict */
    }
    return "held";
  };
  let target = flip.block && flip.block > 0 ? flip.block : null;
  let warned = false;
  for (let first = true; ; first = false) {
    if (!first) {
      if (io.now() >= end) return "unconfirmed";
      await io.sleep(SAFE_FLIP_HOLD_POLL_MS);
    }
    try {
      if (target === null) {
        const head = await io.read("latest", 0);
        if (await builtOnFlip(io, head.ring, flip)) target = head.block;
      }
      const safe = await io.read("safe", target ?? 0);
      if (sameRing(safe.ring, flip.next)) return held(safe.block);
      if (target === null || safe.block < target) continue;
      if (await builtOnFlip(io, safe.ring, flip)) return held(safe.block);
      const head = await io.read("latest", target);
      if (head.block < target) continue;
      if (!(await builtOnFlip(io, head.ring, flip))) return "reorged";
      target = Math.max(target, head.block);
    } catch (e) {
      if (!warned) console.warn("[keyring] the removal's safe-head read failed (tried again until the wait ends):", e);
      warned = true;
    }
  }
}

/**
 * The live reads for {@link safeFlipHeld}: straight to the env with the tag - not through `readAccount`, whose device
 * floor (the flip's own block) would refuse every safe head below it. Reads only: no signer needed. `fetchRing`: a
 * stored ring by reference, whose `prev` is the anchor value it replaced.
 */
export function safeFlipHoldIo(
  h: SafeCoOwnerHost,
  fetchRing: (ref: string) => Promise<{ gen: number; prev: string }>,
  clock: Pick<SafeFlipHoldIo, "now" | "sleep"> = { now: () => Date.now(), sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)) },
): SafeFlipHoldIo {
  return {
    read: async (tag, floor) => {
      const account = h.account();
      if (!account) throw new Error(h.lockedMessage());
      const s = await (await h.env()).readState(account.toLowerCase(), floor, tag);
      return { ring: s.ring, block: s.block };
    },
    heldAt: async (block) => {
      try {
        const account = h.account();
        if (account) (await h.env()).marks.raiseFloor(account.toLowerCase(), block);
      } catch (e) {
        console.warn("[keyring] the removal's confirmed block could not be kept as this device's floor:", e);
      }
    },
    ring: async (ref) => {
      const r = await fetchRing(ref);
      return { gen: r.gen, prev: anchorToRingRef(r.prev) };
    },
    ...clock,
  };
}

/**
 * At unlock: the ledger's account key against this device's current organiser key. Zero (never set) or this
 * device's: quiet. Anything else: attention - shown, never moved (the repair is a deliberate rotation). "none": no
 * ledger pinned; "unknown": not read, or the read's ring is not `heldRing` (checked again at the next unlock). Sends
 * nothing. The ring comes from the same read as the key: another passkey's rotation landing after this device's
 * confirm moves both, and is not a foreign key (Fable 5b4b-1 sign-off, change 2).
 */
export async function safeAccountKeyAtUnlock(
  h: SafeCoOwnerHost,
  current: string,
  heldRing: string | null,
): Promise<"none" | "quiet" | "attention" | "unknown"> {
  try {
    const { env, account } = await opened(h);
    if (!env.pins.ledger2) return "none";
    const s = await readAccount(env, account);
    // No ring on either side (one passkey) agrees too: a foreign key there is still said (Fable delta check).
    if ((s.ring?.toLowerCase() ?? null) !== (heldRing?.toLowerCase() ?? null)) return "unknown";
    const key = s.accountKey?.key;
    if (!key) return "unknown";
    return key === ZERO_ADDRESS || key === current.toLowerCase() ? "quiet" : "attention";
  } catch (e) {
    console.warn("[auth] the account's organiser key was not checked (again at the next unlock):", e);
    return "unknown";
  }
}
