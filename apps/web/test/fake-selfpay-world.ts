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
    const answer = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
    const error = (code: number, message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code, message } }), { status: 200 });
    const c = this.chain;
    if (url === RPC_URL) {
      this.rpcCalls.push(body.method);
      switch (body.method) {
        case "eth_getBlockByNumber":
          return answer({ number: q(c.sim.block), timestamp: q(c.sim.timestamp), baseFeePerGas: q(c.baseFee) });
        case "eth_maxPriorityFeePerGas":
          return this.rpcTip === null ? error(-32601, "method not found") : answer(q(this.rpcTip));
        case "eth_call": {
          const to = String((body.params[0] as { to: string }).to).toLowerCase();
          if (to === MULTICALL3_ADDRESS) return answer(aggregate3Answer([BigInt(c.sim.block + this.fundsBlockShift), c.balanceWei, c.depositWei]));
          if (to === EP) return answer(`0x${w(c.sim.nonce)}`);
          return error(-32000, "execution reverted");
        }
        case "eth_getLogs": {
          if (this.logsDown) return new Response("rate limited", { status: 429 });
          const f = body.params[0] as { topics: string[]; fromBlock: string; toBlock: string };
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
        const overridden = body.params[2] !== undefined;
        if (!overridden && c.balanceWei === 0n && c.depositWei === 0n) return error(-32500, "AA21 didn't pay prefund");
        const e = b.estimate;
        return answer({ preVerificationGas: q(e.pvg), verificationGasLimit: q(o.factory ? e.vglFirst : e.vgl), callGasLimit: q(e.cgl), ...(e.extra ?? {}) });
      }
      case "eth_sendUserOperation": {
        const o = body.params[0] as Record<string, string>;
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
    return error(-32601, "method not found");
  };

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
