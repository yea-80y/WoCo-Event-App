/**
 * A WoCo account on Safe, from the device: the one read, the op pipeline, who controls the
 * account, and name signatures (Base + Safe move, Phase 3; design = woco-ops Phase 3 consult).
 *
 * DARK: nothing in the app imports this until the Phase 5 reset, which builds the env below and
 * points the co-owner, upgrade and holder call sites at it. Loaded on the tap, like the Kernel
 * module it replaces, so none of it is in a page load.
 *
 * THE PIPELINE (rules 3-11, 18). Every op is planned and signed against ONE read of the account
 * (`@woco/shared/safe/account-state`), never against an earlier read a flow made:
 *   read (floored, #510) -> plan the calls from the intent -> refuse what the client never signs
 *   (threshold != 1, a shape WoCo did not make for an add or an upgrade, an unpinned paymaster,
 *   an over-cap cost, a clock far behind the chain) -> estimate -> sponsor -> sign -> send ->
 *   outcome -> read-back at or above the landing block.
 * A transport only ever returns gas numbers and `paymasterAndData`: sender, nonce, initCode and
 * callData are built here, and the digest is always computed here.
 *
 * WHO PAYS (Phase 4c) is the transport's `payer`: "sponsor" (WoCo's server, a pinned paymaster) or
 * "account" (its own ETH on Base through a public bundler, no WoCo server). A self-paid op skips
 * the sponsor, is bounded by `@woco/shared/safe/selfpay`, and is signed only after the account's
 * funds cover it and the person said yes to "costs up to X ETH".
 *
 * OUTCOME (rule 8). An op is DEAD only on proof: a block past its `validUntil` with the nonce
 * unchanged, or an initCode op against an account someone else deployed. A moved nonce means
 * the op is final either way (nonce key 0 is used once), and the read-back decides whether it
 * applied. Anything short of that is UNKNOWN: never report failure, never start another change.
 *
 * NO RETRIES HERE (rule 11): a change in the account throws {@link SafeAccountChangedError} and
 * the caller decides (a removal re-plans its key ring; only the ring-less own-passkey removal
 * re-reads and tries once more). The one exception is the SPONSOR's refusal before anything is
 * signed (5b2): "stale", "in_flight" and "busy" read the account again and plan the same intent
 * again - `plan` itself refuses an intent that no longer fits (a ring that moved) - a few times;
 * "locked" and "not_payable"/"unavailable" go to the env's hooks (the unlock sheet, the offer to
 * pay from the account's own ETH). See {@link SPONSOR_REFUSAL_ACTION}.
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { safeAccountAddress, safeInitCode } from "@woco/shared/safe/account";
import { safeAccountShapeIssues, type SafeAccountState, type SafeBlockTag } from "@woco/shared/safe/account-state";
import {
  decodeSafeAccountCall,
  encodeSafeAccountCall,
  planAddOwner,
  planRemoveOwners,
  planRing,
  planSwapOwner,
  SafeCallRefused,
  TOO_MANY_OWNERS_MESSAGE,
  type SafeAccountCall,
  type SafeCallPins,
  type SafeOrganiserKeyMove,
  type SafeRingMove,
} from "@woco/shared/safe/calls";
import { MAX_CO_OWNERS, MAX_ORDINARY_OWNERS, MAX_RECOVERY_OWNERS } from "@woco/shared/safe/stack";
import { holderTypedDataDigest, signHolderStatement, type HolderPins, type HolderTypedData } from "@woco/shared/safe/message";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import {
  encodeSafeOpSignature,
  entryPointUserOpHash,
  recoverSafeOpSigner,
  safeOpDigest,
  signSafeOp,
  type SafeOperation,
} from "@woco/shared/safe/safe-op";
import {
  parseSponsoredPaymasterAndData,
  SAFE_MAX_OP_COST_WEI,
  SAFE_PAYMASTER_ADDRESS,
  safeOpMaxCost,
  SafeSponsorshipRefused,
} from "@woco/shared/safe/sponsorship";
import { accountPays, checkSelfPaidOp, selfPayFromBalance, SelfPayRefused } from "@woco/shared/safe/selfpay";
import type { SafeSponsorRefusal } from "@woco/shared/safe/op-codes";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { AuthErrorCode } from "@woco/shared/types";
import { UNLOCK_RULE } from "../attendee/gate/unlock-copy.js";
import { SELF_PAY_CANCELLED, SELF_PAY_FEES_HIGH, SELF_PAY_SLOW, selfPayShortMessage, type SelfPayAsk } from "./safe-selfpay-copy.js";

// ── Rules as numbers ────────────────────────────────────────────────────────

/** An op is valid for this long after the block it was read at (rule 7). */
export const SAFE_OP_WINDOW_SECS = 180;
/** How far the chain's clock may run ahead of the device's before the client refuses (rule 7). */
export const SAFE_CLOCK_SLACK_SECS = 600;
/** An op is DEAD only once a block this far past `validUntil` shows its nonce unspent (Base's unsafe head can reorg). */
export const SAFE_EXPIRY_MARGIN_SECS = 10;
/** A self-paid op is not signed when the person's answer leaves less than this of its life (Phase 4c rule 9). */
export const SELF_PAY_ASK_MARGIN_SECS = 60;
/** The most an op may cost at its own gas limits and fee (rule 10): one constant with the server's cap. */
export { SAFE_MAX_OP_COST_WEI };
/** Marker for "deployed, and this key is not an owner" - never an address (as the Kernel's). */
export const NOT_ON_LIST = "not-on-list" as const;
/**
 * Sponsor calls for one change when the sponsor says read again or wait ("stale", "in_flight", "busy"):
 * the server signs one op at most three times (`sponsorCallsPerOp`), so a fourth could only be refused.
 */
export const SAFE_SPONSOR_ATTEMPTS = 3;
/** The wait before the next try, times the try's number: a pending op of our own lands in a block or two. */
export const SAFE_SPONSOR_RETRY_MS = 2_000;

// ── Words the person sees (spaced " - ", never an em dash) ──────────────────

export const READ_FAILED_MESSAGE = "Couldn't reach the network - nothing was changed. Try again.";
export const ACCOUNT_CHANGED_MESSAGE = "Your account changed on another device - nothing was changed here. Try again.";
export const OP_DEAD_MESSAGE = "That change didn't go through - nothing was changed. Try again.";
export const OP_UNKNOWN_MESSAGE = "We couldn't confirm that change yet. Check again in a few minutes before trying anything else.";
export const CLOCK_MESSAGE = "Your device's clock looks wrong - check it, then try again. Nothing was changed.";
export const NETWORK_BEHIND_MESSAGE = "The network is running behind, or this device's clock is ahead - nothing was changed. Try again in a few minutes.";
const THRESHOLD_MESSAGE = "This account needs more than one passkey to approve a change, which WoCo can't do. Nothing was changed.";
const SHAPE_MESSAGE = "This account has settings WoCo didn't make, so WoCo won't change who controls it. Nothing was changed.";
const NOT_OURS_MESSAGE = "This isn't an account WoCo can change. Nothing was changed.";
const REFUSED_MESSAGE = "WoCo can't make that change. Nothing was changed.";
export const SPONSOR_LOCKED_MESSAGE = `WoCo pays for changes to your account ${UNLOCK_RULE}. Nothing was changed.`;
export const SPONSOR_NOT_PAYABLE_MESSAGE = "WoCo can't pay for this change. Nothing was changed.";
export const SPONSOR_UNAVAILABLE_MESSAGE = "WoCo can't pay for this change right now - nothing was changed. Try again later.";
export const SPONSOR_IN_FLIGHT_MESSAGE = "Another change to your account is still being prepared - wait a moment, then try again. Nothing was changed.";
export const SPONSOR_BUSY_MESSAGE = "WoCo is busy right now - try again in a minute. Nothing was changed.";
export const SPONSOR_RATE_LIMITED_MESSAGE = "Too many changes in a short time - wait a few minutes, then try again. Nothing was changed.";
export const SPONSOR_REFUSED_MESSAGE = "WoCo couldn't prepare this change - nothing was changed. Try again.";

/** A call the shared builders refuse, as the one error type the pipeline throws for "never signed". */
function refusedCall(e: unknown): never {
  if (e instanceof SafeCallRefused) throw new SafeOpRefusedError(e.message.startsWith("safe call:") ? REFUSED_MESSAGE : e.message, e.message);
  throw e;
}
const NOT_OWNER_MESSAGE = "This passkey is no longer on the account. Nothing was changed.";

/**
 * The account is not as this device read it (another device, an earlier tab): re-read and decide
 * again. `state`: the read that showed it, when the op is final. `feeWei`: what the op paid, when it
 * landed and its receipt said (a self-paid op that reverted still paid its fee).
 */
export class SafeAccountChangedError extends Error {
  constructor(
    message: string = ACCOUNT_CHANGED_MESSAGE,
    readonly detail?: string,
    readonly state?: SafeAccountState,
    readonly feeWei?: bigint,
  ) {
    super(message);
    this.name = "SafeAccountChangedError";
  }
}
/** The op can never land: nothing was changed by it. `state`: the read past its expiry. */
export class SafeOpDeadError extends Error {
  constructor(readonly detail: string, readonly state?: SafeAccountState) {
    super(OP_DEAD_MESSAGE);
    this.name = "SafeOpDeadError";
  }
}
/** Not known yet whether the op landed. Never a failure: the caller must not start another change. */
export class SafeOpUnknownError extends Error {
  constructor(readonly detail: string) {
    super(OP_UNKNOWN_MESSAGE);
    this.name = "SafeOpUnknownError";
  }
}
/** Something this client never signs. */
export class SafeOpRefusedError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = "SafeOpRefusedError";
  }
}
/** A self-paid op the account's ETH on Base cannot cover: nothing was signed. `shortWei` is what to send. */
export class SafeOpShortOfFundsError extends SafeOpRefusedError {
  constructor(
    readonly shortWei: bigint,
    readonly fromBalanceWei: bigint,
    readonly balanceWei: bigint,
  ) {
    super(selfPayShortMessage(shortWei), `needs ${fromBalanceWei} wei from a balance of ${balanceWei}`);
    this.name = "SafeOpShortOfFundsError";
  }
}
/** The person said no to paying: nothing was signed. Not a failure to show as one. */
export class SafeOpCancelledError extends SafeOpRefusedError {
  constructor() {
    super(SELF_PAY_CANCELLED, "declined");
    this.name = "SafeOpCancelledError";
  }
}
/** The read failed or came from a replica behind what this device has seen. */
export class SafeReadError extends Error {
  constructor(readonly detail: string) {
    super(READ_FAILED_MESSAGE);
    this.name = "SafeReadError";
  }
}

/**
 * The server would not prepare, relay or look up the op. `code` is the server's (`SafeSponsorRefusal`,
 * or an auth code), or the client's own ("bad_answer", "hash_mismatch", "refused"). Thrown by a
 * sponsored transport; `prepareSafeOp` maps it before it reaches a flow.
 */
export class SafeSponsorRefusedError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "SafeSponsorRefusedError";
  }
}
/** "locked": WoCo pays once the account is unlocked, and the unlock sheet did not unlock it. Nothing was signed. */
export class SafeOpLockedError extends SafeOpRefusedError {
  constructor() {
    super(SPONSOR_LOCKED_MESSAGE, "locked");
    this.name = "SafeOpLockedError";
  }
}
/** WoCo would not pay ("not_payable") or could not ("unavailable"), and nobody chose to pay instead. Nothing was signed. */
export class SafeSponsorUnavailableError extends SafeOpRefusedError {
  constructor(readonly why: SelfPayOfferReason) {
    super(why === "not_payable" ? SPONSOR_NOT_PAYABLE_MESSAGE : SPONSOR_UNAVAILABLE_MESSAGE, why);
    this.name = "SafeSponsorUnavailableError";
  }
}

/** What the person can do about a sponsor's refusal. */
export type SponsorRefusalAction = "retry" | "unlock" | "self_pay" | "wait" | "refused";
/** Why WoCo is not paying, as the offer to pay from the account's own ETH is told. */
export type SelfPayOfferReason = "not_payable" | "unavailable";

/**
 * Every code of the shared union (`@woco/shared/safe/op-codes`), so a code added there does not compile
 * here until it has an action. "retry": read again and plan again (the server's view of the account
 * is ahead of ours, or another of its sponsors is running). "unlock": the unlock sheet. "self_pay": the
 * offer to pay from the account's own ETH (the server is down or will not pay). "wait": a limit.
 */
export const SPONSOR_REFUSAL_ACTION: Readonly<Record<SafeSponsorRefusal, SponsorRefusalAction>> = Object.freeze({
  stale: "retry",
  in_flight: "retry",
  busy: "retry",
  locked: "unlock",
  not_payable: "self_pay",
  unavailable: "self_pay",
  rate_limited: "wait",
  monthly_limit: "wait",
  bad_request: "refused",
  not_your_account: "refused",
  unknown_op: "refused",
});

/** The action for any code; one outside the union (an auth code, the client's own) is "refused". */
export function sponsorRefusalAction(code: string): SponsorRefusalAction {
  return Object.prototype.hasOwnProperty.call(SPONSOR_REFUSAL_ACTION, code) ? SPONSOR_REFUSAL_ACTION[code as SafeSponsorRefusal] : "refused";
}

const AUTH_CODES: readonly string[] = Object.values(AuthErrorCode);

/**
 * Whether the device record made for adding `key` can go: the op is final AND a read after it
 * shows `key` off the list. A live owner's record never goes - the server answers an owner with
 * no active record DEVICE_REMOVED - so "landed, then the ring moved" keeps it.
 */
export function addRecordCanGo(e: unknown, key: string): boolean {
  if (!(e instanceof SafeOpDeadError || e instanceof SafeAccountChangedError) || !e.state) return false;
  return !e.state.owners.includes(key.toLowerCase());
}

// ── What the reset wires in ─────────────────────────────────────────────────

export interface SafeGas {
  verificationGasLimit: bigint;
  callGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** An op's landing as a transport read it: a hint the read-back confirms. */
export interface SafeReceipt {
  success: boolean;
  block: number;
  /** What the op paid (`UserOperationEvent.actualGasCost`), when the transport read it. */
  actualGasCost?: bigint;
}

interface SafeOpTransportBase {
  /** All five gas numbers. A sponsored transport may answer zeros and set them in `sponsor`. */
  estimate(op: SafeOperation): Promise<SafeGas>;
  /** Hand the signed op over. Resolves when accepted; a throw proves nothing either way. */
  send(op: SafeOperation, signature: string): Promise<void>;
  /**
   * The op's receipt by its EntryPoint hash, or null when none was found within `timeoutMs`.
   * `sinceBlock`: the block of the read the op was planned on. The signature did not exist then,
   * so the op lands strictly after it.
   */
  receipt(userOpHash: string, timeoutMs: number, sinceBlock: number): Promise<SafeReceipt | null>;
}

/**
 * The bundler and paymaster behind WoCo's server (Phase 4). Returns numbers and paymaster bytes
 * only; whatever else it returns is never read. The fork harness implements it with handleOps.
 */
export interface SponsoredSafeOpTransport extends SafeOpTransportBase {
  readonly payer: "sponsor";
  sponsor(op: SafeOperation): Promise<{ paymasterAndData: string; gas?: Partial<SafeGas> }>;
}

/**
 * The account pays in its own ETH (Phase 4c): no paymaster, so nothing is asked of a sponsor and
 * `paymasterAndData` is the literal "0x". Who pays rides with the transport, never an env switch,
 * so a sponsored transport answering "0x" is refused and this one can never name a paymaster.
 */
export interface SelfPaySafeOpTransport extends SafeOpTransportBase {
  readonly payer: "account";
}

export type SafeOpTransport = SponsoredSafeOpTransport | SelfPaySafeOpTransport;

/** What a self-paid op is paid from, read in one call at or above the plan read's block. */
export interface SafeSelfPayFunds {
  block: number;
  /** The Safe's own ETH. */
  balanceWei: bigint;
  /** Its EntryPoint deposit: the rest of earlier self-paid prefunds. */
  depositWei: bigint;
}

/** Required with a self-pay transport (Phase 4c rule 9). */
export interface SafeSelfPayHooks {
  readFunds(account: string): Promise<SafeSelfPayFunds>;
  /** Ask the person. Only a person's tap may resolve true. */
  confirm(ask: SelfPayAsk): Promise<boolean>;
}

/** The account's owner key, wherever it lives (the app until Phase 7, then the sign-in window). */
export interface SafeOwnerSigner {
  readonly address: string;
  signSafeOp(op: SafeOperation): Promise<string>;
}

/** Per-device memory, never a secret: sign-out keeps it (as #510's). */
export interface SafeDeviceMarks {
  /** #510: the highest block this device saw a change of this account land in. */
  floor(account: string): number | null;
  raiseFloor(account: string, block: number): void;
  /** Rule 17: this device saw the account deployed, so "no code" can only be a lagging replica. */
  seenDeployed(account: string): boolean;
  markDeployed(account: string): void;
}

/**
 * Where a sponsor's refusal goes (5b2), before anything is signed. Absent = the person is told why.
 */
export interface SafeSponsorHooks {
  /** "locked": the unlock sheet. True once the account is unlocked: the change is planned again, once. */
  unlock?(): Promise<boolean>;
  /**
   * "not_payable" / "unavailable": offer to pay from the account's own ETH. An env whose transport the
   * account pays through (the change is planned again on it, and asks what it costs), or null.
   */
  offerSelfPay?(why: SelfPayOfferReason): Promise<SafeAccountEnv | null>;
}

export interface SafeAccountEnv {
  /**
   * The one read; throws on failure ({@link SafeShapeError} for code that is not a Safe we accept).
   * `floor`: an RPC whose answer is below it is passed over for the next; with none at it, the highest.
   * `tag`: latest unless asked; `safe` only for a removal's wait (5b4b-1b), never through {@link readAccount}.
   */
  readState(account: string, floor?: number, tag?: SafeBlockTag): Promise<SafeAccountState>;
  transport: SafeOpTransport;
  pins: SafeCallPins;
  /** Paymasters a sponsored op may name. Empty = nothing is signed for sponsorship. */
  paymasters: readonly string[];
  /** The funds read and the person's yes, for a self-pay transport. Refused without them. */
  selfPay?: SafeSelfPayHooks;
  /** A sponsored transport's refusals that a person can act on. */
  sponsorHooks?: SafeSponsorHooks;
  maxOpCostWei?: bigint;
  marks: SafeDeviceMarks;
  /** Device clock, unix seconds. */
  now(): number;
  sleep(ms: number): Promise<void>;
  receiptTimeoutMs?: number;
  pollMs?: number;
  /** How long an outcome is waited for before it is UNKNOWN. Must outlast the op's window. */
  outcomeMaxWaitMs?: number;
}

// ── The read ────────────────────────────────────────────────────────────────

/**
 * The one read, refused when it comes from a replica older than a change this device saw land
 * (#510) or than `minBlock`, or shows "no code" for an account this device saw deployed (rule 17).
 */
export async function readAccount(env: SafeAccountEnv, account: string, minBlock = 0): Promise<SafeAccountState> {
  const a = account.toLowerCase();
  const floor = Math.max(env.marks.floor(a) ?? 0, minBlock);
  let s: SafeAccountState;
  try {
    s = await env.readState(a, floor);
  } catch (e) {
    if (e instanceof SafeShapeError) throw new SafeOpRefusedError(NOT_OURS_MESSAGE, e.message);
    throw new SafeReadError(String(e));
  }
  if (s.block < floor) throw new SafeReadError(`read at ${s.block} is behind ${floor}`);
  if (s.deployed) env.marks.markDeployed(a);
  else if (env.marks.seenDeployed(a)) throw new SafeReadError("no code for an account this device saw deployed");
  return s;
}

/**
 * Who controls `account` as `key`'s checks need it (rule 17): `key` when it is an owner at
 * threshold 1; {@link NOT_ON_LIST} when deployed otherwise; null when there is no code AND `key`
 * created the account (the counterfactual); "error" for anything unread or unprovable.
 */
export async function safeSignerFor(env: SafeAccountEnv, account: string, key: string): Promise<string | null | typeof NOT_ON_LIST | "error"> {
  const a = account.toLowerCase();
  const k = key.toLowerCase();
  let s: SafeAccountState;
  try {
    s = await readAccount(env, a);
  } catch {
    return "error";
  }
  if (s.deployed) return s.threshold === 1 && s.owners.includes(k) ? k : NOT_ON_LIST;
  return safeAccountAddress(k) === a ? null : "error";
}

/** The key ring's members: every owner once deployed, else the key that created the account. */
export async function safeRingMembers(env: SafeAccountEnv, account: string, self: string): Promise<string[]> {
  const s = await readAccount(env, account);
  if (s.deployed) return [...s.owners].sort();
  if (safeAccountAddress(self) !== account.toLowerCase()) throw new SafeReadError("no code, and this key did not create the account");
  return [self.toLowerCase()];
}

// ── Planning ────────────────────────────────────────────────────────────────

/**
 * The account's organiser key moving with a rotation (ledger v3, 5b4b): `key` is the new generation's, `outgoing`
 * the key this device derives from the generation being left. Whether `outgoing` is recorded first is NOT the
 * caller's: the planner decides it from the ledger's `accountKey` in the plan's own read - zero (never set) records
 * it, so it can never be set again; anything else sends `key` alone (Fable 5b4 consult Q3 b; the ledger lane: from a
 * fresh read at plan time, never cached state).
 */
export interface SafeAccountKeyMove {
  ledger: string;
  key: string;
  outgoing: string;
}

export type SafeIntent =
  /**
   * Every add stops at `MAX_ORDINARY_OWNERS`, but for two the caller names. `lastSlot`: a recovery code being replaced,
   * whose old code goes in the same press (`MAX_CO_OWNERS`). `recovery`: getting back in with a recovery code, on an
   * account that may be full already (`MAX_RECOVERY_OWNERS`, owner 12-30).
   */
  | { kind: "addOwner"; key: string; ring?: SafeRingMove; lastSlot?: true; recovery?: true }
  /**
   * Keys not on the list are dropped; with none left, the ring (and the organiser key) still go
   * when given. The key rides only with the ring: the ring's read-back is its proof of landing.
   */
  | { kind: "removeOwners"; keys: readonly string[]; ring?: SafeRingMove; move?: SafeAccountKeyMove }
  | { kind: "ring"; ring: SafeRingMove; move?: SafeAccountKeyMove }
  /** The email-to-passkey upgrade (rule 12): only from exactly [oldKey]. */
  | { kind: "swapOwner"; oldKey: string; newKey: string };

const ZERO_ADDRESS = `0x${"0".repeat(40)}`;

/**
 * The key calls a rotation's move makes, decided from `s` - the read the op is signed against: the outgoing key
 * first only when the ledger has no account key yet. A read without the ledger cannot decide: refused.
 */
function keyCalls(s: SafeAccountState, move: SafeAccountKeyMove | undefined): SafeOrganiserKeyMove | undefined {
  if (!move) return undefined;
  if (!s.accountKey) throw new SafeOpRefusedError(REFUSED_MESSAGE, "the ledger's account key was not in the read");
  const first = s.accountKey.key === ZERO_ADDRESS ? { recordFirst: move.outgoing } : {};
  return { ledger: move.ledger, key: move.key, ...first };
}

/** The calls for `intent` against `s`, or null when there is nothing to do (already so). */
function plan(s: SafeAccountState, account: string, signer: string, intent: SafeIntent, pins: SafeCallPins): SafeAccountCall[] | null {
  if (s.deployed) {
    if (s.threshold !== 1) throw new SafeOpRefusedError(THRESHOLD_MESSAGE);
    // The two flows that take their own signer off are resumed with that signer: already done
    // is "done", before the signer is asked to be an owner.
    if (intent.kind === "swapOwner" && s.owners.length === 1 && s.owners[0] === intent.newKey.toLowerCase()) return null;
    if (intent.kind === "removeOwners" && !intent.ring && !intent.move && intent.keys.every((k) => !s.owners.includes(k.toLowerCase()))) return null;
    if (!s.owners.includes(signer)) throw new SafeAccountChangedError(NOT_OWNER_MESSAGE);
  } else if (safeAccountAddress(signer) !== account) {
    // Only the key that created the account can deploy it in the op's initCode.
    throw new SafeOpRefusedError(NOT_OURS_MESSAGE, "undeployed, and this key did not create it");
  }
  const owners = s.deployed ? s.owners : [signer];
  const ring = "ring" in intent ? intent.ring : undefined;
  if (ring && (ring.prev ?? null) !== s.ring) throw new SafeAccountChangedError(ACCOUNT_CHANGED_MESSAGE, "the key ring moved");
  const shapeRefuses = intent.kind === "addOwner" || intent.kind === "swapOwner";
  if (shapeRefuses && safeAccountShapeIssues(s).length > 0) throw new SafeOpRefusedError(SHAPE_MESSAGE, safeAccountShapeIssues(s).join(", "));
  const move = "move" in intent ? keyCalls(s, intent.move) : undefined;
  try {
    switch (intent.kind) {
      case "addOwner":
        // Listed already: the ring still moves when asked (as a removal's does).
        if (owners.includes(intent.key.toLowerCase())) return intent.ring ? planRing(intent.ring, undefined, pins) : null;
        if (owners.length >= (intent.recovery ? MAX_RECOVERY_OWNERS : intent.lastSlot ? MAX_CO_OWNERS : MAX_ORDINARY_OWNERS)) {
          throw new SafeCallRefused(TOO_MANY_OWNERS_MESSAGE);
        }
        return planAddOwner(owners, intent.key, intent.ring);
      case "removeOwners": {
        const going = intent.keys.map((k) => k.toLowerCase()).filter((k) => owners.includes(k));
        if (going.length > 0) return planRemoveOwners(owners, going, { ring: intent.ring, move, pins });
        if (intent.ring) return planRing(intent.ring, move, pins, owners);
        if (move) throw new SafeCallRefused("safe call: the organiser key moves only with the ring");
        return null;
      }
      case "ring":
        return planRing(intent.ring, move, pins, owners);
      case "swapOwner": {
        const n = intent.newKey.toLowerCase();
        if (owners.length === 1 && owners[0] === n) return null;
        return planSwapOwner(owners, intent.oldKey, intent.newKey);
      }
    }
  } catch (e) {
    refusedCall(e);
  }
}

/**
 * What must hold after `intent`, read at or above its block. The ledger is not in the read: an
 * organiser key is proved by the ring it rides with (one batch, all or nothing).
 */
function postCondition(s: SafeAccountState, intent: SafeIntent): boolean {
  if (!s.deployed || s.threshold !== 1) return false;
  const ringOk = (r?: SafeRingMove) => !r || s.ring === r.next;
  switch (intent.kind) {
    case "addOwner":
      return s.owners.includes(intent.key.toLowerCase()) && ringOk(intent.ring);
    case "removeOwners":
      return intent.keys.every((k) => !s.owners.includes(k.toLowerCase())) && ringOk(intent.ring);
    case "ring":
      return ringOk(intent.ring);
    case "swapOwner":
      return s.owners.length === 1 && s.owners[0] === intent.newKey.toLowerCase();
  }
}

// ── The op ──────────────────────────────────────────────────────────────────

function validUntilFrom(blockTimestamp: number, deviceNow: number): number {
  // The RPC's clock is trusted only within minutes of the device's: a far-future timestamp from
  // a bad replica cannot stretch an op's life, and a device far behind the chain is told so.
  const base = Math.min(blockTimestamp, deviceNow + SAFE_CLOCK_SLACK_SECS);
  if (base < blockTimestamp) throw new SafeOpRefusedError(CLOCK_MESSAGE);
  // A head this old is a stalled sequencer or a lagging replica (or a clock ahead): the signer
  // would refuse the op, so say so before anything is asked of the sponsor.
  if (base + SAFE_OP_WINDOW_SECS <= deviceNow - SAFE_CLOCK_SLACK_SECS) throw new SafeOpRefusedError(NETWORK_BEHIND_MESSAGE);
  return base + SAFE_OP_WINDOW_SECS;
}

const U128 = (1n << 128n) - 1n;
function gasField(v: unknown, what: string): bigint {
  if (typeof v !== "bigint" || v < 0n || v > U128) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, `transport gave a bad ${what}`);
  return v;
}

/** {@link checkSelfPaidOp} as the pipeline's and the signer's one refusal type. */
function selfPaidCost(op: SafeOperation, cap: bigint = SAFE_MAX_OP_COST_WEI): bigint {
  try {
    return checkSelfPaidOp(op, cap);
  } catch (e) {
    if (e instanceof SelfPayRefused) throw new SafeOpRefusedError(e.reason === "cost" ? SELF_PAY_FEES_HIGH : OP_DEAD_MESSAGE, e.detail);
    throw e;
  }
}

/**
 * Rule 10: who pays is the transport's. A self-paid op: no paymaster, its numbers within the
 * self-pay bounds and the cap (Phase 4c rule 2). A sponsored op: a pinned paymaster - never "0x",
 * which would make the account pay without being asked - and a cost under the cap. Pimlico's
 * answer must also have its one exact shape (Phase 4 rule 21: 130 bytes, verifying mode, an
 * expiry); the fork's and the fake chain's stand-in paymasters keep the bare 52-byte form.
 */
function checkSponsorship(env: SafeAccountEnv, payer: SafeOpTransport["payer"], op: SafeOperation): bigint {
  // An env cap can only lower the signer's: above it, the ask would come before a sure refusal.
  if (payer === "account") return selfPaidCost(op, env.maxOpCostWei !== undefined && env.maxOpCostWei < SAFE_MAX_OP_COST_WEI ? env.maxOpCostWei : SAFE_MAX_OP_COST_WEI);
  const pad = op.paymasterAndData.toLowerCase();
  if (pad === "0x") throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "no paymaster");
  if (!/^0x[0-9a-f]*$/.test(pad) || pad.length < 2 + 52 * 2 || pad.length % 2) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "paymasterAndData is short");
  const paymaster = pad.slice(0, 42);
  if (!env.paymasters.map((p) => p.toLowerCase()).includes(paymaster)) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, `paymaster ${paymaster} is not pinned`);
  if (paymaster === SAFE_PAYMASTER_ADDRESS) {
    try {
      parseSponsoredPaymasterAndData(pad);
    } catch (e) {
      throw new SafeOpRefusedError(OP_DEAD_MESSAGE, e instanceof SafeSponsorshipRefused ? e.message : String(e));
    }
  }
  if (op.maxPriorityFeePerGas > op.maxFeePerGas) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "priority fee above the max fee");
  const cost = safeOpMaxCost(op);
  if (cost > (env.maxOpCostWei ?? SAFE_MAX_OP_COST_WEI)) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, `op could cost ${cost} wei`);
  return cost;
}

/**
 * Phase 4c rule 9, before a self-paid op is signed: the account's ETH covers what its deposit does
 * not (read at or above the plan read's block), then the person says yes. An answer that leaves
 * the op under a minute of life is refused, measured on the device's clock from before the plan
 * read, so a device clock that is off cancels out.
 */
async function askToPay(env: SafeAccountEnv, account: string, maxCostWei: bigint, state: SafeAccountState, op: SafeOperation, startedAt: number): Promise<void> {
  const hooks = env.selfPay!;
  let funds: SafeSelfPayFunds;
  try {
    funds = await hooks.readFunds(account);
  } catch (e) {
    throw new SafeReadError(`funds: ${String(e)}`);
  }
  const { block, balanceWei, depositWei } = funds ?? ({} as SafeSelfPayFunds);
  if (!Number.isSafeInteger(block) || typeof balanceWei !== "bigint" || typeof depositWei !== "bigint" || balanceWei < 0n || depositWei < 0n) {
    throw new SafeReadError("funds: not an answer");
  }
  if (block < state.block) throw new SafeReadError(`funds read at ${block} is behind ${state.block}`);
  const fromBalanceWei = selfPayFromBalance(maxCostWei, depositWei);
  if (balanceWei < fromBalanceWei) throw new SafeOpShortOfFundsError(fromBalanceWei - balanceWei, fromBalanceWei, balanceWei);
  const allowedSecs = op.validUntil - state.timestamp - SELF_PAY_ASK_MARGIN_SECS;
  // Checked before the question too: a slow plan can use the time up, and no answer could then do.
  if (env.now() - startedAt > allowedSecs) throw new SafeOpRefusedError(SELF_PAY_SLOW, "the plan outlived the op");
  const yes = await hooks.confirm({ maxCostWei, fromBalanceWei, balanceWei, depositWei });
  if (yes !== true) throw new SafeOpCancelledError();
  if (env.now() - startedAt > allowedSecs) throw new SafeOpRefusedError(SELF_PAY_SLOW, "the answer outlived the op");
}

export interface SafeOpResult {
  /** The block the change is known at: the receipt's, or the read-back's when no receipt was found. */
  block: number;
  /** The read-back, at or above `block`. */
  state: SafeAccountState;
  /** How the account differs from the shape WoCo makes (rule 13): reported, never hidden. */
  shapeIssues: string[];
  /** What the op paid, when its receipt said (a self-paid op's "this change cost"). */
  feeWei?: bigint;
  /**
   * Set only for an op that moved the account key, when the read-back is not the new key at the planned epoch
   * (Fable 5b4 consult test 14; 5b4a sign-off Q2): someone else set a key in between, or the ledger is not the
   * one planned against. Reported, never repaired: the op itself landed.
   */
  accountKeyIssue?: string;
}

/** The read-back of an op's key calls against the read it was planned on: undefined when as planned. */
function accountKeyIssue(planned: SafeAccountState, calls: readonly SafeAccountCall[], after: SafeAccountState): string | undefined {
  const keys = calls.flatMap((c) => (c.fn === "setAccountKey" ? [c.key] : []));
  if (keys.length === 0) return undefined;
  const want = { key: keys.at(-1)!.toLowerCase(), epoch: (planned.accountKey?.epoch ?? 0n) + BigInt(keys.length) };
  const got = after.accountKey;
  if (!got) return "the account key was not read back";
  if (got.key !== want.key) return `the account key reads ${got.key}, not ${want.key}`;
  if (got.epoch !== want.epoch) return `the account key's epoch reads ${got.epoch}, not ${want.epoch}`;
  return undefined;
}

export interface PreparedSafeOp {
  readonly kind: "op";
  /** Who pays: "account" also when a sponsor's refusal was answered by paying (`env` is then that env). */
  readonly payer: SafeOpTransport["payer"];
  /** The env the op was planned on, so a retry pays the same way (a self-paid retry needs no session). */
  readonly env: SafeAccountEnv;
  readonly op: SafeOperation;
  /** `userOp.signature` (validity times ++ the owner signature). */
  readonly signature: string;
  readonly digest: string;
  readonly userOpHash: string;
  readonly calls: readonly SafeAccountCall[];
  readonly state: SafeAccountState;
  readonly shapeIssues: readonly string[];
  /** Send once and wait for the outcome; resolves only when the change is read back. */
  send(): Promise<SafeOpResult>;
}

/** Nothing to do: the account already is as the intent asks. */
export interface NoopSafeOp {
  readonly kind: "noop";
  readonly state: SafeAccountState;
}

/**
 * Read, plan, check, sponsor and sign one op for `intent` (nothing is sent). The caller may do
 * one thing between this and `send()` (rule 13: the device record; rule 15: revoke the record
 * under a session-gated sponsor), within the op's minutes.
 *
 * A sponsor's refusal is acted on here, before anything is signed ({@link SPONSOR_REFUSAL_ACTION}):
 * read again and plan again up to {@link SAFE_SPONSOR_ATTEMPTS} times; the unlock sheet once; the
 * offer to pay, whose env the op is then planned on. Anything else is a {@link SafeOpRefusedError}.
 */
export async function prepareSafeOp(
  env: SafeAccountEnv,
  account: string,
  signer: SafeOwnerSigner,
  intent: SafeIntent,
): Promise<PreparedSafeOp | NoopSafeOp> {
  let tries = 0;
  let unlockShown = false;
  for (;;) {
    try {
      return await prepareOnce(env, account, signer, intent);
    } catch (e) {
      if (!(e instanceof SafeSponsorRefusedError)) throw e;
      switch (sponsorRefusalAction(e.code)) {
        case "retry":
          if (++tries >= SAFE_SPONSOR_ATTEMPTS) throw retriesSpent(e.code);
          await env.sleep(SAFE_SPONSOR_RETRY_MS * tries);
          continue;
        case "unlock":
          if (unlockShown || !env.sponsorHooks?.unlock) throw new SafeOpLockedError();
          unlockShown = true;
          if ((await env.sponsorHooks.unlock()) !== true) throw new SafeOpLockedError();
          continue;
        case "self_pay": {
          const why: SelfPayOfferReason = e.code === "not_payable" ? "not_payable" : "unavailable";
          const own = env.sponsorHooks?.offerSelfPay ? await env.sponsorHooks.offerSelfPay(why) : null;
          if (!own) throw new SafeSponsorUnavailableError(why);
          // Planned again on the account's own ETH: no sponsor there, so nothing to map.
          if (own.transport.payer !== "account") throw new Error("safe op: the offer to pay must give a self-pay env");
          return prepareOnce(own, account, signer, intent);
        }
        case "wait":
          // The month's limit names the day one is free again: only the server knows it, so its words are shown.
          throw new SafeOpRefusedError(e.code === "monthly_limit" && e.message ? e.message : SPONSOR_RATE_LIMITED_MESSAGE, e.code);
        case "refused":
          // An auth refusal is already worded for the person (the session client acted on it).
          throw new SafeOpRefusedError(AUTH_CODES.includes(e.code) ? e.message : SPONSOR_REFUSED_MESSAGE, e.code);
      }
    }
  }
}

/** A "retry" code that kept coming: stale is the account moving on (the caller decides); the rest are waits. */
function retriesSpent(code: string): Error {
  if (code === "stale") return new SafeAccountChangedError(ACCOUNT_CHANGED_MESSAGE, "the server read the account ahead of this device");
  return new SafeOpRefusedError(code === "in_flight" ? SPONSOR_IN_FLIGHT_MESSAGE : SPONSOR_BUSY_MESSAGE, code);
}

async function prepareOnce(env: SafeAccountEnv, account: string, signer: SafeOwnerSigner, intent: SafeIntent): Promise<PreparedSafeOp | NoopSafeOp> {
  const a = account.toLowerCase();
  const self = signer.address.toLowerCase();
  // Read ONCE per op (4c note d): who pays, the gas, the send and the receipt all come from this one.
  const transport = env.transport;
  if (transport.payer === "account" && !env.selfPay) throw new Error("safe op: a self-pay transport needs env.selfPay");
  const startedAt = env.now();
  const state = await readAccount(env, a);
  const calls = plan(state, a, self, intent, env.pins);
  if (calls === null) return { kind: "noop", state };
  const shapeIssues = safeAccountShapeIssues(state);
  let callData: string;
  try {
    // The encoder refuses a new owner WoCo never adds (a module, a pinned contract, the account).
    callData = encodeSafeAccountCall(a, calls, env.pins);
    decodeSafeAccountCall(a, callData, env.pins);
  } catch (e) {
    refusedCall(e);
  }

  let op: SafeOperation = {
    safe: a,
    nonce: state.nonce,
    initCode: state.deployed ? "0x" : safeInitCode(self),
    callData,
    verificationGasLimit: 0n,
    callGasLimit: 0n,
    preVerificationGas: 0n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 0n,
    paymasterAndData: "0x",
    validAfter: 0,
    validUntil: validUntilFrom(state.timestamp, env.now()),
  };
  const gas = await transport.estimate({ ...op });
  op = {
    ...op,
    verificationGasLimit: gasField(gas.verificationGasLimit, "verificationGasLimit"),
    callGasLimit: gasField(gas.callGasLimit, "callGasLimit"),
    preVerificationGas: gasField(gas.preVerificationGas, "preVerificationGas"),
    maxFeePerGas: gasField(gas.maxFeePerGas, "maxFeePerGas"),
    maxPriorityFeePerGas: gasField(gas.maxPriorityFeePerGas, "maxPriorityFeePerGas"),
  };
  // A self-paid op asks no sponsor: "0x" stays, and there is no second channel for gas numbers.
  if (transport.payer === "sponsor") {
    const sponsored = await transport.sponsor({ ...op });
    const g = sponsored.gas ?? {};
    op = {
      ...op,
      verificationGasLimit: g.verificationGasLimit === undefined ? op.verificationGasLimit : gasField(g.verificationGasLimit, "verificationGasLimit"),
      callGasLimit: g.callGasLimit === undefined ? op.callGasLimit : gasField(g.callGasLimit, "callGasLimit"),
      preVerificationGas: g.preVerificationGas === undefined ? op.preVerificationGas : gasField(g.preVerificationGas, "preVerificationGas"),
      maxFeePerGas: g.maxFeePerGas === undefined ? op.maxFeePerGas : gasField(g.maxFeePerGas, "maxFeePerGas"),
      maxPriorityFeePerGas: g.maxPriorityFeePerGas === undefined ? op.maxPriorityFeePerGas : gasField(g.maxPriorityFeePerGas, "maxPriorityFeePerGas"),
      paymasterAndData: typeof sponsored.paymasterAndData === "string" ? sponsored.paymasterAndData.toLowerCase() : "",
    };
  }
  // The cost asked about is the checked op's: nothing changes the op between here and the signature.
  const maxCostWei = checkSponsorship(env, transport.payer, op);
  if (transport.payer === "account") await askToPay(env, a, maxCostWei, state, op, startedAt);

  const raw = await signer.signSafeOp(op);
  if (recoverSafeOpSigner(op, SAFE_ACCOUNT_CHAIN_ID, raw) !== self) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "the signature is not this key's");
  const signature = encodeSafeOpSignature(op, SAFE_ACCOUNT_CHAIN_ID, [raw]);
  const userOpHash = entryPointUserOpHash(op, SAFE_ACCOUNT_CHAIN_ID);
  const signed = op;
  let sent = false;
  return {
    kind: "op",
    payer: transport.payer,
    env,
    op: signed,
    signature,
    digest: safeOpDigest(signed, SAFE_ACCOUNT_CHAIN_ID),
    userOpHash,
    calls,
    state,
    shapeIssues,
    send: async () => {
      if (sent) throw new Error("safe op: a prepared op is sent once");
      sent = true;
      const done = await settle(env, transport, signed, signature, userOpHash, intent, state.block);
      const issue = accountKeyIssue(state, calls, done.state);
      if (issue) console.error(`[safe] the account key after this change is not as planned: ${issue}`);
      return issue ? { ...done, accountKeyIssue: issue } : done;
    },
  };
}

/**
 * A transport's receipt, or null when it cannot be one for this op: a block that is not a
 * positive safe integer (a NaN would switch the read-back's floor off) or not after the plan
 * read's block (the signature did not exist yet), a success that is not a boolean.
 */
function receiptFor(r: SafeReceipt | null, sinceBlock: number): Outcome | null {
  if (!r || typeof r.success !== "boolean" || !Number.isSafeInteger(r.block) || r.block <= sinceBlock) return null;
  const fee = typeof r.actualGasCost === "bigint" && r.actualGasCost >= 0n ? r.actualGasCost : undefined;
  return { block: r.block, success: r.success, feeWei: fee };
}

/** Send, find the outcome (rule 8), read back at or above the landing block. */
async function settle(
  env: SafeAccountEnv,
  transport: SafeOpTransport,
  op: SafeOperation,
  signature: string,
  userOpHash: string,
  intent: SafeIntent,
  sinceBlock: number,
): Promise<SafeOpResult> {
  const a = op.safe;
  try {
    await transport.send(op, signature);
  } catch (e) {
    // A refusal proves nothing about whether the op lands: the outcome rule below decides.
    console.warn("[safe] send refused or failed:", e);
  }
  // The receipt is asked for whatever the send said: an op can arrive and its answer be lost (the
  // 5a sign-off, Q6) - then the landing block comes from the receipt, not from a later nonce read.
  const found = await transport.receipt(userOpHash, env.receiptTimeoutMs ?? 60_000, sinceBlock).catch(() => null);
  const outcome: Outcome = receiptFor(found, sinceBlock) ?? (await awaitNonce(env, transport, op, userOpHash, sinceBlock));
  // The read-back decides what the account is now. A transport's receipt is believed only when
  // the chain shows the nonce spent at or above its block. Rule 18: a reverted op is diagnosed
  // by this read, never by its reason - a key another device already added is "done", a ring
  // that moved is "changed".
  const state = await readBack(env, a, outcome.block);
  if (state.nonce <= op.nonce) throw new SafeOpUnknownError("a receipt the chain does not show yet");
  if (postCondition(state, intent)) {
    return { block: outcome.block, state, shapeIssues: safeAccountShapeIssues(state), ...(outcome.feeWei === undefined ? {} : { feeWei: outcome.feeWei }) };
  }
  if (outcome.success === true) throw new SafeAccountChangedError(ACCOUNT_CHANGED_MESSAGE, "landed, then changed again", state, outcome.feeWei);
  if (outcome.success === false) throw new SafeAccountChangedError(ACCOUNT_CHANGED_MESSAGE, "the op reverted", state, outcome.feeWei);
  throw new SafeAccountChangedError(ACCOUNT_CHANGED_MESSAGE, "the nonce went to another change", state);
}

/** Where an op became final, and whether it ran (null: the nonce moved, no receipt found). */
type Outcome = { block: number; success: boolean | null; feeWei?: bigint };

/**
 * Poll until the op is final: the nonce moved (the read-back then decides what happened), or it
 * provably never lands (throws). Unknown on timeout.
 */
async function awaitNonce(env: SafeAccountEnv, transport: SafeOpTransport, op: SafeOperation, userOpHash: string, sinceBlock: number): Promise<Outcome> {
  const poll = env.pollMs ?? 4_000;
  const rounds = Math.max(1, Math.ceil((env.outcomeMaxWaitMs ?? 15 * 60_000) / poll));
  for (let i = 0; i < rounds; i++) {
    let s: SafeAccountState | null = null;
    try {
      s = await readAccount(env, op.safe);
    } catch {
      s = null;
    }
    if (s) {
      if (s.nonce > op.nonce) {
        const late = receiptFor(await transport.receipt(userOpHash, 0, sinceBlock).catch(() => null), sinceBlock);
        return late ?? { block: s.block, success: null };
      }
      if (op.initCode !== "0x" && s.deployed) throw new SafeAccountChangedError(ACCOUNT_CHANGED_MESSAGE, "deployed by someone else first", s);
      if (s.timestamp > op.validUntil + SAFE_EXPIRY_MARGIN_SECS) throw new SafeOpDeadError("expired with the nonce unchanged", s);
    }
    await env.sleep(poll);
  }
  throw new SafeOpUnknownError("no outcome within the wait");
}

/**
 * Read at or above `minBlock`, a few times. The device floor (#510) rises to `minBlock` only
 * once a chain read has reached it: a transport's block alone could otherwise lock every later
 * read out. The op is out by now, so no failure here says what became of it: a malformed answer is
 * asked for again like a missing one, and ends UNKNOWN, never as a refusal ("nothing was changed").
 */
async function readBack(env: SafeAccountEnv, account: string, minBlock: number): Promise<SafeAccountState> {
  for (let i = 0; ; i++) {
    try {
      const s = await readAccount(env, account, minBlock);
      env.marks.raiseFloor(account, minBlock);
      return s;
    } catch (e) {
      if (i >= 4) throw new SafeOpUnknownError(`read-back: ${(e as { detail?: string }).detail ?? String(e)}`);
      await env.sleep(env.pollMs ?? 4_000);
    }
  }
}

// ── The app's owner signer (until Phase 7 moves it into the window) ─────────

function addressOf(privateKey: Uint8Array): string {
  return `0x${bytesToHex(keccak_256(secp256k1.getPublicKey(privateKey, false).slice(1)).slice(12))}`;
}

/** The address of an owner key held in the app. */
export const appOwnerAddress = addressOf;

/**
 * An owner key held in the app, bound to ONE account (the host's bound parent - not derived from
 * the key: after the upgrade the passkey did not create its account). It signs ONLY what the
 * allowlist decodes, for that account, at nonce key 0, with no start time and an end within
 * minutes of now, with initCode only when the account is this key's own counterfactual, and - with
 * no paymaster - only within the self-pay bounds and the cap: checked on the final bytes, here,
 * not trusted from the pipeline. Phase 7 puts the same checks in the window and drops this.
 */
export function appOwnerSigner(privateKey: Uint8Array, account: string, pins: SafeCallPins, now: () => number): SafeOwnerSigner {
  if (!/^0x[0-9a-fA-F]{40}$/.test(account)) throw new Error("safe signer: not an account address");
  const address = addressOf(privateKey);
  const bound = account.toLowerCase();
  return {
    address,
    async signSafeOp(op) {
      if (op.safe.toLowerCase() !== bound) throw new SafeOpRefusedError(NOT_OURS_MESSAGE, "an op for another account than this key's");
      if (op.initCode !== "0x" && (op.initCode.toLowerCase() !== safeInitCode(address) || bound !== safeAccountAddress(address))) {
        throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "initCode for an account this key did not create");
      }
      try {
        decodeSafeAccountCall(bound, op.callData, pins);
      } catch (e) {
        refusedCall(e);
      }
      if (op.nonce >> 64n !== 0n) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "nonce key other than 0");
      if (op.validAfter !== 0) throw new SafeOpRefusedError(REFUSED_MESSAGE, "a start time");
      const t = now();
      if (op.validUntil > t + SAFE_CLOCK_SLACK_SECS + SAFE_OP_WINDOW_SECS) throw new SafeOpRefusedError(CLOCK_MESSAGE, "an end too far ahead");
      if (op.validUntil <= t - SAFE_CLOCK_SLACK_SECS) throw new SafeOpRefusedError(NETWORK_BEHIND_MESSAGE, "an end already past");
      // Who pays is read from the bytes, not from the pipeline: an op the account pays for ("0x",
      // or a zero paymaster) has its numbers bounded here too (Phase 4c rule 2), with the constants.
      if (accountPays(op.paymasterAndData)) selfPaidCost(op);
      return signSafeOp(op, SAFE_ACCOUNT_CHAIN_ID, privateKey);
    },
  };
}

// ── Name signatures ─────────────────────────────────────────────────────────

/**
 * The account's signature over a registry statement (rule 16), with the key the app holds.
 * Refused before any read when it is not one of the two statements on Base; deployed: only an
 * owner at threshold 1; undeployed: only the key that created the account (ERC-6492 wrapped).
 */
export async function signAsHolder(
  env: SafeAccountEnv,
  account: string,
  typed: HolderTypedData,
  ownerPrivateKey: Uint8Array,
  holderPins: HolderPins | null,
): Promise<string> {
  holderTypedDataDigest(typed, holderPins);
  const a = account.toLowerCase();
  const s = await readAccount(env, a);
  if (s.deployed) {
    if (s.threshold !== 1) throw new SafeOpRefusedError(THRESHOLD_MESSAGE);
    if (!s.owners.includes(addressOf(ownerPrivateKey))) throw new SafeAccountChangedError(NOT_OWNER_MESSAGE);
  }
  return signHolderStatement(a, typed, ownerPrivateKey, { deployed: s.deployed, pins: holderPins });
}

// ── This device's marks, live ───────────────────────────────────────────────

// Base block numbers, never the Kernel's Arbitrum ones (`recovery-landing-block.ts` keys by
// address alone), so the two floors cannot lend each other a bound.
const FLOOR_PREFIX = `woco:safe:${SAFE_ACCOUNT_CHAIN_ID}:landing-block:`;
const SEEN_DEPLOYED_PREFIX = `woco:safe:${SAFE_ACCOUNT_CHAIN_ID}:seen-deployed:`;

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* the tab still remembers */
  }
}

let tabMarks: SafeDeviceMarks | null = null;

/**
 * This tab's marks: ONE instance for every env (Phase 3 delta). The storage-refused fallback lives in
 * the instance, so an env with its own would forget a floor another env raised.
 */
export function tabSafeDeviceMarks(): SafeDeviceMarks {
  return (tabMarks ??= liveSafeDeviceMarks());
}

/**
 * The live marks: per device, never a secret, kept across sign-out (as #510's). A browser
 * refusing storage keeps both for the tab. The app takes {@link tabSafeDeviceMarks}.
 */
export function liveSafeDeviceMarks(): SafeDeviceMarks {
  const floors = new Map<string, number>();
  const seen = new Set<string>();
  const floor = (account: string): number | null => {
    const a = account.toLowerCase();
    const raw = stored(FLOOR_PREFIX + a);
    // Anything but a plain block number is a foreign or corrupted write: no bound, not a throw.
    const kept = raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : 0;
    const best = Math.max(kept, floors.get(a) ?? 0);
    return best > 0 ? best : null;
  };
  return {
    floor,
    raiseFloor: (account, block) => {
      const a = account.toLowerCase();
      if (!Number.isSafeInteger(block) || block <= 0 || block <= (floor(a) ?? 0)) return;
      floors.set(a, block);
      store(FLOOR_PREFIX + a, String(block));
    },
    seenDeployed: (account) => {
      const a = account.toLowerCase();
      return seen.has(a) || stored(SEEN_DEPLOYED_PREFIX + a) === "1";
    },
    markDeployed: (account) => {
      const a = account.toLowerCase();
      seen.add(a);
      store(SEEN_DEPLOYED_PREFIX + a, "1");
    },
  };
}
