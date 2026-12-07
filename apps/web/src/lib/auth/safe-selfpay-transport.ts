/**
 * The `SafeOpTransport` for an account that pays for its own change in its own ETH on Base, through
 * public ERC-4337 bundlers the person chose (Phase 4c; design = woco-ops
 * `phase4c-safe-selfpay-fable-20261203.md`, rules 3-14). No WoCo server is on this path: it is how
 * a person changes their own account when WoCo will not pay, or is down, or is gone.
 *
 * DARK: nothing builds a live account env with it until the Phase 5 reset.
 *
 * GATE before it is switched on (Fable 5b4b-2 consult Q6): device records re-synced after a self-paid owner change,
 * for owners with no active record (base-safe-move-plan, self-pay list). Until then every owner change is sponsored and
 * writes its record before its op, so no WoCo path leaves the record store behind the chain.
 *
 * A bundler is untrusted. Before signing it only returns numbers, and those are bounded:
 * - the fee comes from the client's OWN chain read (`rpcUrl`): max fee = 2 x base fee + tip, the tip
 *   at most min(2 x the RPC's tip, the base fee); a bundler's quote may only RAISE the tip within
 *   that ceiling (its floor), never set the max fee;
 * - every listed bundler estimates the op at those fees; each limit is the MAX of their answers
 *   (preVerificationGas + 10%), within the shared ceilings - one under-estimating bundler cannot
 *   make the op revert, and the one signed op is acceptable to every bundler that answered, so it
 *   can be handed to the next unchanged.
 * After signing it can only include the op, hold it, or refuse it. It is handed to ONE bundler at a
 * time (never broadcast), to the next on a refusal, and again 30 s after an accept the chain does
 * not show yet. Whether it landed comes from the client's own `eth_getLogs` and the pipeline's
 * read-back, never from a bundler's receipt.
 *
 * Every endpoint URL may carry a key: it never appears in an error, a thrown value or a console
 * line. Errors name "service N" or "chain" and a fixed kind; a bundler's own error text is kept for
 * the console only, cut and cleaned, and is never shown to the person.
 */

import { encodeAggregate3, decodeAggregate3, MULTICALL3_ADDRESS, uintAt } from "@woco/shared/chain/multicall";
import { SELF_PAY_CEILINGS } from "@woco/shared/safe/selfpay";
import { entryPointUserOpHash, safeOpStubSignature, type SafeOperation } from "@woco/shared/safe/safe-op";
import { ENTRY_POINT_V07_ADDRESS, SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import {
  SAFE_EXPIRY_MARGIN_SECS,
  SafeOpRefusedError,
  SafeReadError,
  type SafeGas,
  type SafeReceipt,
  type SafeSelfPayFunds,
  type SelfPaySafeOpTransport,
} from "./safe-account.js";
import type { SafeBundler } from "./safe-bundlers.js";
import { SELF_PAY_FEES_HIGH, SELF_PAY_UNREACHABLE } from "./safe-selfpay-copy.js";

// ── Numbers ─────────────────────────────────────────────────────────────────

export const SELF_PAY_RPC_TIMEOUT_MS = 8_000;
export const SELF_PAY_RPC_MAX_BYTES = 64 * 1024;
/** A held op is handed to the next bundler after this (rule 12). */
export const SELF_PAY_HEDGE_AFTER_MS = 30_000;
/** No hand-over this close to the op's end, by the chain's clock (rule 12). */
export const SELF_PAY_HEDGE_STOP_SECS = 20;
/** Blocks per `eth_getLogs` (the tightest public Base RPC measured takes 50). */
export const SELF_PAY_LOG_CHUNK = 50;
/** The most blocks a receipt is looked for past the plan read: a hard stop, the op's end the real one. */
export const SELF_PAY_LOG_MAX_BLOCKS = 2_000;
/** Blocks re-read each poll, for a reorg of the newest. */
const RESCAN_BLOCKS = 4;
/** The balance an estimate is asked with (a state override), so an unfunded account still gets one. */
const ESTIMATE_BALANCE = 10n ** 20n;
const OP_DEAD_MESSAGE = "That change didn't go through - nothing was changed. Try again.";

/** keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"). */
export const USER_OPERATION_EVENT_TOPIC = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const EP = ENTRY_POINT_V07_ADDRESS.toLowerCase();
const ZERO_WORD = `0x${"0".repeat(64)}`;
const SEL = { getBlockNumber: "42cbb15c", getCurrentBlockTimestamp: "0f28c97d", getEthBalance: "4d2301cc", balanceOf: "70a08231", getNonce: "35567e1a" } as const;

const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,31})$/;
const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;

// ── One bounded JSON-RPC call ───────────────────────────────────────────────

export type SelfPayRpcKind = "network" | "timeout" | "http" | "rate-limited" | "oversize" | "not-json" | "bad-answer" | "rpc";

/** A call that did not give a usable answer. Its message names only who and what, never a URL or a service's text. */
export class SelfPayRpcError extends Error {
  constructor(
    readonly who: string,
    readonly method: string,
    readonly kind: SelfPayRpcKind,
    readonly code?: number,
  ) {
    super(`${who} ${method}: ${kind}${code === undefined ? "" : ` ${code}`}`);
    this.name = "SelfPayRpcError";
  }
}

interface RpcOptions {
  doFetch: typeof fetch;
  timeoutMs: number;
  maxBytes: number;
}

let rpcId = 0;

/**
 * What of a service's refusal reaches the console (4c note e): its JSON-RPC code and an EntryPoint
 * code (AAnn) if its text names one - never the text itself, which may echo a key in the URL.
 */
function consoleCodes(code: number | undefined, message: string): string {
  const aa = /\bAA\d\d\b/.exec(message);
  return [code === undefined ? "no code" : String(code), ...(aa ? [aa[0]] : [])].join(" ");
}

async function readCapped(resp: Response, maxBytes: number): Promise<string | null> {
  if (Number(resp.headers.get("content-length") ?? 0) > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * POST one JSON-RPC 2.0 call to `url` (rule 3): only `content-type`, no redirect, no credentials,
 * no referrer, no cache, a timeout, a body cap read as a stream, the answer's id checked.
 */
export async function selfPayRpc(who: string, url: string, method: string, params: unknown[], o: RpcOptions): Promise<unknown> {
  const id = ++rpcId;
  let resp: Response;
  try {
    resp = await o.doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: AbortSignal.timeout(o.timeoutMs),
    });
  } catch (e) {
    throw new SelfPayRpcError(who, method, (e as Error)?.name === "TimeoutError" ? "timeout" : "network");
  }
  let text: string | null;
  try {
    text = await readCapped(resp, o.maxBytes);
  } catch (e) {
    throw new SelfPayRpcError(who, method, (e as Error)?.name === "TimeoutError" ? "timeout" : "network");
  }
  if (text === null) throw new SelfPayRpcError(who, method, "oversize");
  if (resp.status === 429) throw new SelfPayRpcError(who, method, "rate-limited", 429);
  if (!resp.ok) throw new SelfPayRpcError(who, method, "http", resp.status);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new SelfPayRpcError(who, method, "not-json");
  }
  const r = body as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
  if (!r || typeof r !== "object" || Array.isArray(r) || r.id !== id) throw new SelfPayRpcError(who, method, "bad-answer");
  if (r.error !== undefined && r.error !== null) {
    const code = typeof r.error === "object" && typeof r.error.code === "number" ? r.error.code : undefined;
    const msg = typeof r.error === "object" && typeof r.error.message === "string" ? r.error.message : "";
    console.warn(`[safe self-pay] ${who} ${method} refused: ${consoleCodes(code, msg)}`);
    throw new SelfPayRpcError(who, method, "rpc", code);
  }
  if (!("result" in r)) throw new SelfPayRpcError(who, method, "bad-answer");
  return r.result;
}

function quantity(v: unknown, who: string, what: string): bigint {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (!QUANTITY.test(s)) throw new SelfPayRpcError(who, what, "bad-answer");
  return BigInt(s);
}

const hexQ = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
const word = (hex: string) => hex.slice(2).toLowerCase().padStart(64, "0");

// ── Fees (rule 6, Q2) ───────────────────────────────────────────────────────

export interface SelfPayFeeQuote {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * The op's fees from the client's own read, and which bundlers' quotes allow them.
 * own tip = the RPC's tip (missing or 0: base / 4); ceiling = min(2 x own, base), so the tip is
 * never above the base fee and 3 x tip <= max fee; tip = min(ceiling, max(own x 3/2, every quote's tip within the ceiling)); max fee =
 * 2 x base + tip. A quote with a max fee above ours, or a tip above the ceiling, rules its bundler
 * out for this op; a missing quote rules nothing out.
 */
export function selfPayFees(baseFee: bigint, rpcTip: bigint | null, quotes: readonly (SelfPayFeeQuote | null)[]): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; usable: boolean[] } {
  if (typeof baseFee !== "bigint" || baseFee <= 0n) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "the chain gave no base fee");
  const own = rpcTip === null || rpcTip <= 0n ? baseFee / 4n : rpcTip;
  const ceiling = 2n * own < baseFee ? 2n * own : baseFee;
  let tip = (own * 3n) / 2n;
  for (const q of quotes) if (q && q.maxPriorityFeePerGas <= ceiling && q.maxPriorityFeePerGas > tip) tip = q.maxPriorityFeePerGas;
  if (tip > ceiling) tip = ceiling;
  const maxFeePerGas = 2n * baseFee + tip;
  return {
    maxFeePerGas,
    maxPriorityFeePerGas: tip,
    usable: quotes.map((q) => q === null || (q.maxFeePerGas <= maxFeePerGas && q.maxPriorityFeePerGas <= ceiling)),
  };
}

// ── The op as a bundler takes it ────────────────────────────────────────────

/** A v0.7 bundler's unpacked op. Never any paymaster field: this transport has none. */
export function selfPayRpcOp(op: SafeOperation, signature: string): Record<string, string> {
  return {
    sender: op.safe,
    nonce: hexQ(op.nonce),
    ...(op.initCode === "0x" ? {} : { factory: op.initCode.slice(0, 42), factoryData: `0x${op.initCode.slice(42)}` }),
    callData: op.callData,
    callGasLimit: hexQ(op.callGasLimit),
    verificationGasLimit: hexQ(op.verificationGasLimit),
    preVerificationGas: hexQ(op.preVerificationGas),
    maxFeePerGas: hexQ(op.maxFeePerGas),
    maxPriorityFeePerGas: hexQ(op.maxPriorityFeePerGas),
    signature,
  };
}

interface Estimate {
  vgl: bigint;
  cgl: bigint;
  pvg: bigint;
}

/**
 * A bundler's estimate (rule 7): "over" when a number breaks a ceiling or it names paymaster gas,
 * null when it is not an answer.
 */
export function readEstimate(raw: unknown, who: string, deploys: boolean): Estimate | "over" | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  let e: Estimate;
  try {
    e = { vgl: quantity(r.verificationGasLimit, who, "vgl"), cgl: quantity(r.callGasLimit, who, "cgl"), pvg: quantity(r.preVerificationGas, who, "pvg") };
    for (const pm of ["paymasterVerificationGasLimit", "paymasterPostOpGasLimit"]) {
      if (r[pm] !== undefined && r[pm] !== null && quantity(r[pm], who, pm) !== 0n) return "over";
    }
  } catch {
    return null;
  }
  const C = SELF_PAY_CEILINGS;
  if (e.vgl <= 0n || e.cgl <= 0n || e.pvg <= 0n) return null;
  if (e.vgl > (deploys ? C.verificationGasFirstOp : C.verificationGasDeployed) || e.cgl > C.callGas || e.pvg > C.preVerificationGas) return "over";
  return e;
}

// ── The receipt, from the client's own logs (rule 13) ───────────────────────

export interface UserOpLogWant {
  userOpHash: string;
  sender: string;
  nonce: bigint;
  fromBlock: number;
  toBlock: number;
}

/**
 * The op's `UserOperationEvent`, or null: from the EntryPoint, this hash, this sender, NO
 * paymaster, this nonce, a success word of 0 or 1, not removed, in the block range asked for.
 */
export function matchUserOpLog(log: unknown, want: UserOpLogWant): SafeReceipt | null {
  if (!log || typeof log !== "object") return null;
  const l = log as { address?: unknown; topics?: unknown; data?: unknown; blockNumber?: unknown; removed?: unknown };
  if (l.removed === true) return null;
  if (typeof l.address !== "string" || l.address.toLowerCase() !== EP) return null;
  if (!Array.isArray(l.topics) || l.topics.length !== 4 || !l.topics.every((t) => typeof t === "string")) return null;
  const t = (l.topics as string[]).map((x) => x.toLowerCase());
  if (t[0] !== USER_OPERATION_EVENT_TOPIC || t[1] !== want.userOpHash.toLowerCase() || t[2] !== `0x${word(want.sender)}` || t[3] !== ZERO_WORD) return null;
  const data = typeof l.data === "string" ? l.data.toLowerCase() : "";
  if (!/^0x[0-9a-f]{256}$/.test(data)) return null;
  const w = (i: number) => BigInt(`0x${data.slice(2 + i * 64, 2 + (i + 1) * 64)}`);
  if (w(0) !== want.nonce) return null;
  const ok = w(1);
  if (ok !== 0n && ok !== 1n) return null;
  const bn = typeof l.blockNumber === "string" ? l.blockNumber.toLowerCase() : "";
  if (!/^0x(?:0|[1-9a-f][0-9a-f]{0,12})$/.test(bn)) return null;
  const block = Number(bn);
  if (!Number.isSafeInteger(block) || block < want.fromBlock || block > want.toBlock) return null;
  return { success: ok === 1n, block, actualGasCost: w(2) };
}

// ── The funds read (rule 9, Q4) ─────────────────────────────────────────────

/** The account's ETH and its EntryPoint deposit, with the block, in ONE Multicall3 call at latest. */
export function selfPayFundsReader(rpcUrl: string, opts: Partial<RpcOptions> = {}): (account: string) => Promise<SafeSelfPayFunds> {
  const o: RpcOptions = { doFetch: opts.doFetch ?? fetch, timeoutMs: opts.timeoutMs ?? SELF_PAY_RPC_TIMEOUT_MS, maxBytes: opts.maxBytes ?? SELF_PAY_RPC_MAX_BYTES };
  return async (account) => {
    const a = account.toLowerCase();
    if (!ADDRESS.test(a)) throw new Error("funds: not an address");
    const data = encodeAggregate3([
      { target: MULTICALL3_ADDRESS, data: `0x${SEL.getBlockNumber}` },
      { target: MULTICALL3_ADDRESS, data: `0x${SEL.getEthBalance}${word(a)}` },
      { target: EP, data: `0x${SEL.balanceOf}${word(a)}` },
    ]);
    const hex = await selfPayRpc("chain", rpcUrl, "eth_call", [{ to: MULTICALL3_ADDRESS, data }, "latest"], o);
    if (typeof hex !== "string") throw new SelfPayRpcError("chain", "eth_call", "bad-answer");
    const [b, bal, dep] = decodeAggregate3(hex, [32, 32, 32]);
    if (!b || !bal || !dep) throw new SelfPayRpcError("chain", "eth_call", "bad-answer");
    const block = uintAt(b, 0);
    if (block <= 0n || block > BigInt(Number.MAX_SAFE_INTEGER)) throw new SelfPayRpcError("chain", "eth_call", "bad-answer");
    return { block: Number(block), balanceWei: uintAt(bal, 0), depositWei: uintAt(dep, 0) };
  };
}

// ── The transport ───────────────────────────────────────────────────────────

export interface SelfPayTransportOptions {
  /** In the person's order; at most the list rule's 5. */
  bundlers: readonly SafeBundler[];
  /** The client's own Base RPC: fees, the head (block, time, nonce) and logs. Never a bundler. */
  rpcUrl: string;
  doFetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
  pollMs?: number;
  hedgeAfterMs?: number;
  logChunk?: number;
}

interface Endpoint {
  url: string;
  /** "service N": the only name an error or a console line gives it. */
  who: string;
}

interface SentRecord {
  op: SafeOperation;
  signature: string;
  hash: string;
  order: Endpoint[];
  tried: Set<number>;
  /** When the last accept was, device ms; null = none accepted it yet. */
  lastAcceptMs: number | null;
}

/** Estimated ops whose service order is kept until they are sent. */
export const SELF_PAY_PLANS_KEPT = 8;

const planKey = (op: SafeOperation) => `${op.safe.toLowerCase()}:${op.nonce}:${op.initCode.toLowerCase()}:${op.callData.toLowerCase()}:${op.validUntil}`;

export function selfPaySafeOpTransport(opts: SelfPayTransportOptions): SelfPaySafeOpTransport {
  const o: RpcOptions = { doFetch: opts.doFetch ?? fetch, timeoutMs: opts.timeoutMs ?? SELF_PAY_RPC_TIMEOUT_MS, maxBytes: opts.maxBytes ?? SELF_PAY_RPC_MAX_BYTES };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const nowMs = opts.nowMs ?? (() => Date.now());
  const pollMs = opts.pollMs ?? 2_000;
  const hedgeAfterMs = opts.hedgeAfterMs ?? SELF_PAY_HEDGE_AFTER_MS;
  const chunk = Math.max(1, Math.min(opts.logChunk ?? SELF_PAY_LOG_CHUNK, 1_000));
  const endpoints: Endpoint[] = opts.bundlers.slice(0, 5).map((b, i) => ({ url: b.url, who: `service ${i + 1}` }));
  const chain = (method: string, params: unknown[]) => selfPayRpc("chain", opts.rpcUrl, method, params, o);
  const call = (e: Endpoint, method: string, params: unknown[]) => selfPayRpc(e.who, e.url, method, params, o);

  // Rule 5: Base or nothing, asked once per bundler for this transport's life (a wrong chain is
  // remembered; a failed ask is asked again next op).
  const chainOk = new Map<string, boolean>();
  const noQuote = new Set<string>();
  async function onBase(e: Endpoint): Promise<boolean> {
    const known = chainOk.get(e.url);
    if (known !== undefined) return known;
    try {
      const ok = quantity(await call(e, "eth_chainId", []), e.who, "eth_chainId") === BigInt(SAFE_ACCOUNT_CHAIN_ID);
      chainOk.set(e.url, ok);
      return ok;
    } catch {
      return false;
    }
  }

  async function quote(e: Endpoint): Promise<SelfPayFeeQuote | null> {
    if (noQuote.has(e.url)) return null;
    try {
      const r = (await call(e, "pimlico_getUserOperationGasPrice", [])) as { standard?: Record<string, unknown> } | null;
      const s = r && typeof r === "object" ? r.standard : undefined;
      if (!s || typeof s !== "object") return null;
      return { maxFeePerGas: quantity(s.maxFeePerGas, e.who, "quote"), maxPriorityFeePerGas: quantity(s.maxPriorityFeePerGas, e.who, "quote") };
    } catch (err) {
      if (err instanceof SelfPayRpcError && err.kind === "rpc") noQuote.add(e.url);
      return null;
    }
  }

  /**
   * The latest block's base fee, from `eth_feeHistory`: a few bytes, never a whole block (a busy
   * block's transaction hashes can pass the body cap). Not Multicall3's getBasefee: inside an
   * eth_call with no gas price, geth reports a base fee of 0.
   */
  async function baseFee(): Promise<bigint> {
    const r = (await chain("eth_feeHistory", ["0x1", "latest", []])) as { baseFeePerGas?: unknown } | null;
    const fees = r && typeof r === "object" ? r.baseFeePerGas : undefined;
    if (!Array.isArray(fees) || fees.length === 0) throw new SelfPayRpcError("chain", "eth_feeHistory", "bad-answer");
    return quantity(fees[0], "chain", "baseFeePerGas");
  }

  interface Head {
    number: number;
    timestamp: number;
    /** The op's EntryPoint nonce at that same block. */
    nonce: bigint;
    /** Device ms when the read was asked for. */
    askedAtMs: number;
  }

  /** The receipt loop's view, in ONE Multicall3 call at one block: its number and time, and the account's nonce. */
  async function head(sender: string): Promise<Head> {
    const askedAtMs = nowMs();
    const data = encodeAggregate3([
      { target: MULTICALL3_ADDRESS, data: `0x${SEL.getBlockNumber}` },
      { target: MULTICALL3_ADDRESS, data: `0x${SEL.getCurrentBlockTimestamp}` },
      { target: EP, data: `0x${SEL.getNonce}${word(sender)}${"0".repeat(64)}` },
    ]);
    const hex = await chain("eth_call", [{ to: MULTICALL3_ADDRESS, data }, "latest"]);
    if (typeof hex !== "string") throw new SelfPayRpcError("chain", "eth_call", "bad-answer");
    const [b, t, n] = decodeAggregate3(hex, [32, 32, 32]);
    if (!b || !t || !n) throw new SelfPayRpcError("chain", "eth_call", "bad-answer");
    const number = uintAt(b, 0);
    const timestamp = uintAt(t, 0);
    const MAX = BigInt(Number.MAX_SAFE_INTEGER);
    if (number <= 0n || number > MAX || timestamp <= 0n || timestamp > MAX) throw new SelfPayRpcError("chain", "eth_call", "bad-answer");
    return { number: Number(number), timestamp: Number(timestamp), nonce: uintAt(n, 0), askedAtMs };
  }

  async function rpcTip(): Promise<bigint | null> {
    try {
      return quantity(await chain("eth_maxPriorityFeePerGas", []), "chain", "tip");
    } catch {
      return null;
    }
  }

  // Per op (4c note c): a second op estimated while the first waits at the ask must not take the
  // first one's services away. A few at most; the oldest goes first, and a send takes its own.
  const plans = new Map<string, Endpoint[]>();
  const sent = new Map<string, SentRecord>();

  async function handTo(rec: SentRecord, i: number): Promise<boolean> {
    rec.tried.add(i);
    const e = rec.order[i]!;
    try {
      const h = await call(e, "eth_sendUserOperation", [selfPayRpcOp(rec.op, rec.signature), ENTRY_POINT_V07_ADDRESS]);
      if (typeof h === "string" && h.toLowerCase() === rec.hash) {
        rec.lastAcceptMs = nowMs();
        return true;
      }
      console.warn(`[safe self-pay] ${e.who} answered another hash`);
    } catch (err) {
      console.warn(`[safe self-pay] ${e.who} did not take the op:`, err instanceof SelfPayRpcError ? err.kind : "error");
    }
    return false;
  }

  /**
   * Rule 12: 30 s after an accept the chain does not show, the same op to the next bundler - only
   * while the nonce at the head's block shows it unspent, and never within 20 s of its end. The
   * chain's time is the head's plus the device time since the head was asked for, so a slow log
   * read in between cannot let an op go on with less life than that.
   */
  async function maybeHedge(rec: SentRecord, h: Head): Promise<void> {
    if (rec.lastAcceptMs === null || nowMs() - rec.lastAcceptMs < hedgeAfterMs) return;
    if (h.nonce !== rec.op.nonce) return;
    const next = rec.order.findIndex((_, i) => !rec.tried.has(i));
    if (next < 0) return;
    // Never less than the head's own time: a device clock stepped back must not weaken the rule.
    const chainNow = h.timestamp + Math.max(0, nowMs() - h.askedAtMs) / 1000;
    if (chainNow >= rec.op.validUntil - SELF_PAY_HEDGE_STOP_SECS) return;
    await handTo(rec, next);
  }

  return {
    payer: "account",

    async estimate(op: SafeOperation): Promise<SafeGas> {
      const checks = await Promise.all(endpoints.map(onBase));
      const live = endpoints.filter((_, i) => checks[i]);
      if (live.length === 0) throw new SafeOpRefusedError(SELF_PAY_UNREACHABLE, "no service on Base answered");
      let base: bigint;
      let tip: bigint | null;
      try {
        [base, tip] = await Promise.all([baseFee(), rpcTip()]);
      } catch (err) {
        // The client's own chain read, not a service: the read-failed copy, not "couldn't reach a service".
        throw new SafeReadError(err instanceof SelfPayRpcError ? err.message : "fee read failed");
      }
      const quotes = await Promise.all(live.map(quote));
      const fees = selfPayFees(base, tip, quotes);
      const priced = live.filter((_, i) => fees.usable[i]);
      if (priced.length === 0) throw new SafeOpRefusedError(SELF_PAY_FEES_HIGH, "every service quotes above the ceiling");

      const asked = { ...op, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, paymasterAndData: "0x" };
      const rpcOp = selfPayRpcOp(asked, safeOpStubSignature(op.validUntil));
      const override = { [op.safe]: { balance: hexQ(ESTIMATE_BALANCE) } };
      const deploys = op.initCode !== "0x";
      const answers = await Promise.all(
        priced.map(async (e) => {
          try {
            return readEstimate(await call(e, "eth_estimateUserOperationGas", [rpcOp, ENTRY_POINT_V07_ADDRESS, override]), e.who, deploys);
          } catch {
            return null;
          }
        }),
      );
      const isEstimate = (a: Estimate | "over" | null): a is Estimate => a !== null && a !== "over";
      const order = priced.filter((_, i) => isEstimate(answers[i]!));
      const got = answers.filter(isEstimate);
      if (got.length === 0) {
        // Every answer over a ceiling is not a network problem: the op itself would cost too much.
        if (answers.some((a) => a === "over")) throw new SafeOpRefusedError(OP_DEAD_MESSAGE, "every estimate broke a ceiling");
        throw new SafeOpRefusedError(SELF_PAY_UNREACHABLE, "no service estimated the op");
      }
      const max = (f: (e: Estimate) => bigint) => got.map(f).reduce((a, b) => (a > b ? a : b));
      const pvgRaw = (max((e) => e.pvg) * 11n) / 10n;
      const key = planKey(op);
      plans.delete(key);
      plans.set(key, order);
      while (plans.size > SELF_PAY_PLANS_KEPT) plans.delete(plans.keys().next().value!);
      return {
        verificationGasLimit: max((e) => e.vgl),
        callGasLimit: max((e) => e.cgl),
        preVerificationGas: pvgRaw > SELF_PAY_CEILINGS.preVerificationGas ? SELF_PAY_CEILINGS.preVerificationGas : pvgRaw,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      };
    },

    async send(op: SafeOperation, signature: string): Promise<void> {
      const hash = entryPointUserOpHash(op, SAFE_ACCOUNT_CHAIN_ID).toLowerCase();
      const key = planKey(op);
      const order = plans.get(key) ?? [];
      plans.delete(key);
      const rec: SentRecord = { op, signature, hash, order, tried: new Set(), lastAcceptMs: null };
      sent.set(hash, rec);
      for (let i = 0; i < order.length; i++) if (await handTo(rec, i)) return;
      throw new Error("safe self-pay: no service took the op");
    },

    async receipt(userOpHash: string, timeoutMs: number, sinceBlock: number): Promise<SafeReceipt | null> {
      const hash = typeof userOpHash === "string" ? userOpHash.toLowerCase() : "";
      const rec = sent.get(hash);
      if (!rec || !HASH.test(hash) || !Number.isSafeInteger(sinceBlock) || sinceBlock < 0) return null;
      const until = nowMs() + Math.max(0, timeoutMs);
      const senderTopic = `0x${word(rec.op.safe)}`;
      let scannedTo = sinceBlock;
      for (;;) {
        // A failed read proves nothing: the pipeline's outcome rule reads the chain itself.
        let h: Head | null = null;
        try {
          h = await head(rec.op.safe);
        } catch {
          h = null;
        }
        if (h) {
          try {
            const from = Math.max(sinceBlock + 1, scannedTo - RESCAN_BLOCKS);
            const to = Math.min(h.number, sinceBlock + SELF_PAY_LOG_MAX_BLOCKS);
            for (let a = from; a <= to; a += chunk) {
              const b = Math.min(to, a + chunk - 1);
              const logs = await chain("eth_getLogs", [{ address: EP, topics: [USER_OPERATION_EVENT_TOPIC, hash, senderTopic], fromBlock: hexQ(a), toBlock: hexQ(b) }]);
              if (!Array.isArray(logs)) throw new SelfPayRpcError("chain", "eth_getLogs", "bad-answer");
              for (const l of logs) {
                const m = matchUserOpLog(l, { userOpHash: hash, sender: rec.op.safe, nonce: rec.op.nonce, fromBlock: a, toBlock: b });
                if (m) return m;
              }
              scannedTo = b;
            }
            if (to >= sinceBlock + SELF_PAY_LOG_MAX_BLOCKS) return null;
            // Past the op's end and every block up to it read: it can no longer land.
            if (h.timestamp > rec.op.validUntil + SAFE_EXPIRY_MARGIN_SECS && scannedTo >= h.number) return null;
          } catch {
            /* logs unread this round */
          }
          // The hand-over does not wait on the logs. A second copy of a landed op is refused by the
          // EntryPoint's nonce (AA25, nothing charged); the head's nonce only saves a pointless send.
          await maybeHedge(rec, h).catch(() => {});
        }
        if (nowMs() + pollMs > until) return null;
        await sleep(pollMs);
      }
    },
  };
}
