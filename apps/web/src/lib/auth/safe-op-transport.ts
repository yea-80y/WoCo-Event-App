/**
 * The `SafeOpTransport` for ops WoCo pays for (Phase 4 rule 32): the browser's side of the server's
 * `/api/safe-op` routes. DARK: nothing builds a live account env with it until the Phase 5 reset.
 *
 * What stays in the browser (owner 12-03: client-side wherever we can): the change is planned,
 * encoded and checked here (`safe-account.ts`), the paymaster's answer is checked here before
 * signing (pinned paymaster, its one shape, the cost cap), the op is signed here, and whether it
 * landed is decided by this device's own chain read. The server only decides whether WoCo pays,
 * and relays the op to the one bundler its paymaster accepts. Its receipt is a hint the read-back
 * confirms. Paying for your own op needs none of this: `safe-selfpay-transport.ts` (Phase 4c).
 */

import type { ApiResponse } from "@woco/shared/types";
import { entryPointUserOpHash, type SafeOperation } from "@woco/shared/safe/safe-op";
import { SAFE_PAYMASTER_ADDRESS } from "@woco/shared/safe/sponsorship";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import type { SafeGas, SponsoredSafeOpTransport } from "./safe-account.js";

/** `SafeAccountEnv.paymasters` for the live app: Pimlico's verifying paymaster only. */
export const SAFE_LIVE_PAYMASTERS: readonly string[] = Object.freeze([SAFE_PAYMASTER_ADDRESS]);

export interface SafeSponsorAnswer {
  paymasterAndData: string;
  gas: Record<keyof SafeGas, string>;
  userOpHash: string;
}

/** The three routes. `sponsor` is session-signed; `send` and `receipt` are not. */
export interface SafeOpApi {
  sponsor(body: Record<string, unknown>): Promise<ApiResponse<SafeSponsorAnswer>>;
  send(body: Record<string, unknown>): Promise<ApiResponse<{ userOpHash: string }>>;
  receipt(userOpHash: string): Promise<ApiResponse<{ success: boolean; block: number } | null>>;
}

/** The server would not prepare, relay or look up the op. `code` is the server's (e.g. "locked"). */
export class SafeSponsorRefusedError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "SafeSponsorRefusedError";
  }
}

const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,31})$/;
const GAS_FIELDS: readonly (keyof SafeGas)[] = ["verificationGasLimit", "callGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"];

function gasFrom(raw: unknown): SafeGas {
  const g = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = {} as SafeGas;
  for (const f of GAS_FIELDS) {
    const v = typeof g[f] === "string" ? (g[f] as string).toLowerCase() : "";
    // Rule 1: every number comes from the server's sponsorship; a missing one is not "keep mine".
    if (!QUANTITY.test(v)) throw new SafeSponsorRefusedError("The sponsorship answer was incomplete", "bad_answer");
    out[f] = BigInt(v);
  }
  return out;
}

function refusedBy<T>(r: ApiResponse<T>): never {
  throw new SafeSponsorRefusedError(r.error ?? "The server refused this change", r.code ?? "refused");
}

export interface ServerTransportOptions {
  sleep?: (ms: number) => Promise<void>;
  /** Between receipt reads while waiting. */
  pollMs?: number;
}

export function serverSafeOpTransport(api: SafeOpApi, opts: ServerTransportOptions = {}): SponsoredSafeOpTransport {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 2_000;
  return {
    payer: "sponsor",

    // Rule 1: the server picks every gas number and the fee; nothing is estimated here.
    async estimate() {
      return { verificationGasLimit: 0n, callGasLimit: 0n, preVerificationGas: 0n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
    },

    async sponsor(op: SafeOperation) {
      // Rule 2: only these five; the server builds the rest of the op itself.
      const r = await api.sponsor({ sender: op.safe, nonce: op.nonce.toString(), initCode: op.initCode, callData: op.callData, validUntil: op.validUntil });
      if (!r.ok || !r.data) refusedBy(r);
      const d = r.data!;
      const gas = gasFrom(d.gas);
      const paymasterAndData = typeof d.paymasterAndData === "string" ? d.paymasterAndData.toLowerCase() : "";
      // Rule 3: the op the server sponsored is the op this device will sign, or nothing is signed.
      let mine: string;
      try {
        mine = entryPointUserOpHash({ ...op, ...gas, paymasterAndData }, SAFE_ACCOUNT_CHAIN_ID);
      } catch {
        throw new SafeSponsorRefusedError("The sponsorship answer was not an op", "bad_answer");
      }
      if (typeof d.userOpHash !== "string" || d.userOpHash.toLowerCase() !== mine) {
        throw new SafeSponsorRefusedError("The server sponsored another op than this one", "hash_mismatch");
      }
      return { paymasterAndData, gas };
    },

    async send(op: SafeOperation, signature: string) {
      const userOpHash = entryPointUserOpHash(op, SAFE_ACCOUNT_CHAIN_ID);
      const r = await api.send({ userOpHash, signature });
      if (!r.ok) refusedBy(r);
    },

    async receipt(userOpHash: string, timeoutMs: number) {
      const until = Date.now() + Math.max(0, timeoutMs);
      for (;;) {
        try {
          const r = await api.receipt(userOpHash);
          const d = r.ok ? r.data : null;
          if (d) {
            // Rule 32: a block that is not a positive safe integer is no receipt (a NaN would switch
            // the read-back's minBlock comparison off); the read-back checks it again.
            if (typeof d.success !== "boolean" || !Number.isSafeInteger(d.block) || d.block <= 0) return null;
            return { success: d.success, block: d.block };
          }
        } catch {
          // A failed read proves nothing: the outcome rule reads the chain itself.
        }
        if (Date.now() + pollMs > until) return null;
        await sleep(pollMs);
      }
    },
  };
}
