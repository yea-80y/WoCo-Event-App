/**
 * Passkeys on and off a Safe account, and the email-to-passkey upgrade (Base + Safe move,
 * Phase 3). The Safe twin of `co-owner-flows.ts`: same names, so the reset swaps an import at
 * each call site (`_addCoOwnerWithRecord`, `_removePasskeyConfirmed`, the rotation, the upgrade).
 *
 * WHY NOT THE KERNEL'S `CoOwnerChain`. That interface writes a WHOLE new list. Safe changes one
 * key at a time, so a whole-list write would have to be diffed against a second read, and a key
 * another device removed in between would be added back (the MUST-1 failure). These flows say
 * what they mean - add k, remove ks - and the op is planned against the one read it is signed on
 * (Fable rule 3), so a stale list reverts (GS205) instead of undoing anyone's change.
 *
 * DARK until the reset. Every flow takes its env from the host, loaded on the tap.
 */

import {
  addRecordCanGo,
  OP_DEAD_MESSAGE,
  prepareSafeOp,
  readAccount,
  SafeAccountChangedError,
  SafeOpRefusedError,
  SafeOpUnknownError,
  type SafeAccountEnv,
  type SafeAccountKeyMove,
  type PreparedSafeOp,
  type SafeOpResult,
  type SafeOwnerSigner,
} from "./safe-account.js";
import { safeAccountShapeIssues } from "@woco/shared/safe/account-state";
import type { SafeRingMove } from "@woco/shared/safe/calls";

export interface SafeCoOwnerHost {
  /** The account (the bound parent). */
  account(): string | null;
  /** This device's owner key. */
  signer(): SafeOwnerSigner | null;
  lockedMessage(): string;
  env(): Promise<SafeAccountEnv>;
}

/**
 * The longest an add's record step may take before its op is still sent (Fable 3b consult Q1 rule 4). The server
 * hands out a sponsorship only with a minute left (`PAYMASTER_MIN_LIFE_SECS`); an op sent past it is refused "stale",
 * which `settle` passes over, and the person would watch a spinner until the op's own expiry, minutes later.
 */
export const RECORD_STEP_LIMIT_SECS = 45;

async function open(h: SafeCoOwnerHost): Promise<{ env: SafeAccountEnv; account: string; signer: SafeOwnerSigner }> {
  const account = h.account();
  const signer = h.signer();
  if (!account || !signer) throw new Error(h.lockedMessage());
  return { env: await h.env(), account: account.toLowerCase(), signer };
}

/**
 * A new passkey: its device record FIRST, then the op that makes it an owner (rule 13). No undo
 * op: a Safe account is admitted by its owner list alone, never by a record (a Phase 5 gate: the
 * server's grant path for Kernel accounts does admit by record), so a record whose key never
 * landed is only clutter - taken back best-effort (`revoke`) only
 * when the op is final AND a read after it shows the key off the list, kept otherwise (UNKNOWN
 * may still land; a key that landed while the ring moved is a live owner, whose record must
 * stay). A key already on the list gets its record and no op (or only the ring's). The op is
 * signed before the record is written and sent after, inside its few minutes.
 *
 * The record is written on EVERY call, the listed-already one too, and always before an op goes: a removal's revoke
 * is bound to the record it planned against (`grantNonce`, 5b4b-2 2b), so a passkey added back must hold a newer one.
 * `record` is given the block the op was planned on: the server reads the account at or above it before it keeps the
 * record, so a passkey being added back is seen OFF the account first and its old sessions stay refused (5b4b-2 3b).
 * It is also given the seconds left of {@link RECORD_STEP_LIMIT_SECS}; past the limit the op is not sent, and the record
 * taken back (`revoke`) unless the key was listed already.
 *
 * `sent`: an op went (the key, or only the ring when the key was listed) - the planned ring is the account's only
 * then. `listedAt`: the block the key is known listed at - the op's, else the plan read's (Fable 5b4b-2 Q1 rule 1).
 * `added`: this call's op put the key on the list (it was off it in the plan read) - false for a key listed already,
 * whether or not the ring moved. Only such a key is certainly one no earlier answer reached (PR 3a sign-off change 3).
 * `opts`: the intent's (see `SafeIntent`) - an ordinary add says neither.
 */
export async function addCoOwnerWithRecord<T>(
  h: SafeCoOwnerHost,
  key: string,
  record: (plannedAt: number, secsLeft: () => number) => Promise<T>,
  ring?: SafeRingMove,
  revoke?: () => Promise<void>,
  opts: { lastSlot?: true; recovery?: true } = {},
): Promise<{ value: T; sent: boolean; added: boolean; listedAt: number }> {
  const { env, account, signer } = await open(h);
  const prepared = await prepareSafeOp(env, account, signer, { kind: "addOwner", key, ring, ...opts });
  const wasListed = prepared.state.owners.some((o) => o.toLowerCase() === key.toLowerCase());
  const startedAt = env.now();
  const value = await record(prepared.state.block, () => RECORD_STEP_LIMIT_SECS - (env.now() - startedAt));
  if (prepared.kind === "noop") return { value, sent: false, added: false, listedAt: prepared.state.block };
  if (env.now() - startedAt > RECORD_STEP_LIMIT_SECS) {
    // The op's signature never left this device, so a key that was off the list is not on it through this add.
    // A key listed already (only the ring was to move) is a live owner and keeps its record, as after a dead op
    // (`addRecordCanGo`): the server signs an owner with a revoked record out (DEVICE_REMOVED).
    if (revoke && !wasListed) await revoke().catch((undo) => console.warn("[safe] a record for a passkey never sent stays:", undo));
    throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "the record step outlived the sponsorship");
  }
  let done: SafeOpResult;
  try {
    done = await prepared.send();
  } catch (e) {
    if (revoke && addRecordCanGo(e, key)) {
      await revoke().catch((undo) => console.warn("[safe] a record for a passkey that never landed stays:", undo));
    }
    throw e;
  }
  void import("./new-passkey-alert.js").then((m) => m.rememberOwnPasskey(account, key)).catch(() => {});
  return { value, sent: true, added: !wasListed, listedAt: done.block };
}

/**
 * A removal's FLIP (#186): the keys off and the key ring onto `ring` in ONE op, the events'
 * organiser key moving in it when given. Keys another device already took off are dropped; with
 * none left the ring (and move) still go. No retry (rule 11): a changed account throws
 * {@link SafeAccountChangedError} and the rotation re-plans, since the ring must be rebuilt.
 */
export async function removeCoOwnersWithRing(
  h: SafeCoOwnerHost,
  keys: readonly string[],
  ring: SafeRingMove,
  move?: SafeAccountKeyMove,
): Promise<SafeOpResult> {
  return (await prepareRemoveCoOwnersWithRing(h, keys, ring, move)).send();
}

/** As {@link removeCoOwnersWithRing}, signed but not sent: whatever this throws, nothing was sent. */
export async function prepareRemoveCoOwnersWithRing(
  h: SafeCoOwnerHost,
  keys: readonly string[],
  ring: SafeRingMove,
  move?: SafeAccountKeyMove,
): Promise<PreparedSafeOp> {
  const { env, account, signer } = await open(h);
  const prepared = await prepareSafeOp(env, account, signer, { kind: "removeOwners", keys, ring, move });
  if (prepared.kind === "noop") throw new Error("safe flows: a removal with a ring always moves the ring");
  return prepared;
}

/** Keys off without a ring move. Keys not listed are ignored; never the last passkey. Null = nothing to do. */
export async function removeCoOwners(h: SafeCoOwnerHost, keys: readonly string[]): Promise<SafeOpResult | null> {
  const { env, account, signer } = await open(h);
  const prepared = await prepareSafeOp(env, account, signer, { kind: "removeOwners", keys });
  return prepared.kind === "noop" ? null : prepared.send();
}

// Never "can no longer sign in" (Fable 5b4b-1 sign-off): a first passkey has no record to revoke, and a revoke may
// never have arrived - while the account lists the key, it still opens the account.
export const OWN_REMOVAL_UNFINISHED_MESSAGE =
  "You're signed out on this device, but your account still lists this passkey - it may still open your account. Remove it from another passkey.";

/** An own removal past its record whose op may still land (no answer yet): signed out here, and what to check. */
export const OWN_REMOVAL_UNKNOWN_MESSAGE =
  "You're signed out on this device. If your account still lists this passkey in a few minutes, remove it from another passkey - until then it may still open your account.";

/** What the person is told when their own removal stopped after its record went (the device signs out either way). */
export function ownRemovalStoppedMessage(e: unknown): string {
  return e instanceof SafeOwnRemovalUnfinishedError ? OWN_REMOVAL_UNFINISHED_MESSAGE : OWN_REMOVAL_UNKNOWN_MESSAGE;
}

/**
 * Own-passkey removal stopped after the record was revoked (owner 12-04). This device cannot try
 * again: its session went with the record, and a sponsorship needs one. `reason` is what stopped it
 * (a changed account, a dead op, the person declining to pay, a read that failed, ...); every one of
 * those otherwise says "nothing was changed - try again", which is untrue here (Fable 12-05).
 */
export class SafeOwnRemovalUnfinishedError extends Error {
  constructor(readonly reason: unknown) {
    super(OWN_REMOVAL_UNFINISHED_MESSAGE);
    this.name = "SafeOwnRemovalUnfinishedError";
  }
}

/**
 * What the revoke of this passkey's own device record answered, as {@link removeOwnPasskey}'s caller acts on it (5b2
 * carried, Fable): STOP ("nothing was changed - try again") only when the record certainly still stands - a refusal
 * the server gave. An answer that never came back (the network, a proxy's page, a timeout) may have revoked the record
 * and this session with it: stopping then offers a "try again" that cannot work, so it goes on to send. "gone": done,
 * or nothing to revoke (the first passkey has no record), or this very statement already taken, or already removed.
 */
export function ownRecordRevokeVerdict(answer: { ok: boolean; code?: string; status?: number } | null): "gone" | "stands" | "unknown" {
  if (!answer) return "unknown";
  if (answer.ok || answer.code === "not-found" || answer.code === "nonce-used" || answer.code === "DEVICE_REMOVED") return "gone";
  if (answer.status === undefined) return "unknown";
  if (answer.code === "store-unavailable") return "stands";
  return answer.status >= 500 ? "unknown" : "stands";
}

/**
 * This device's OWN passkey off (rule 15): under a session-gated sponsor the sponsorship and
 * the signature come FIRST, then the device record goes (while the session still works), then
 * the op is sent. The one flow that may re-read and try once more (rule 11): it carries no ring.
 * Run again after it landed (a tab that closed), it finds the key gone: null, nothing sent.
 *
 * After the revoke (owner 12-04) nothing may need a session: a changed account the account paid for is
 * planned once more on the same env (self-paid, no sponsor); every other stop, either payer, is a
 * {@link SafeOwnRemovalUnfinishedError}. An UNKNOWN outcome is passed on as it is: it may still land,
 * and a later run that finds the key gone needs no session.
 */
export async function removeOwnPasskey(h: SafeCoOwnerHost, revokeRecord: () => Promise<void>): Promise<SafeOpResult | null> {
  const { env, account, signer } = await open(h);
  const intent = { kind: "removeOwners", keys: [signer.address.toLowerCase()] } as const;
  // No re-plan here: with no ring, planning reports a changed account only once the sponsor's
  // "stale" has been tried SAFE_SPONSOR_ATTEMPTS times, and the server signs one op no more often.
  const prepared = await prepareSafeOp(env, account, signer, intent);
  if (prepared.kind === "noop") return null;
  await revokeRecord();
  try {
    return await prepared.send();
  } catch (e) {
    if (e instanceof SafeOpUnknownError) throw e;
    // Rule 11 retries a changed account only, and only where no session is needed.
    if (prepared.payer !== "account" || !(e instanceof SafeAccountChangedError)) throw new SafeOwnRemovalUnfinishedError(e);
  }
  try {
    const again = await prepareSafeOp(prepared.env, account, signer, intent);
    return again.kind === "noop" ? null : await again.send();
  } catch (e) {
    if (e instanceof SafeOpUnknownError) throw e;
    throw new SafeOwnRemovalUnfinishedError(e);
  }
}

// ── After a change: the server must see it (rule 14) ────────────────────────

/**
 * What the refresh route answers: the read it made, "behind" (below `minBlock`), "error" (worth
 * asking again: the network, a limit, the chain) or "refused" (asking again cannot change it).
 */
export type SafeRefreshAnswer = { block: number; owners: readonly string[] } | "behind" | "error" | "refused";

/**
 * Ask the server to read the account at or above `minBlock` until it reports a read there
 * without any of `gone` (rule 14, `refreshSafeAccount`'s `minBlock`). Only then may the caller
 * remove device records and say "done". A throw from `refresh` (a 401 between sponsorship and
 * landing, the network) is retried, never a sign-out. "refused" ends it at once. False when it
 * never caught up.
 */
export async function refreshUntilSeen(
  refresh: (minBlock: number) => Promise<SafeRefreshAnswer>,
  minBlock: number,
  gone: readonly string[],
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const out = gone.map((k) => k.toLowerCase());
  for (let i = 0; i < (opts.attempts ?? 8); i++) {
    const answer = await refresh(minBlock).catch((e) => {
      console.warn("[safe] refresh failed, retrying:", e);
      return "error" as const;
    });
    if (typeof answer === "object" && answer.block >= minBlock && !answer.owners.some((o) => out.includes(o.toLowerCase()))) return true;
    if (answer === "refused") return false;
    await sleep((opts.delayMs ?? 2_000) * Math.min(2 ** i, 8));
  }
  return false;
}

// ── The email-to-passkey upgrade (rule 12) ──────────────────────────────────

/**
 * Landed = the passkey is the ONLY owner at threshold 1. Exact: a third owner is not landed,
 * whatever else is true. "unknown" when the chain did not answer - never "not landed", since
 * Undo after a landed swap would strand the account.
 */
export async function safeUpgradeLanded(env: SafeAccountEnv, account: string, passkey: string): Promise<boolean | "unknown"> {
  try {
    const s = await readAccount(env, account);
    return s.deployed && s.threshold === 1 && s.owners.length === 1 && s.owners[0] === passkey.toLowerCase();
  } catch {
    return "unknown";
  }
}

/**
 * The upgrade's one op, signed by the EMAIL key: `swapOwner(sentinel, emailKey, passkey)`, from
 * exactly [emailKey] at threshold 1 on an account of WoCo's shape (refused otherwise). A
 * counterfactual account deploys in it, so the address stays the email key's. Already [passkey]
 * (a tab closed on a landed swap) = done, no op. Then the server is refreshed FIRST under the
 * PASSKEY's session (`refreshAsPasskey`): the email session is expected to be refused from here.
 * `shapeIssues` (Phase 3 delta): how the account differs from WoCo's shape, from the read-back or,
 * for a resumed swap, the read that found it done - empty is the only clean upgrade.
 */
export async function swapToPasskey(
  env: SafeAccountEnv,
  marker: { parent: string; emailKey: string; passkey: string },
  emailSigner: SafeOwnerSigner,
  refreshAsPasskey: (minBlock: number) => Promise<SafeRefreshAnswer>,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ block: number; refreshed: boolean; shapeIssues: string[] }> {
  const prepared = await prepareSafeOp(env, marker.parent, emailSigner, { kind: "swapOwner", oldKey: marker.emailKey, newKey: marker.passkey });
  const done = prepared.kind === "noop" ? { block: prepared.state.block, shapeIssues: safeAccountShapeIssues(prepared.state) } : await prepared.send();
  const refreshed = await refreshUntilSeen(refreshAsPasskey, done.block, [marker.emailKey], opts);
  return { block: done.block, refreshed, shapeIssues: [...done.shapeIssues] };
}
