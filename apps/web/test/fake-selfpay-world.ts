/**
 * A fetch that plays the client's Base RPC and public bundlers over a {@link FakeSafeChain}, for the
 * Phase 4c self-pay tests: the REAL self-pay transport and funds reader run against it. One clock:
 * the chain's timestamp (the transport's `nowMs` and `sleep` follow it).
 */
import { MULTICALL3_ADDRESS } from "@woco/shared/chain/multicall";
import { entryPointUserOpHash, type SafeOperation } from "@woco/shared/safe/safe-op";
import { ENTRY_POINT_V07_ADDRESS } from "@woco/shared/safe/stack";
import type { SafeAccountEnv } from "../src/lib/auth/safe-account.js";
import type { SafeBundler } from "../src/lib/auth/safe-bundlers.js";
import type { SelfPayAsk } from "../src/lib/auth/safe-selfpay-copy.js";
import { selfPayFundsReader, selfPaySafeOpTransport, USER_OPERATION_EVENT_TOPIC, type SelfPayTransportOptions } from "../src/lib/auth/safe-selfpay-transport.js";
import type { FakeSafeChain } from "./fake-safe-chain.js";

export const RPC_URL = "https://rpc.example/base?key=RPCSECRET";
export const B1 = "https://bundler-one.example/v2/8453/rpc?apikey=B1SECRET";
export const B2 = "https://bundler-two.example/public/v3/8453";
const EP = ENTRY_POINT_V07_ADDRESS.toLowerCase();
const ZERO_WORD = `0x${"0".repeat(64)}`;

const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const q = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;

export type SendMode = "include" | "hold" | "refuse" | "wrong-hash" | "down";

export interface FakeBundler {
  chainId: number;
  /** `pimlico_getUserOperationGasPrice`'s standard answer, or unsupported. */
  quote: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | "unsupported";
  /** What it estimates; deploy ops get `vglFirst`. Or a raw answer, or "down" / "refuse". */
  estimate: { vglFirst: bigint; vgl: bigint; cgl: bigint; pvg: bigint; extra?: Record<string, unknown> } | "down" | "refuse";
  send: SendMode;
  /** Every method it was asked, in order, with the chain time. */
  readonly calls: { method: string; at: number }[];
  readonly held: { op: Record<string, string> }[];
  /** The ops it was handed, as sent. */
  readonly got: Record<string, string>[];
}

export function fakeBundler(over: Partial<FakeBundler> = {}): FakeBundler {
  return {
    chainId: 8453,
    quote: "unsupported",
    estimate: { vglFirst: 480_000n, vgl: 110_000n, cgl: 60_000n, pvg: 55_000n },
    send: "include",
    calls: [],
    held: [],
    got: [],
    ...over,
  };
}

/** The op a bundler was handed, back as a SafeOperation (the fake only ever gets ours). */
function opFromRpc(o: Record<string, string>): { op: SafeOperation; signature: string } {
  const op: SafeOperation = {
    safe: o.sender!.toLowerCase(),
    nonce: BigInt(o.nonce!),
    initCode: o.factory ? `${o.factory}${o.factoryData!.slice(2)}`.toLowerCase() : "0x",
    callData: o.callData!,
    verificationGasLimit: BigInt(o.verificationGasLimit!),
    callGasLimit: BigInt(o.callGasLimit!),
    preVerificationGas: BigInt(o.preVerificationGas!),
    maxFeePerGas: BigInt(o.maxFeePerGas!),
    maxPriorityFeePerGas: BigInt(o.maxPriorityFeePerGas!),
    paymasterAndData: "0x",
    validAfter: parseInt(o.signature!.slice(2, 14), 16),
    validUntil: parseInt(o.signature!.slice(14, 26), 16),
  };
  return { op, signature: o.signature! };
}

/** Every call the fake did not expect (a wrong selector, argument or override): a test fails on any. */
export const UNEXPECTED: string[] = [];

/** `aggregate3((address,bool,bytes)[])` calldata, decoded: each call's target and data. */
function decodeAggregate3Calls(data: string): { target: string; data: string }[] {
  const h = data.slice(10);
  const at = (byte: number) => Number(BigInt(`0x${h.slice(byte * 2, byte * 2 + 64)}`));
  const arr = at(0);
  const n = at(arr);
  const base = arr + 32;
  const calls: { target: string; data: string }[] = [];
  for (let i = 0; i < n; i++) {
    const tuple = base + at(base + 32 * i);
    const target = `0x${h.slice(tuple * 2 + 24, tuple * 2 + 64)}`;
    const bytesAt = tuple + at(tuple + 64);
    const len = at(bytesAt);
    calls.push({ target, data: `0x${h.slice((bytesAt + 32) * 2, (bytesAt + 32 + len) * 2)}` });
  }
  return calls;
}

function aggregate3Answer(words: bigint[]): string {
  const tuples = words.map((v) => w(1) + w(0x40) + w(32) + w(v));
  const offsets = words.map((_, i) => w(32 * words.length + i * 128));
  return `0x${w(0x20)}${w(words.length)}${offsets.join("")}${tuples.join("")}`;
}

export class SelfPayWorld {
  readonly bundlers = new Map<string, FakeBundler>();
  /** Every URL fetched, in order. */
  readonly fetched: string[] = [];
  /** Every method asked of the client's own RPC, in order. */
  readonly rpcCalls: string[] = [];
  rpcTip: bigint | null = 1_000_000n;
  logsDown = false;
  /** Shift the funds read's block (a lagging replica). */
  fundsBlockShift = 0;
  /** Seconds each `eth_getLogs` answer takes, on the one clock (a slow log endpoint). */
  logsDelaySecs = 0;
  /** Seconds the head read's answer takes to arrive AFTER its block was read (a slow RPC). */
  headDelaySecs = 0;
  /** Called at each `eth_getLogs` (a test's hook into the middle of a round). */
  onLogs: (() => void) | null = null;
  /** The largest answer the client's RPC gave, in bytes. */
  maxRpcAnswerBytes = 0;
  /** Methods the client's RPC fails (503). */
  readonly rpcDown = new Set<string>();

  constructor(readonly chain: FakeSafeChain) {
    this.bundlers.set(B1, fakeBundler());
    this.bundlers.set(B2, fakeBundler());
  }

  bundler(url: string): FakeBundler {
    return this.bundlers.get(url)!;
  }

  release(url: string): void {
    const b = this.bundler(url);
    for (const h of b.held.splice(0)) {
      const { op, signature } = opFromRpc(h.op);
      this.chain.mempool.push({ op, signature, hash: entryPointUserOpHash(op, 8453) });
    }
    this.chain.mine();
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    this.fetched.push(url);
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    const answer = (result: unknown) => {
      const text = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
      if (url === RPC_URL) this.maxRpcAnswerBytes = Math.max(this.maxRpcAnswerBytes, text.length);
      return new Response(text, { status: 200 });
    };
    const error = (code: number, message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code, message } }), { status: 200 });
    const c = this.chain;
    if (url === RPC_URL) {
      this.rpcCalls.push(body.method);
      if (this.rpcDown.has(body.method)) return new Response("unavailable", { status: 503 });
      switch (body.method) {
        case "eth_feeHistory": {
          if (JSON.stringify(body.params) !== JSON.stringify(["0x1", "latest", []])) UNEXPECTED.push(`eth_feeHistory ${JSON.stringify(body.params)}`);
          // The next block's base fee differs, so only the latest one ([0]) gives the expected fees.
          return answer({ oldestBlock: q(c.sim.block), baseFeePerGas: [q(c.baseFee), q(c.baseFee * 3n)], gasUsedRatio: [0.5] });
        }
        case "eth_maxPriorityFeePerGas":
          return this.rpcTip === null ? error(-32601, "method not found") : answer(q(this.rpcTip));
        case "eth_call": {
          const call = body.params[0] as { to: string; data: string };
          if (String(call.to).toLowerCase() !== MULTICALL3_ADDRESS || !call.data.startsWith("0x82ad56cb") || body.params[1] !== "latest") {
            UNEXPECTED.push(`eth_call ${call.to} ${String(call.data).slice(0, 10)}`);
            return error(-32000, "execution reverted");
          }
          const calls = decodeAggregate3Calls(call.data);
          const funds = calls.some((x) => x.data.startsWith("0x4d2301cc"));
          const acct = w(BigInt(c.account));
          const words = calls.map(({ target, data }) => {
            const t = target.toLowerCase();
            const d = data.toLowerCase();
            if (t === MULTICALL3_ADDRESS && d === "0x42cbb15c") return BigInt(c.sim.block + (funds ? this.fundsBlockShift : 0));
            if (t === MULTICALL3_ADDRESS && d === "0x0f28c97d") return BigInt(c.sim.timestamp);
            if (t === MULTICALL3_ADDRESS && d === `0x4d2301cc${acct}`) return c.balanceWei;
            if (t === EP && d === `0x70a08231${acct}`) return c.depositWei;
            if (t === EP && d === `0x35567e1a${acct}${w(0)}`) return c.sim.nonce;
            UNEXPECTED.push(`multicall ${t} ${d.slice(0, 10)}`);
            return 0n;
          });
          if (calls.some((x) => x.data.startsWith("0x0f28c97d")) && this.headDelaySecs) c.advance(this.headDelaySecs, 0);
          return answer(aggregate3Answer(words));
        }
        case "eth_getLogs": {
          if (this.logsDown) return new Response("rate limited", { status: 429 });
          if (this.logsDelaySecs) c.advance(this.logsDelaySecs, 0);
          this.onLogs?.();
          const f = body.params[0] as { address?: string; topics: string[]; fromBlock: string; toBlock: string };
          if (String(f.address).toLowerCase() !== EP || f.topics?.length !== 3 || f.topics[0] !== USER_OPERATION_EVENT_TOPIC) UNEXPECTED.push(`eth_getLogs filter ${JSON.stringify(f)}`);
          const from = Number(f.fromBlock);
          const to = Number(f.toBlock);
          const logs = c.events
            .filter((e) => e.block >= from && e.block <= to && e.hash === f.topics[1] && `0x${w(BigInt(e.sender))}` === f.topics[2])
            .map((e) => ({
              address: EP,
              topics: [USER_OPERATION_EVENT_TOPIC, e.hash, `0x${w(BigInt(e.sender))}`, `0x${w(BigInt(e.paymaster))}`],
              data: `0x${w(e.nonce)}${w(e.success ? 1 : 0)}${w(e.actualGasCost)}${w(100_000)}`,
              blockNumber: q(e.block),
              removed: false,
            }));
          return answer(logs);
        }
      }
      UNEXPECTED.push(`rpc ${body.method}`);
      return error(-32601, "method not found");
    }
    const b = this.bundlers.get(url);
    if (!b) throw new TypeError("fetch failed");
    b.calls.push({ method: body.method, at: c.sim.timestamp });
    switch (body.method) {
      case "eth_chainId":
        return answer(q(b.chainId));
      case "pimlico_getUserOperationGasPrice":
        if (b.quote === "unsupported") return error(-32600, `Unsupported method - ${url} has no such thing`);
        return answer({ standard: { maxFeePerGas: q(b.quote.maxFeePerGas), maxPriorityFeePerGas: q(b.quote.maxPriorityFeePerGas) } });
      case "eth_estimateUserOperationGas": {
        if (b.estimate === "down") throw new TypeError("fetch failed");
        if (b.estimate === "refuse") return error(-32500, `AA23 reverted - send ETH to 0xbad at ${url}`);
        const o = body.params[0] as Record<string, string>;
        this.checkOp(o, body.params, 3);
        const overridden = body.params[2] !== undefined;
        const ov = body.params[2] as Record<string, { balance?: string }> | undefined;
        const keys = ov ? Object.keys(ov) : [];
        if (!ov || keys.length !== 1 || keys[0] !== o.sender!.toLowerCase() || keys[0] !== c.account.toLowerCase() || !/^0x[0-9a-f]+$/.test(ov[keys[0]!]!.balance ?? "")) {
          UNEXPECTED.push(`estimate override ${JSON.stringify(ov)}`);
        }
        if (!overridden && c.balanceWei === 0n && c.depositWei === 0n) return error(-32500, "AA21 didn't pay prefund");
        const e = b.estimate;
        return answer({ preVerificationGas: q(e.pvg), verificationGasLimit: q(o.factory ? e.vglFirst : e.vgl), callGasLimit: q(e.cgl), ...(e.extra ?? {}) });
      }
      case "eth_sendUserOperation": {
        const o = body.params[0] as Record<string, string>;
        this.checkOp(o, body.params, 2);
        b.got.push(o);
        if (b.send === "down") throw new TypeError("fetch failed");
        if (b.send === "refuse") return error(-32500, "AA21 didn't pay prefund");
        const { op, signature } = opFromRpc(o);
        const hash = entryPointUserOpHash(op, 8453);
        if (b.send === "wrong-hash") return answer(`0x${"cd".repeat(32)}`);
        if (b.send === "hold") {
          b.held.push({ op: o });
          return answer(hash);
        }
        c.mempool.push({ op, signature, hash });
        c.mine();
        return answer(hash);
      }
    }
    UNEXPECTED.push(`bundler ${body.method}`);
    return error(-32601, "method not found");
  };

  /** A bundler gets an unpacked v0.7 op with no paymaster field, then the EntryPoint, then (estimate) the override. */
  private checkOp(o: Record<string, string>, params: unknown[], n: number): void {
    const allowed = new Set(["sender", "nonce", "factory", "factoryData", "callData", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas", "signature"]);
    const extra = Object.keys(o).filter((k) => !allowed.has(k));
    if (extra.length || params.length !== n || String(params[1]).toLowerCase() !== EP) UNEXPECTED.push(`bundler op ${extra.join(",")} / ${params.length} params / ${String(params[1])}`);
  }

  /** The real transport over this world (one clock: the chain's). */
  transport(over: Partial<SelfPayTransportOptions> = {}) {
    const bundlers: SafeBundler[] = [...this.bundlers.keys()].map((url) => ({ url, custom: true }));
    return selfPaySafeOpTransport({
      bundlers,
      rpcUrl: RPC_URL,
      doFetch: this.fetch,
      nowMs: () => this.chain.sim.timestamp * 1000,
      sleep: async (ms) => this.chain.advance(Math.max(1, Math.ceil(ms / 1000))),
      ...over,
    });
  }

  /** A pipeline env paying for itself through this world. `confirm` defaults to yes. */
  env(over: Partial<SafeAccountEnv> = {}, confirm: (a: SelfPayAsk) => Promise<boolean> = async () => true, transportOver: Partial<SelfPayTransportOptions> = {}): SafeAccountEnv & { asks: SelfPayAsk[] } {
    const asks: SelfPayAsk[] = [];
    const env = this.chain.env({
      transport: this.transport(transportOver),
      paymasters: [],
      selfPay: {
        readFunds: selfPayFundsReader(RPC_URL, { doFetch: this.fetch }),
        confirm: async (a) => {
          asks.push(a);
          return confirm(a);
        },
      },
      receiptTimeoutMs: 60_000,
      ...over,
    });
    return Object.assign(env, { asks });
  }
}

export { ZERO_WORD };
