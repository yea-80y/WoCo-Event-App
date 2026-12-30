/**
 * Who WoCo pays gas for, for Safe accounts on Base (Phase 4). The server IS the gate: no webhook.
 * The client asks `sponsor` (session-signed), signs, then hands the op to `send`; `receipt` says
 * where it landed. Only ops this server sponsored are relayed or looked up.
 *
 * Design = woco-ops `phase4-safe-gas-fable-20261202.md` (rules cited by number), with the owner's
 * rule 12-02: WoCo pays ONLY for UNLOCKED accounts (ticket, Stripe, organiser, confirmed referral),
 * plus each account's one email-to-passkey swap from the key that created it. Removals have their
 * own budget and their own lane, so other ops cannot crowd a revoke out.
 *
 * Every refusal is a {@link SafeSponsorError} with a code the route maps to a status; nothing in a
 * message ever carries the bundler's key (the bundler scrubs its own errors).
 */

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { anchorToRingRef } from "@woco/shared/keyring/anchor";
import type { SafeSponsorRefusal } from "@woco/shared/safe/op-codes";
import { safeAccountAddress, safeInitCode } from "@woco/shared/safe/account";
import { safeAccountShapeIssues, type SafeAccountState } from "@woco/shared/safe/account-state";
import {
  decodeSafeAccountCall,
  encodeSafeAccountCall,
  planAddOwner,
  planRemoveOwners,
  planRing,
  planSwapOwner,
  SafeCallRefused,
  type SafeAccountCall,
  type SafeCallPins,
  type SafeOrganiserKeyMove,
  type SafeRingMove,
} from "@woco/shared/safe/calls";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import { entryPointUserOpHash, recoverSafeOpSigner, safeOpStubSignature, type SafeOperation } from "@woco/shared/safe/safe-op";
import {
  packPaymasterAndData,
  parseSponsoredPaymasterAndData,
  paymasterSignerOf,
  SAFE_MAX_OP_COST_WEI,
  SAFE_OP_SEND_MAX_SECS,
  safeOpClass,
  safeOpMaxCost,
  safeOpSequence,
  splitSafeOpSignature,
  type SafeOpClass,
} from "@woco/shared/safe/sponsorship";
import {
  ENTRY_POINT_V07_ADDRESS,
  SAFE_4337_MODULE_ADDRESS,
  SAFE_ACCOUNT_CHAIN_ID,
  SAFE_L2_SINGLETON_ADDRESS,
  SAFE_PROXY_RUNTIME_HASH,
} from "@woco/shared/safe/stack";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { RollingDayCount, RollingDayWei } from "../http/rolling-day-count.js";
import { BundlerError, type BundlerErrorKind, type BundlerFees, type SafeBundler, type UnpackedUserOp } from "./bundler.js";
import { USER_OPERATION_EVENT_TOPIC, type SafeGasChain } from "./base-chain.js";
import { MonthlyChanges, type ChangeKind, type MonthlyFile } from "./monthly-changes.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Every limit in one place (rules 14-18). Bad-actor limits, never a ration (owner 10-08). */
export const SAFE_SPONSOR_LIMITS = Object.freeze({
  /** Sponsor requests per network (rule 17). */
  perIpPerHour: 60,
  /** Per account, standard ops (rule 14); removals have the same again, apart. */
  perAccountPerHour: 6,
  perAccountPerDay: 20,
  /**
   * Per account over 30 days, kept on disk (owner 12-30, `monthly-changes.ts`): about 3p of gas a month at most. An
   * add is every change but a removal (`safeOpClass`), so a key-ring write alone counts as one.
   */
  addsPerAccountPerMonth: 10,
  removalsPerAccountPerMonth: 10,
  monthMs: 30 * DAY,
  /** What is paid for a locked account - the creator's swap, or getting back in - per network (rule 17). */
  lockedPerIpPerDay: 10,
  /** Rule 18: Pimlico calls per minute, two lanes. */
  generalLanePerMinute: 120,
  protectiveLanePerMinute: 30,
  /** Rule 15: a repeat of the same op within this returns the stored answer. */
  repeatWindowMs: 30_000,
  /** Rule 15: at most this many paymaster signatures for one op. */
  sponsorCallsPerOp: 3,
  /** Rule 15: how long an op's signature count lives after its last signature. */
  opKeyLifeMs: 10 * 60_000,
  /** Rule 7: the read's block time against the server clock. */
  headFreshnessSecs: 120,
  sendPerIpPerHour: 120,
  receiptPerIpPerMinute: 120,
});

/** Op records and op keys held at once: above lanes (150/min) x the longest life (~1 h + grace). */
const STORE_MAX = 20_000;
/** A record outlives the paymaster's window by this, so a slow client still finds its receipt. */
const RECORD_GRACE_MS = 20 * MINUTE;
const FEES_CACHE_MS = 5_000;
const SIGNER_CACHE_MS = 10 * MINUTE;
const RECEIPT_RECHECK_MS = 2_000;
/** Finding 6 (Fable 12-03): forwards of one op, counting retries after a failure that may not have arrived. */
const MAX_FORWARDS = 3;
/** Finding 7: this many in a row pages - bundler failures since the last sponsored op, or sponsors over the cap. */
const IN_A_ROW_PAGES = 5;
/** The failures a repeat may forward again: none of them says the bundler saw the op. */
const RETRYABLE_SEND: ReadonlySet<BundlerErrorKind> = new Set(["network", "http", "rate-limited"]);

const ADDRESS = /^0x[0-9a-f]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;
const HEX = /^0x(?:[0-9a-f]{2})*$/;
const DECIMAL_OR_HEX = /^(?:0x[0-9a-f]{1,64}|[0-9]{1,78})$/;

/** The list lives in shared (Fable 12-03 4e): the client builds on the same codes. */
export type { SafeSponsorRefusal };

export const REFUSAL_STATUS: Readonly<Record<SafeSponsorRefusal, 400 | 403 | 404 | 409 | 429 | 503>> = Object.freeze({
  bad_request: 400,
  not_your_account: 403,
  locked: 403,
  not_payable: 403,
  stale: 409,
  in_flight: 409,
  rate_limited: 429,
  monthly_limit: 429,
  busy: 429,
  unknown_op: 404,
  unavailable: 503,
});

export class SafeSponsorError extends Error {
  constructor(
    readonly code: SafeSponsorRefusal,
    message: string,
  ) {
    super(message);
    this.name = "SafeSponsorError";
  }
  get status(): number {
    return REFUSAL_STATUS[this.code];
  }
}

/** The month's limits over the file on disk; a test passes its own file. */
export function liveMonthlyChanges(file?: MonthlyFile): MonthlyChanges {
  const { addsPerAccountPerMonth, removalsPerAccountPerMonth, monthMs } = SAFE_SPONSOR_LIMITS;
  return new MonthlyChanges({ add: addsPerAccountPerMonth, removal: removalsPerAccountPerMonth }, monthMs, file);
}

/** Shown to the person as it is: the app does not know the numbers, so they change with a server deploy alone. */
function monthlyLimitMessage(kind: ChangeKind, untilMs: number): string {
  const [n, what, verb] =
    kind === "removal"
      ? [SAFE_SPONSOR_LIMITS.removalsPerAccountPerMonth, "removals from", "remove another"]
      : [SAFE_SPONSOR_LIMITS.addsPerAccountPerMonth, "additions or changes to", "make another"]; // an "add" is every change but a removal
  // The day after it lapses, so nobody is told a day and refused on its morning.
  const day = new Date(untilMs + DAY).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `WoCo pays for ${n} ${what} your account's ways in every ${SAFE_SPONSOR_LIMITS.monthMs / DAY} days, and you have used them. You can ${verb} from ${day}. Nothing was changed.`;
}

function refuse(code: SafeSponsorRefusal, message: string): never {
  throw new SafeSponsorError(code, message);
}

/**
 * The bundler's refusal as ours. Its simulation reverting is "not payable", except where the
 * account moved on past our read, so the client reads again: AA25, the nonce (an op of its own
 * still pending at the bundler, seen on Base 12-03), and AA10, a first op whose account was just
 * deployed by another (Fable 12-03). Anything else is the bundler being unavailable.
 */
function bundlerRefusal(e: unknown): SafeSponsorRefusal {
  if (!(e instanceof BundlerError) || e.kind !== "rejected") return "unavailable";
  return /\bAA(?:10|25)\b/.test(e.message) ? "stale" : "not_payable";
}

// ── Requests ────────────────────────────────────────────────────────────────

export interface SponsorRequest {
  sender: string;
  nonce: bigint;
  initCode: string;
  callData: string;
  /** The op's own expiry as the client will sign it: declared here, verified at `send` (rule 24). */
  validUntil: number;
}

export interface SponsorCaller {
  /** The session's verified account. */
  parentAddress: string;
  /** The key that signed the session's delegation (rule 4). */
  delegationSigner: string | undefined;
  ip: string;
}

export interface SponsorAnswer {
  paymasterAndData: string;
  gas: {
    verificationGasLimit: string;
    callGasLimit: string;
    preVerificationGas: string;
    maxFeePerGas: string;
    maxPriorityFeePerGas: string;
  };
  userOpHash: string;
}

const lowerHex = (v: unknown): string | null => (typeof v === "string" && HEX.test(v.toLowerCase()) ? v.toLowerCase() : null);

/** Rule 2: the client sends only these five; everything else about the op is the server's. */
export function parseSponsorBody(body: unknown): SponsorRequest {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const sender = typeof b.sender === "string" ? b.sender.toLowerCase() : "";
  if (!ADDRESS.test(sender)) refuse("bad_request", "sender is not an address");
  const nonceText = typeof b.nonce === "string" ? b.nonce.toLowerCase() : "";
  if (!DECIMAL_OR_HEX.test(nonceText)) refuse("bad_request", "nonce is not a number");
  const nonce = BigInt(nonceText);
  if (nonce >= 1n << 256n) refuse("bad_request", "nonce is not a uint256");
  const initCode = lowerHex(b.initCode);
  const callData = lowerHex(b.callData);
  if (initCode === null || callData === null) refuse("bad_request", "initCode and callData are hex bytes");
  if (initCode!.length > 2 + 2 * 4096 || callData!.length > 2 + 2 * 16_384) refuse("bad_request", "too large");
  const validUntil = b.validUntil;
  if (typeof validUntil !== "number" || !Number.isSafeInteger(validUntil) || validUntil <= 0) refuse("bad_request", "validUntil is not a time");
  return { sender, nonce, initCode: initCode!, callData: callData!, validUntil: validUntil as number };
}

// ── Rule 10: the same calls, planned again against the server's own read ─────

function ringRefOf(next: string): string {
  const ref = anchorToRingRef(next);
  if (ref === null) throw new SafeCallRefused("safe call: a ring move to no ring");
  return ref;
}

/**
 * The calls WoCo's planners make for what `calls` ask, against `owners` (Safe's list order) and
 * the account's current `ring`. Only the CHOICES come from `calls` (which keys, which ring next,
 * which organiser keys); every `prev` comes from the read, so the encodings match only when the op
 * still fits the account (a stale removal `prev` or ring `prev` would revert on our gas), and an
 * organiser key that is one of the read's owners is refused.
 */
export function replanSafeCalls(calls: readonly SafeAccountCall[], owners: readonly string[], ring: string | null, pins: SafeCallPins): SafeAccountCall[] {
  const r = calls.find((c) => c.fn === "setRing") as Extract<SafeAccountCall, { fn: "setRing" }> | undefined;
  const accountKeys = calls.filter((c): c is Extract<SafeAccountCall, { fn: "setAccountKey" }> => c.fn === "setAccountKey").map((c) => c.key);
  const ringMove: SafeRingMove | undefined = r ? { prev: ring, next: ringRefOf(r.next) } : undefined;
  // One key call = the new key; two = the outgoing key recorded first (the grammar allows no more).
  const move: SafeOrganiserKeyMove | undefined =
    accountKeys.length === 0
      ? undefined
      : { ledger: pins.ledger2 ?? "", key: accountKeys[accountKeys.length - 1]!, ...(accountKeys.length === 2 ? { recordFirst: accountKeys[0]! } : {}) };
  const first = calls[0];
  switch (first?.fn) {
    case "addOwner":
      return planAddOwner(owners, first.owner, ringMove);
    case "swapOwner":
      return planSwapOwner(owners, first.oldOwner, first.newOwner);
    case "removeOwner": {
      const keys = calls.filter((c): c is Extract<SafeAccountCall, { fn: "removeOwner" }> => c.fn === "removeOwner").map((c) => c.owner);
      return planRemoveOwners(owners, keys, { ring: ringMove, move, pins });
    }
    case "setAccountKey":
      if (!ringMove) throw new SafeCallRefused("safe call: the organiser key moves only with the ring");
      return planRing(ringMove, move, pins, owners);
    case "setRing":
      return planRing(ringMove!, undefined, pins);
    default:
      throw new SafeCallRefused("safe call: nothing to do");
  }
}

// ── Rule 27: the EntryPoint's own record of the op ──────────────────────────

export interface UserOpEventExpect {
  userOpHash: string;
  sender: string;
  paymaster: string;
  nonce: bigint;
  fromBlock: number;
}

export interface UserOpEventFound {
  success: boolean;
  block: number;
  actualGasCost: bigint;
}

const topicOf = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/;

/** The first log in `logs` that is exactly the EntryPoint's event for this op, or null. */
export function matchUserOpEvent(logs: unknown, expect: UserOpEventExpect): UserOpEventFound | null {
  if (!Array.isArray(logs)) return null;
  const ep = ENTRY_POINT_V07_ADDRESS.toLowerCase();
  for (const raw of logs) {
    if (!raw || typeof raw !== "object") continue;
    const l = raw as Record<string, unknown>;
    if (typeof l.address !== "string" || l.address.toLowerCase() !== ep) continue;
    if (l.removed === true) continue;
    const t = l.topics;
    if (!Array.isArray(t) || t.length !== 4 || !t.every((x) => typeof x === "string")) continue;
    const topics = (t as string[]).map((x) => x.toLowerCase());
    if (topics[0] !== USER_OPERATION_EVENT_TOPIC) continue;
    if (topics[1] !== expect.userOpHash.toLowerCase()) continue;
    if (topics[2] !== topicOf(expect.sender) || topics[3] !== topicOf(expect.paymaster)) continue;
    const data = typeof l.data === "string" ? l.data.toLowerCase() : "";
    if (!/^0x[0-9a-f]{256}$/.test(data)) continue;
    const w = (i: number) => BigInt(`0x${data.slice(2 + i * 64, 2 + (i + 1) * 64)}`);
    if (w(0) !== expect.nonce) continue;
    const success = w(1);
    if (success !== 0n && success !== 1n) continue;
    const bn = typeof l.blockNumber === "string" ? l.blockNumber.toLowerCase() : "";
    if (!QUANTITY.test(bn)) continue;
    const block = Number(BigInt(bn));
    if (!Number.isSafeInteger(block) || block <= 0 || block < expect.fromBlock) continue;
    return { success: success === 1n, block, actualGasCost: w(2) };
  }
  return null;
}

// ── The store ───────────────────────────────────────────────────────────────

interface OpRecord {
  hash: string;
  sender: string;
  cls: SafeOpClass;
  /** validAfter/validUntil 0: the owner's times arrive with the signature (rule 24). */
  op: SafeOperation;
  /** Without its signature. */
  unpacked: UnpackedUserOp;
  /** The keys that may sign it: the owners at sponsor time (the creator when undeployed). */
  owners: readonly string[];
  readBlock: number;
  paymaster: string;
  paymasterValidUntil: number;
  cost: bigint;
  answer: SponsorAnswer;
  keepUntilMs: number;
  /** The forward in flight or settled. Cleared after a failure that may not have reached the
   *  bundler (network, HTTP, rate limit), so a repeat forwards again (finding 6). */
  sent?: Promise<string>;
  /** Forwards made, at most {@link MAX_FORWARDS}. */
  forwards?: number;
  /** The bundler took it. Only an accepted op can be "never landed" or await a receipt. */
  accepted?: boolean;
  receipt?: { success: boolean; block: number };
  lastReceiptCheckMs?: number;
  swept?: boolean;
  slot: MonthSlot;
}

/**
 * The place one change takes in its account's month (`monthly-changes.ts`). The change may be signed for more than once
 * (rule 15), each time another op, and any one of them may be what lands: the place is given back only when every one
 * is past its window and not on the chain, so a bad connection uses up nobody's month.
 */
interface MonthSlot {
  kind: ChangeKind;
  atMs: number;
  signed: number;
  dead: number;
  givenBack: boolean;
}

interface OpKeyEntry {
  hash: string | null;
  atMs: number;
  calls: number;
  counted: boolean;
  slot?: MonthSlot;
}

/** Insertion-ordered, capped: the oldest goes first. */
class Capped<V> {
  readonly map = new Map<string, V>();
  constructor(private readonly max: number) {}
  get(k: string): V | undefined {
    return this.map.get(k);
  }
  set(k: string, v: V): void {
    this.map.delete(k);
    this.map.set(k, v);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
  delete(k: string): void {
    this.map.delete(k);
  }
  get size(): number {
    return this.map.size;
  }
}

// ── The policy ──────────────────────────────────────────────────────────────

export interface SafeSponsorDeps {
  chain: SafeGasChain;
  /** Null = not configured (dark): every sponsor is refused "unavailable", health is unknown. */
  bundler: SafeBundler | null;
  /**
   * A mounted, non-dev server (Fable 5a sign-off, change 3a): no bundler there is an outage
   * nobody is told about, so health is red, not unknown.
   */
  requireConfigured?: boolean;
  /** The unlock (`checkAttendeeGate`, `via: "disabled"` counted as locked). Throws = unknown. */
  isUnlocked(account: string): Promise<boolean>;
  /** `safeAccountUnlockedOnce`: WoCo paid for a change to this account while it was unlocked. */
  wasUnlocked(account: string): boolean;
  /** `noteSafeAccountSponsored`: false = the mark did not hold (rule 23). */
  noteSponsored(account: string, opts: { unlocked: boolean }): boolean;
  /** The month's paid changes per account (`liveMonthlyChanges` on a mounted server). */
  monthly: MonthlyChanges;
  pins: SafeCallPins;
  /** Env value; only LOWER than the shared cap counts (rule 20). */
  maxOpCostWei?: bigint;
  nowMs?: () => number;
}

const hexQ = (n: bigint) => `0x${n.toString(16)}`;
const keccakHex = (hex: string) => bytesToHex(keccak_256(hexToBytes(hex.slice(2))));

export class SafeSponsorPolicy {
  private readonly now: () => number;
  private readonly monthly: MonthlyChanges;
  readonly maxOpCostWei: bigint;

  private readonly ops = new Capped<OpRecord>(STORE_MAX);
  private readonly opKeys = new Capped<OpKeyEntry>(STORE_MAX);
  private readonly inFlight = new Set<string>();
  private readonly lockedInFlightIps = new Set<string>();
  private readonly perIp = new SlidingWindowLimiter([{ limit: SAFE_SPONSOR_LIMITS.perIpPerHour, windowMs: HOUR }]);
  private readonly accountBudget = new SlidingWindowLimiter([
    { limit: SAFE_SPONSOR_LIMITS.perAccountPerHour, windowMs: HOUR },
    { limit: SAFE_SPONSOR_LIMITS.perAccountPerDay, windowMs: DAY },
  ]);
  private readonly protectiveBudget = new SlidingWindowLimiter([
    { limit: SAFE_SPONSOR_LIMITS.perAccountPerHour, windowMs: HOUR },
    { limit: SAFE_SPONSOR_LIMITS.perAccountPerDay, windowMs: DAY },
  ]);
  private readonly lockedPerIp = new SlidingWindowLimiter([{ limit: SAFE_SPONSOR_LIMITS.lockedPerIpPerDay, windowMs: DAY }]);
  private readonly generalLane = new SlidingWindowLimiter([{ limit: SAFE_SPONSOR_LIMITS.generalLanePerMinute, windowMs: MINUTE }], 1);
  private readonly protectiveLane = new SlidingWindowLimiter([{ limit: SAFE_SPONSOR_LIMITS.protectiveLanePerMinute, windowMs: MINUTE }], 1);
  private readonly sendPerIp = new SlidingWindowLimiter([{ limit: SAFE_SPONSOR_LIMITS.sendPerIpPerHour, windowMs: HOUR }]);
  private readonly receiptPerIp = new SlidingWindowLimiter([{ limit: SAFE_SPONSOR_LIMITS.receiptPerIpPerMinute, windowMs: MINUTE }]);
  /** Accounts whose code was seen to be the pinned proxy (rule 8: positives cached; a proxy's code cannot change). */
  private readonly pinnedCode = new Capped<true>(STORE_MAX);
  private readonly signerSeen = new Map<string, number>();
  private feesCache: { at: number; fees: BundlerFees } | null = null;

  // Health (rule 10 answer): 24-hour counts, the last bundler error by kind, spend.
  private readonly stats = {
    sponsored: new RollingDayCount(),
    sent: new RollingDayCount(),
    landed: new RollingDayCount(),
    reverted: new RollingDayCount(),
    neverLanded: new RollingDayCount(),
    headStale: new RollingDayCount(),
    busyGeneral: new RollingDayCount(),
    busyProtective: new RollingDayCount(),
    lockedRefusedByNetwork: new RollingDayCount(),
    signerFailures: new RollingDayCount(),
    signerUnread: new RollingDayCount(),
    markFailures: new RollingDayCount(),
    answerRefused: new RollingDayCount(),
    overCap: new RollingDayCount(),
    spendWei: new RollingDayWei(),
  };
  private highestCostWei = 0n;
  private lastError: { kind: BundlerErrorKind; atMs: number } | null = null;
  /** Bundler failures (any kind but a simulation refusal) since the last sponsored op or accepted send. */
  private bundlerFailuresInARow = 0;
  /** The timer's chain checks failed since the last good one (its own streak: a good check clears only this). */
  private chainCheckFailuresInARow = 0;
  /** Sponsors refused over the cap since the last one under it. */
  private overCapInARow = 0;
  private probes: { paymasterCode: boolean | null; keyRingCode: boolean | null; depositWei: string | null; atMs: number | null } = {
    paymasterCode: null,
    keyRingCode: null,
    depositWei: null,
    atMs: null,
  };

  constructor(private readonly deps: SafeSponsorDeps) {
    this.now = deps.nowMs ?? Date.now;
    this.monthly = deps.monthly;
    const env = deps.maxOpCostWei;
    this.maxOpCostWei = env !== undefined && env > 0n && env < SAFE_MAX_OP_COST_WEI ? env : SAFE_MAX_OP_COST_WEI;
  }

  // ── sponsor ───────────────────────────────────────────────────────────────

  async sponsor(body: unknown, caller: SponsorCaller): Promise<SponsorAnswer> {
    const now = this.now();
    const nowSecs = Math.floor(now / 1000);
    const req = parseSponsorBody(body);
    const bundler = this.deps.bundler;
    if (!bundler) refuse("unavailable", "gas sponsorship is not switched on");
    const sender = req.sender;
    // Rule 4: the session's own account, and a key that signed its delegation.
    if (sender !== caller.parentAddress.toLowerCase()) refuse("not_your_account", "not the signed-in account");
    const signer = caller.delegationSigner?.toLowerCase() ?? "";
    if (!ADDRESS.test(signer)) refuse("not_your_account", "no key signed this session");
    if (!this.perIp.allow(caller.ip, now)) refuse("rate_limited", "too many requests from this network");
    if (req.validUntil <= nowSecs || req.validUntil > nowSecs + SAFE_OP_SEND_MAX_SECS) refuse("bad_request", "validUntil is outside the next five minutes");

    let calls: SafeAccountCall[];
    try {
      calls = decodeSafeAccountCall(sender, req.callData, this.deps.pins);
    } catch (e) {
      return refuse("not_payable", e instanceof Error ? e.message : "not a change WoCo builds");
    }
    const cls = safeOpClass(calls);

    // Rule 15: one op, counted once; a quick repeat gets the same answer, no new signature.
    const opKey = `${sender}:${req.nonce}:${keccakHex(req.callData)}`;
    // An entry lives 10 min from its last signature, not until a sweep: A and S re-encode to the same key,
    // so "start it again" cannot help, and after that the op is charged to the budget again (Fable 12-03).
    const raw = this.opKeys.get(opKey);
    const seen = raw && now - raw.atMs <= SAFE_SPONSOR_LIMITS.opKeyLifeMs ? raw : undefined;
    if (seen?.hash && now - seen.atMs < SAFE_SPONSOR_LIMITS.repeatWindowMs) {
      const rec = this.ops.get(seen.hash);
      if (rec && rec.owners.includes(signer) && rec.op.initCode === req.initCode) return rec.answer;
    }
    if (seen && seen.calls >= SAFE_SPONSOR_LIMITS.sponsorCallsPerOp) refuse("rate_limited", "this change was sponsored enough times: try again in a few minutes");

    // Rule 16: one sponsor per account at a time (the checks below are split by awaits).
    if (this.inFlight.has(sender)) refuse("in_flight", "a change for this account is already being prepared");
    this.inFlight.add(sender);
    let ipHeld = false;
    try {
      const state = await this.read(sender, nowSecs);
      const owners = await this.checkAccount(state, req, signer, cls);
      if (req.nonce !== state.nonce) refuse("stale", "the account moved on: read it again");

      // Rule 10.
      // The encode too: a ring move to the ring the account already has is refused by the encoder (Fable 12-03).
      let fits: boolean;
      try {
        fits = encodeSafeAccountCall(sender, replanSafeCalls(calls, owners, state.ring, this.deps.pins), this.deps.pins) === req.callData;
      } catch (e) {
        return refuse("stale", e instanceof Error ? e.message : "the change no longer fits the account");
      }
      if (!fits) refuse("stale", "the change no longer fits the account");

      // Owner 12-02: unlocked accounts only, but for the creator's one swap; and (owner 12-30) an account that was
      // unlocked before and has locked again: a key put on it, or taken off it, so its owner can get back in and the
      // lost key can go. A recovery's add looks like any other here, so any add is paid, within the month's limit.
      let unlocked: boolean;
      try {
        unlocked = await this.deps.isUnlocked(sender);
      } catch {
        return refuse("unavailable", "the account's unlock could not be checked");
      }
      if (!unlocked) {
        const swap = calls[0];
        const creatorSwap =
          calls.length === 1 &&
          swap?.fn === "swapOwner" &&
          safeAccountAddress(swap.oldOwner).toLowerCase() === sender &&
          owners.length === 1 &&
          owners[0] === swap.oldOwner;
        const gettingBackIn = (cls === "protective" || /^AR?$/.test(safeOpSequence(calls))) && this.deps.wasUnlocked(sender);
        if (!creatorSwap && !gettingBackIn) refuse("locked", "gas is paid once the account is unlocked");
        if (this.lockedInFlightIps.has(caller.ip)) refuse("in_flight", "a change from this network is already being prepared");
        if (!this.lockedPerIp.peek(caller.ip, now)) {
          this.stats.lockedRefusedByNetwork.record(now);
          refuse("rate_limited", "too many changes from this network today");
        }
        this.lockedInFlightIps.add(caller.ip);
        ipHeld = true;
      }

      // Rule 14: the account's budget, removals apart; charged once per op.
      const budget = cls === "protective" ? this.protectiveBudget : this.accountBudget;
      const counted = seen?.counted === true;
      const kind: ChangeKind = cls === "protective" ? "removal" : "add";
      const held = seen?.slot && !seen.slot.givenBack ? seen.slot : null;
      const until = held ? null : this.monthly.fullUntil(sender, kind, now);
      if (until !== null) refuse("monthly_limit", monthlyLimitMessage(kind, until));
      if (!counted && !budget.peek(sender, now)) refuse("rate_limited", "too many changes to this account: try again later");

      // Rule 18: the bundler-call lanes.
      const lane = cls === "protective" ? this.protectiveLane : this.generalLane;
      if (!lane.allow("lane", now)) {
        (cls === "protective" ? this.stats.busyProtective : this.stats.busyGeneral).record(now);
        refuse("busy", "busy: try again in a minute");
      }

      const fees = await this.fees(bundler!, now);
      const unpacked: UnpackedUserOp = {
        sender,
        nonce: hexQ(req.nonce),
        ...(req.initCode === "0x" ? {} : { factory: req.initCode.slice(0, 42), factoryData: `0x${req.initCode.slice(42)}` }),
        callData: req.callData,
        callGasLimit: "0x0",
        verificationGasLimit: "0x0",
        preVerificationGas: "0x0",
        maxFeePerGas: hexQ(fees.maxFeePerGas),
        maxPriorityFeePerGas: hexQ(fees.maxPriorityFeePerGas),
        signature: safeOpStubSignature(req.validUntil),
      };

      const entry: OpKeyEntry = seen ?? { hash: null, atMs: now, calls: 0, counted: false };
      entry.calls += 1;
      this.opKeys.set(opKey, entry);
      let sp;
      try {
        sp = await bundler!.sponsor(unpacked);
      } catch (e) {
        this.noteBundlerError(e);
        return refuse(bundlerRefusal(e), "the paymaster did not sponsor this change");
      }

      // Rules 20-22: Pimlico's answer, checked as the client will, then its signer.
      let pad: string;
      let pmUntil: number;
      try {
        pad = packPaymasterAndData(sp.paymaster, sp.paymasterVerificationGasLimit, sp.paymasterPostOpGasLimit, sp.paymasterData);
        pmUntil = parseSponsoredPaymasterAndData(pad, { nowSecs: Math.floor(this.now() / 1000) }).validUntil;
      } catch {
        this.stats.answerRefused.record(now);
        return refuse("unavailable", "the paymaster's answer was not one WoCo accepts");
      }
      const op: SafeOperation = {
        safe: sender,
        nonce: req.nonce,
        initCode: req.initCode,
        callData: req.callData,
        verificationGasLimit: sp.verificationGasLimit,
        callGasLimit: sp.callGasLimit,
        preVerificationGas: sp.preVerificationGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
        paymasterAndData: pad,
        validAfter: 0,
        validUntil: 0,
      };
      const cost = safeOpMaxCost(op);
      if (cost > this.highestCostWei) this.highestCostWei = cost;
      if (cost > this.maxOpCostWei) {
        this.stats.overCap.record(now);
        this.overCapInARow++;
        refuse("unavailable", "gas is too expensive right now: try again later");
      }
      this.overCapInARow = 0;
      const pmSigner = paymasterSignerOf(op, SAFE_ACCOUNT_CHAIN_ID);
      const signerOk = pmSigner ? await this.isPaymasterSigner(pad.slice(0, 42), pmSigner) : false;
      if (signerOk === "unread") {
        // Finding 7a (Fable 12-03): our RPC, not the paymaster's key. Refused, never paged on.
        this.stats.signerUnread.record(now);
        refuse("unavailable", "the paymaster's signers could not be read: try again shortly");
      }
      if (!signerOk) {
        this.stats.signerFailures.record(now);
        refuse("unavailable", "the paymaster's signature did not check out");
      }
      // Rule 23: the account is marked sponsored before anyone can use the answer.
      if (!this.deps.noteSponsored(sender, { unlocked })) {
        this.stats.markFailures.record(now);
        refuse("unavailable", "could not record the sponsorship");
      }

      const hash = entryPointUserOpHash(op, SAFE_ACCOUNT_CHAIN_ID);
      const answer: SponsorAnswer = {
        paymasterAndData: pad,
        gas: {
          verificationGasLimit: hexQ(op.verificationGasLimit),
          callGasLimit: hexQ(op.callGasLimit),
          preVerificationGas: hexQ(op.preVerificationGas),
          maxFeePerGas: hexQ(op.maxFeePerGas),
          maxPriorityFeePerGas: hexQ(op.maxPriorityFeePerGas),
        },
        userOpHash: hash,
      };
      const slot: MonthSlot = held ?? { kind, atMs: now, signed: 0, dead: 0, givenBack: false };
      if (!held) this.monthly.record(sender, kind, now);
      slot.signed += 1;
      entry.slot = slot;
      this.ops.set(hash, {
        hash,
        slot,
        sender,
        cls,
        op,
        unpacked: {
          ...unpacked,
          callGasLimit: answer.gas.callGasLimit,
          verificationGasLimit: answer.gas.verificationGasLimit,
          preVerificationGas: answer.gas.preVerificationGas,
          paymaster: sp.paymaster,
          paymasterVerificationGasLimit: hexQ(sp.paymasterVerificationGasLimit),
          paymasterPostOpGasLimit: hexQ(sp.paymasterPostOpGasLimit),
          paymasterData: sp.paymasterData,
          signature: "0x",
        },
        owners: [...owners],
        readBlock: state.block,
        paymaster: sp.paymaster,
        paymasterValidUntil: pmUntil,
        cost,
        answer,
        keepUntilMs: pmUntil * 1000 + RECORD_GRACE_MS,
      });
      entry.hash = hash;
      entry.atMs = now;
      if (!entry.counted) {
        budget.record(sender, now);
        if (!unlocked) this.lockedPerIp.record(caller.ip, now);
        entry.counted = true;
      }
      this.stats.sponsored.record(now);
      this.bundlerFailuresInARow = 0;
      // Finding 9: the paymaster is shared by all of Pimlico's customers, so the chain cannot be
      // filtered for our spend and the counts above die with the process: this line is the record.
      console.log(`[safe-gas] sponsored ${hash} sender=${sender} class=${cls} maxCostWei=${cost}`);
      return answer;
    } finally {
      this.inFlight.delete(sender);
      if (ipHeld) this.lockedInFlightIps.delete(caller.ip);
    }
  }

  /** Rule 7: the one read, from a head no more than two minutes off the server clock. */
  private async read(sender: string, nowSecs: number): Promise<SafeAccountState> {
    let state: SafeAccountState;
    try {
      state = await this.deps.chain.readState(sender);
    } catch (e) {
      if (e instanceof SafeShapeError) return refuse("not_payable", "not an account WoCo pays for");
      return refuse("unavailable", "the account could not be read");
    }
    if (state.chainId !== SAFE_ACCOUNT_CHAIN_ID) refuse("unavailable", "the account was read on another chain");
    if (Math.abs(state.timestamp - nowSecs) > SAFE_SPONSOR_LIMITS.headFreshnessSecs) {
      this.stats.headStale.record(this.now());
      refuse("unavailable", "the chain read is behind: try again shortly");
    }
    return state;
  }

  /** Rules 4, 5, 8, 9 and 13. Returns the keys that may sign: the owners, or the creator before deployment. */
  private async checkAccount(state: SafeAccountState, req: SponsorRequest, signer: string, cls: SafeOpClass): Promise<readonly string[]> {
    const sender = req.sender;
    if (!state.deployed) {
      // Rule 5: only the key that created the account deploys it, byte for byte.
      if (safeAccountAddress(signer).toLowerCase() !== sender || req.initCode !== safeInitCode(signer).toLowerCase()) {
        refuse("not_your_account", "only the key that created this account can set it up");
      }
      return [signer];
    }
    if (req.initCode !== "0x") refuse("stale", "the account is already set up");
    if (state.threshold !== 1) refuse("not_payable", "not an account WoCo pays for");
    const issues = safeAccountShapeIssues(state);
    if (issues.includes("fallback handler") || issues.includes("singleton") || !state.modules.includes(SAFE_4337_MODULE_ADDRESS)) {
      refuse("not_payable", "not an account WoCo pays for");
    }
    // Rule 8: the proxy's own code, and `masterCopy()` as the PROXY answers it.
    const known = this.pinnedCode.get(sender) === true;
    let proxy: { codeHash: string | null; masterCopy: string };
    try {
      proxy = await this.deps.chain.proxy(sender, state.block, !known);
    } catch {
      return refuse("unavailable", "the account could not be read");
    }
    if (!known) {
      if (proxy.codeHash !== SAFE_PROXY_RUNTIME_HASH) refuse("not_payable", "not an account WoCo pays for");
      this.pinnedCode.set(sender, true);
    }
    if (proxy.masterCopy !== SAFE_L2_SINGLETON_ADDRESS) refuse("not_payable", "not an account WoCo pays for");
    // Rule 9: an extra module or a guard leaves only removals paid.
    if ((issues.includes("modules") || issues.includes("guard")) && cls !== "protective") {
      refuse("not_payable", "this account has an extra module or guard: only removing keys is paid");
    }
    if (!state.owners.includes(signer)) refuse("not_your_account", "this session's key is not on the account");
    return state.owners;
  }

  private async fees(bundler: SafeBundler, now: number): Promise<BundlerFees> {
    if (this.feesCache && now - this.feesCache.at < FEES_CACHE_MS) return this.feesCache.fees;
    let fees: BundlerFees;
    try {
      fees = await bundler.fees();
    } catch (e) {
      this.noteBundlerError(e);
      return refuse("unavailable", "gas prices could not be read");
    }
    if (fees.maxPriorityFeePerGas > fees.maxFeePerGas || fees.maxFeePerGas === 0n) {
      this.noteBundlerError(new BundlerError("fees out of order", "shape"));
      return refuse("unavailable", "gas prices could not be read");
    }
    this.feesCache = { at: now, fees };
    return fees;
  }

  /** True only on a read that lists it; "unread" when `signers()` could not be read (never cached). */
  private async isPaymasterSigner(paymaster: string, signer: string): Promise<boolean | "unread"> {
    const key = `${paymaster}:${signer}`;
    const at = this.signerSeen.get(key);
    if (at !== undefined && this.now() - at < SIGNER_CACHE_MS) return true;
    let ok: boolean;
    try {
      ok = await this.deps.chain.isPaymasterSigner(paymaster, signer);
    } catch {
      return "unread";
    }
    if (ok) {
      if (this.signerSeen.size > 64) this.signerSeen.clear();
      this.signerSeen.set(key, this.now());
    }
    return ok;
  }

  private noteBundlerError(e: unknown, streak: "ops" | "chainCheck" = "ops"): void {
    const kind: BundlerErrorKind = e instanceof BundlerError ? e.kind : "network";
    this.lastError = { kind, atMs: this.now() };
    // Finding 7b: a revoked or mistyped key fails every call without any kind that pages alone.
    // A simulation refusal is the op's own result: it neither counts nor clears.
    if (kind === "rejected") return;
    if (streak === "ops") this.bundlerFailuresInARow++;
    else this.chainCheckFailuresInARow++;
  }

  // ── send (rules 24-25) ────────────────────────────────────────────────────

  async send(body: unknown, ip: string): Promise<{ userOpHash: string }> {
    const now = this.now();
    const nowSecs = Math.floor(now / 1000);
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const hash = typeof b.userOpHash === "string" ? b.userOpHash.toLowerCase() : "";
    if (!HASH.test(hash)) refuse("bad_request", "userOpHash is not a hash");
    if (!this.sendPerIp.allow(ip, now)) refuse("rate_limited", "too many requests from this network");
    const rec = this.ops.get(hash);
    if (!rec || rec.keepUntilMs < now) refuse("unknown_op", "not a change this server prepared");
    const bundler = this.deps.bundler;
    if (!bundler) refuse("unavailable", "gas sponsorship is not switched on");
    let split: ReturnType<typeof splitSafeOpSignature>;
    try {
      split = splitSafeOpSignature(b.signature);
    } catch {
      return refuse("bad_request", "the signature is not one owner's");
    }
    if (split.validAfter !== 0) refuse("bad_request", "the op must be valid from now");
    if (split.validUntil <= nowSecs || split.validUntil > nowSecs + SAFE_OP_SEND_MAX_SECS) refuse("bad_request", "the op's expiry is outside the next five minutes");
    const signed = { ...rec!.op, validUntil: split.validUntil };
    const who = recoverSafeOpSigner(signed, SAFE_ACCOUNT_CHAIN_ID, split.ownerSignature);
    if (!who || !rec!.owners.includes(who)) refuse("not_your_account", "not signed by a key on the account");

    // Past the paymaster's window it can only fail upstream (AA32): ask for a fresh one (Fable 12-03).
    if (!rec!.sent && rec!.paymasterValidUntil <= nowSecs) refuse("stale", "the sponsorship expired: prepare the change again");

    // Rule 25: a repeat gets the forward's outcome with no upstream call - except after a failure
    // that may never have reached the bundler, which a repeat forwards again, three forwards in
    // all (finding 6, Fable 12-03). A re-forward of an op that did arrive is answered by the
    // bundler itself ("known" while it waits, read as accepted; AA25 once it landed, "stale"),
    // never paid twice: one nonce. The third failure stays in `sent`, so later repeats get it
    // with no upstream call.
    if (!rec!.sent) {
      const r = rec!;
      const signature = (b.signature as string).toLowerCase();
      r.forwards = (r.forwards ?? 0) + 1;
      const sent = bundler!.send({ ...r.unpacked, signature }).then(
        (h) => {
          if (h !== r.hash) throw new BundlerError("the bundler named another op", "shape");
          return h;
        },
        // It already holds the op (MEASURED 12-05: a repeat whose first answer was lost): taken.
        (e) => {
          if (e instanceof BundlerError && e.kind === "known") return r.hash;
          throw e;
        },
      );
      r.sent = sent;
      // Attached before any caller awaits `sent`, so the state is settled when they resume.
      sent.then(
        () => {
          r.accepted = true;
          this.bundlerFailuresInARow = 0;
          this.stats.sent.record(this.now());
        },
        (e) => {
          this.noteBundlerError(e);
          const retry = e instanceof BundlerError && RETRYABLE_SEND.has(e.kind) && (r.forwards ?? 0) < MAX_FORWARDS;
          if (retry && r.sent === sent) r.sent = undefined;
        },
      );
    }
    try {
      await rec!.sent;
    } catch (e) {
      return refuse(bundlerRefusal(e), "the bundler did not take the op");
    }
    return { userOpHash: rec!.hash };
  }

  // ── receipt (rules 26-28) ─────────────────────────────────────────────────

  async receipt(hashParam: unknown, ip: string): Promise<{ success: boolean; block: number } | null> {
    const now = this.now();
    const hash = typeof hashParam === "string" ? hashParam.toLowerCase() : "";
    if (!HASH.test(hash)) refuse("bad_request", "not a hash");
    if (!this.receiptPerIp.allow(ip, now)) refuse("rate_limited", "too many requests from this network");
    const rec = this.ops.get(hash);
    if (!rec) return null;
    if (rec.receipt) return rec.receipt;
    if (rec.lastReceiptCheckMs !== undefined && now - rec.lastReceiptCheckMs < RECEIPT_RECHECK_MS) return null;
    rec.lastReceiptCheckMs = now;
    return this.lookUp(rec, now);
  }

  private async lookUp(rec: OpRecord, now: number): Promise<{ success: boolean; block: number } | null> {
    let logs: unknown;
    try {
      logs = await this.deps.chain.userOpLogs(rec.hash, rec.readBlock);
    } catch {
      return refuse("unavailable", "the chain could not be read");
    }
    const found = matchUserOpEvent(logs, { userOpHash: rec.hash, sender: rec.sender, paymaster: rec.paymaster, nonce: rec.op.nonce, fromBlock: rec.readBlock });
    if (!found) return null;
    rec.receipt = { success: found.success, block: found.block };
    (found.success ? this.stats.landed : this.stats.reverted).record(now);
    this.stats.spendWei.record(found.actualGasCost, now);
    // Finding 9: with the sponsor line, the bill's only durable record.
    console.log(`[safe-gas] landed ${rec.hash} block=${found.block} success=${found.success} actualGasCostWei=${found.actualGasCost}`);
    return rec.receipt;
  }

  /**
   * Once a paymaster window has passed, an op can no longer land: look once more for a sent op
   * with no receipt (counted never-landed when there is none), and drop records past their grace.
   * One never sent through us is looked for too: its answer could have gone to any bundler, and only
   * an op known not to be on the chain gives its place in the month back.
   */
  async sweep(): Promise<void> {
    const now = this.now();
    const nowSecs = Math.floor(now / 1000);
    for (const [hash, rec] of [...this.ops.map]) {
      if (!rec.swept && rec.paymasterValidUntil < nowSecs) {
        rec.swept = true;
        // Any op may have landed (an unanswered forward too), so look once; only one the bundler
        // ACCEPTED and that is not there is "never landed" (finding 6: a refusal is not).
        if (!rec.receipt) {
          const found = await this.lookUp(rec, now).catch(() => "unread" as const);
          if (found === null) this.notOnChain(rec, now);
          if ((found === null || found === "unread") && rec.accepted) this.stats.neverLanded.record(now);
        }
      }
      if (rec.keepUntilMs < now) this.ops.delete(hash);
    }
    this.monthly.retryUnsaved(now);
    for (const [k, e] of [...this.opKeys.map]) if (now - e.atMs > HOUR + RECORD_GRACE_MS) this.opKeys.delete(k);
  }

  private notOnChain(rec: OpRecord, now: number): void {
    const slot = rec.slot;
    slot.dead += 1;
    if (slot.givenBack || slot.dead < slot.signed) return;
    slot.givenBack = true;
    this.monthly.giveBack(rec.sender, slot.kind, slot.atMs, now);
  }

  /**
   * At mount and on a timer (Fable 12-03 4c): the bundler serves our chain. NEVER a boot refusal,
   * since card sales do not need Base sponsorship: a wrong chain is `lastError` "chain" (red), and
   * an unreachable bundler counts like any other failure. Dark (no bundler): nothing to check.
   */
  async checkBundlerChain(): Promise<void> {
    if (!this.deps.bundler) return;
    // Fable 5a sign-off, change 2: a real call every time, and a streak of its own that a good
    // check clears. The ops streak is left alone both ways: a good eth_chainId says nothing of a
    // dead policy id, which fails only at pm_sponsorUserOperation.
    try {
      await this.deps.bundler.checkChain(true);
      this.chainCheckFailuresInARow = 0;
    } catch (e) {
      this.noteBundlerError(e, "chainCheck");
    }
  }

  /** Hourly while mounted: the paymaster's and the key ring's code against their pins, the paymaster's EntryPoint deposit. */
  async probe(pins: { paymaster: string; paymasterCodeHash: string; keyRing: string; keyRingCodeHash: string }): Promise<void> {
    const chain = this.deps.chain;
    const [pm, kr, dep] = await Promise.all([
      chain.codeHash(pins.paymaster).then((h) => h === pins.paymasterCodeHash, () => null),
      chain.codeHash(pins.keyRing).then((h) => h === pins.keyRingCodeHash, () => null),
      chain.entryPointDeposit(pins.paymaster).then((d) => d.toString(), () => null),
    ]);
    this.probes = { paymasterCode: pm, keyRingCode: kr, depositWei: dep, atMs: this.now() };
  }

  // ── health ────────────────────────────────────────────────────────────────

  /**
   * `ok`: null while not configured (dark: never pages) - false instead when `requireConfigured` -
   * else false on a balance, chain or
   * Pimlico rate-limit refusal in the last 15 min (Fable 12-02 answer 10: Pimlico's own limit
   * refusing pages), a signer (recovered nobody, or not listed) or mark failure in the last 24
   * hours, a code-hash probe mismatch, five timer chain checks failed in a row (cleared by a good
   * one), five bundler failures in a row since the last sponsored op
   * (a dead key pages; finding 7b), or the last five sponsors all over the cap (a fee spike is an
   * outage for everyone; 7c). An unread signer list does not page (7a).
   */
  health(): Record<string, unknown> {
    const now = this.now();
    const s = this.stats;
    const configured = this.deps.bundler !== null;
    const recentError = this.lastError && now - this.lastError.atMs < 15 * MINUTE ? this.lastError.kind : null;
    let pending = 0;
    let awaiting = 0;
    for (const rec of this.ops.map.values()) {
      if (!rec.sent && rec.paymasterValidUntil * 1000 > now) pending++;
      else if (rec.accepted && !rec.receipt && !rec.swept) awaiting++;
    }
    const monthly = this.monthly.health();
    const red =
      recentError === "balance" ||
      recentError === "chain" ||
      recentError === "rate-limited" ||
      s.signerFailures.count(now) > 0 ||
      s.markFailures.count(now) > 0 ||
      this.probes.paymasterCode === false ||
      this.probes.keyRingCode === false ||
      this.bundlerFailuresInARow >= IN_A_ROW_PAGES ||
      this.chainCheckFailuresInARow >= IN_A_ROW_PAGES ||
      this.overCapInARow >= IN_A_ROW_PAGES ||
      !monthly.ok;
    return {
      ok: configured ? !red : this.deps.requireConfigured ? false : null,
      monthly,
      ...(!configured && this.deps.requireConfigured
        ? { reason: "no usable PIMLICO_API_KEY: every sponsored change is refused" }
        : {}),
      configured,
      lastError: this.lastError ? { kind: this.lastError.kind, at: new Date(this.lastError.atMs).toISOString() } : null,
      sponsored24h: s.sponsored.count(now),
      sent24h: s.sent.count(now),
      landed24h: s.landed.count(now),
      reverted24h: s.reverted.count(now),
      neverLanded24h: s.neverLanded.count(now),
      spendWei24h: s.spendWei.sum(now).toString(),
      highestCostWei: this.highestCostWei.toString(),
      capWei: this.maxOpCostWei.toString(),
      highestCostPctOfCap: Number((this.highestCostWei * 1000n) / this.maxOpCostWei) / 10,
      overCap24h: s.overCap.count(now),
      overCapInARow: this.overCapInARow,
      bundlerFailuresInARow: this.bundlerFailuresInARow,
      chainCheckFailuresInARow: this.chainCheckFailuresInARow,
      inFlight: { preparing: this.inFlight.size, sponsoredNotSent: pending, sentAwaitingReceipt: awaiting },
      headStale24h: s.headStale.count(now),
      busy24h: { general: s.busyGeneral.count(now), protective: s.busyProtective.count(now) },
      lockedRefusedByNetwork24h: s.lockedRefusedByNetwork.count(now),
      signerFailures24h: s.signerFailures.count(now),
      signerUnread24h: s.signerUnread.count(now),
      markFailures24h: s.markFailures.count(now),
      answersRefused24h: s.answerRefused.count(now),
      probes: {
        paymasterCode: this.probes.paymasterCode,
        keyRingCode: this.probes.keyRingCode,
        depositWei: this.probes.depositWei,
        at: this.probes.atMs ? new Date(this.probes.atMs).toISOString() : null,
      },
    };
  }
}
