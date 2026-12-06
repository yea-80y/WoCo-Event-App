/**
 * The key-ring flows' Safe side (5b4b): the ring's members from the account's own owner list on Base, the ring
 * named alone (enrolment, giving keys), the removal's flip with ledger v3's account key, and the check at unlock
 * that replaces the v2 catch-up (Fable 5b4 consult Q3 c: "a read at unlock ... never an automatic move").
 *
 * Lazy, with `account-keys.ts`; the store lends its Safe account through a `SafeCoOwnerHost`.
 */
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
