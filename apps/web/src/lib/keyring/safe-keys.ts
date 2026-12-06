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
import { prepareSafeOp, readAccount, safeRingMembers, type SafeAccountKeyMove } from "../auth/safe-account.js";
import { removeCoOwnersWithRing, type SafeCoOwnerHost } from "../auth/safe-co-owner-flows.js";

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
  const r = await removeCoOwnersWithRing(h, going, ring, move);
  return { confirmed: true, block: r.block, ...(r.accountKeyIssue ? { accountKeyIssue: r.accountKeyIssue } : {}) };
}

/** How long a removal waits for Base's `safe` head to hold its flip, and how often it looks (5b4b-1b). */
export const SAFE_FLIP_HOLD_WAIT_MS = 5 * 60_000;
export const SAFE_FLIP_HOLD_POLL_MS = 4_000;

export type SafeFlipVerdict = "held" | "reorged" | "unconfirmed" | "still-listed";

/** What the wait reads: the account's ring and owners at a head and that head's block, and a stored ring's record. */
export interface SafeFlipHoldIo {
  /** `floor` as the env's: an RPC whose head is below it is passed over for the next. */
  read(tag: SafeBlockTag, floor: number): Promise<{ ring: string | null; block: number; owners: readonly string[] }>;
  /** A stored ring's generation and the ring it replaced (null: none before it). */
  ring(ref: string): Promise<{ gen: number; prev: string | null }>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const sameRing = (a: string | null, b: string | null) => (a?.toLowerCase() ?? null) === (b?.toLowerCase() ?? null);
const noneListed = (owners: readonly string[], going: readonly string[]) =>
  !going.some((g) => owners.some((o) => o.toLowerCase() === g.toLowerCase()));

/** Rings followed back from a head before the history counts as unread (a loop, or far more than minutes make). */
const SAFE_FLIP_HOLD_MAX_LINKS = 16;

/**
 * Is `ring` the flip's new ring, or built on it? Each stored ring names the ring it replaced: a passkey given keys
 * (same generation) or another removal (the next) after ours leads back to ours. Stops at the old ring and below our
 * generation: another flip from the same old ring - only one of the two can land - or a later ring on that one never
 * holds ours, whatever its generation, as the passkey may still be on the account.
 */
async function builtOnFlip(io: SafeFlipHoldIo, ring: string | null, flip: { prev: string | null; next: string; gen: number }): Promise<boolean> {
  let r = ring;
  for (let links = 0; links < SAFE_FLIP_HOLD_MAX_LINKS; links++) {
    if (r === null || sameRing(r, flip.prev)) return false;
    if (sameRing(r, flip.next)) return true;
    const stored = await io.ring(r);
    if (stored.gen < flip.gen) return false;
    r = stored.prev;
  }
  throw new Error("the account's key ring history is longer than the removal's wait can follow");
}

/**
 * Does Base's `safe` head hold the removal's flip (audit 1290 I-7; Fable 5b4b-1 sign-off Q7)? A block above it can
 * still be reorged away, and this device cannot step back a generation once it adopts the new keys - so the flip
 * counts only from here. The RING decides (it moves only in that op; the account key is the unlock check's), with
 * the owner list from the same read:
 * - "held": the new ring at the safe head - or, past the flip's block, a ring built on it (another passkey moved on
 *   from ours; this device only ever goes forward from there) - AND no going passkey on the account there. The flip
 *   takes both at once, so the list never changes an honest verdict; but a dropped flip makes the passkey an owner
 *   again, and an owner can anchor any ring - ours, or one whose stored record names ours as its prev.
 * - "still-listed": that ring with a going passkey still on the list. Said at once: waiting cannot change it, only
 *   another removal can (Fable 5b4b-1b sign-off Q3).
 * - "reorged": past the flip's block with a ring not built on ours, and the head has no ring built on ours either.
 *   A head that has one means the op went into a later block: that block is waited for instead. A head read below
 *   the block (every RPC behind: the env gives its best) is no answer.
 * - "unconfirmed": no answer either way within {@link SAFE_FLIP_HOLD_WAIT_MS}.
 * `block`: where the flip landed; null or 0 (a resume that lost it) = the first head read that shows a ring built on
 * the flip, and until one does, never "reorged". A failed read (a stored ring too) is tried again, never an answer.
 */
export async function safeFlipHeld(
  io: SafeFlipHoldIo,
  flip: { prev: string | null; next: string; gen: number; block: number | null; going: readonly string[] },
): Promise<SafeFlipVerdict> {
  const end = io.now() + SAFE_FLIP_HOLD_WAIT_MS;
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
      const held = () => (noneListed(safe.owners, flip.going) ? "held" : "still-listed");
      if (sameRing(safe.ring, flip.next)) return held();
      if (target === null || safe.block < target) continue;
      if (await builtOnFlip(io, safe.ring, flip)) return held();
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
      return { ring: s.ring, block: s.block, owners: s.owners.map((o) => o.toLowerCase()) };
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
