/**
 * Pimlico, the bundler + verifying paymaster for Safe accounts on Base (Phase 4), behind WoCo's
 * server only. The ONE file that names the vendor: the policy talks to `bundler.ts`'s interface.
 *
 * The API key alone sponsors anything (Pimlico docs), so it is treated as the whole authority
 * (rule 29): plain `fetch` through `json-rpc.ts` (never viem's transport, whose errors print the
 * URL, and the URL holds the key), the four methods below only, the endpoint built from the chain
 * id, an `eth_chainId` check before first use, and every message scrubbed of the key.
 */

import { ENTRY_POINT_V07_ADDRESS, SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { BundlerError, type BundlerFees, type BundlerSponsorship, type SafeBundler, type UnpackedUserOp } from "./bundler.js";
import { jsonRpc, JsonRpcError } from "./json-rpc.js";

const METHODS = new Set(["eth_chainId", "pimlico_getUserOperationGasPrice", "pm_sponsorUserOperation", "eth_sendUserOperation"]);
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,31})$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;
const KEY = /^[A-Za-z0-9_-]{8,128}$/;
/** Pimlico's sponsorship policy ids (`sp_...`); only the charset is checked, never the vendor's naming. */
const POLICY_ID = /^[A-Za-z0-9_-]{3,128}$/;
/** A simulation result: the EntryPoint's `AAnn` code, or a revert. Anything else failed us, not the op. */
const SIMULATION_REFUSAL = /\bAA\d\d\b|\breverted\b/i;
/**
 * Pimlico's whole answer (-32602) to a send of an op it already holds, waiting to be included:
 * MEASURED on Base 12-05 (the 5b2 paid gate). The op TAKEN, not an outage: kind "known". The
 * method is part of the match: the same words from another method are not an op taken.
 */
const ALREADY_KNOWN = /^eth_sendUserOperation: already known\.?$/i;

function quantity(v: unknown, what: string): bigint {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (!QUANTITY.test(s)) throw new BundlerError(`bundler answered a bad ${what}`, "shape");
  return BigInt(s);
}

export interface PimlicoOptions {
  doFetch?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export class PimlicoBundler implements SafeBundler {
  // True private fields (Fable 12-03): `private` is compile-time only, and inspect / JSON.stringify
  // of the object (the policy holds it) would print a plain property.
  readonly #apiKey: string;
  readonly #url: string;
  readonly #opts: PimlicoOptions;
  /** Rule 30: the key alone sponsors anything; the policy (chain [8453], a per-op limit) applies only when named. */
  readonly #policyId: string;
  private chainChecked = false;

  constructor(apiKey: string, sponsorshipPolicyId: string, opts: PimlicoOptions = {}) {
    // Never echo a bad key back: it may be a real key with a stray character.
    if (!KEY.test(apiKey)) throw new BundlerError("PIMLICO_API_KEY is not a key", "shape");
    if (!POLICY_ID.test(sponsorshipPolicyId)) throw new BundlerError("PIMLICO_SPONSORSHIP_POLICY_ID is not a policy id", "shape");
    this.#apiKey = apiKey;
    this.#policyId = sponsorshipPolicyId;
    this.#opts = opts;
    this.#url = `https://api.pimlico.io/v2/${SAFE_ACCOUNT_CHAIN_ID}/rpc?apikey=${apiKey}`;
  }

  private async call(method: string, params: unknown[]): Promise<unknown> {
    if (!METHODS.has(method)) throw new BundlerError(`${method} is not a method this server calls`, "shape");
    try {
      return await jsonRpc(this.#url, method, params, {
        timeoutMs: this.#opts.timeoutMs ?? 15_000,
        maxBytes: this.#opts.maxBytes ?? 64 * 1024,
        secret: this.#apiKey,
        doFetch: this.#opts.doFetch,
      });
    } catch (e) {
      if (!(e instanceof JsonRpcError)) throw new BundlerError(`${method}: failed`, "network");
      const msg = e.message.split(this.#apiKey).join("<key>");
      if (e.kind === "http" && e.code === 429) throw new BundlerError(msg, "rate-limited", e.code);
      if (e.kind === "rpc" && /insufficient pimlico balance/i.test(msg)) throw new BundlerError(msg, "balance", e.code);
      if (e.kind === "rpc" && e.code === -32602 && ALREADY_KNOWN.test(msg)) {
        throw new BundlerError(msg, "known", e.code);
      }
      // Finding 8 (Fable 12-03): only a simulation result is the op's fault ("not payable"); a bad
      // key or a policy refusal answered as an RPC error is an outage, and must show as one.
      if (e.kind === "rpc") throw new BundlerError(msg, SIMULATION_REFUSAL.test(msg) ? "rejected" : "http", e.code);
      throw new BundlerError(msg, e.kind === "shape" ? "shape" : e.kind === "http" ? "http" : "network", e.code);
    }
  }

  async checkChain(force = false): Promise<void> {
    if (this.chainChecked && !force) return;
    const id = quantity(await this.call("eth_chainId", []), "chain id");
    if (id !== BigInt(SAFE_ACCOUNT_CHAIN_ID)) throw new BundlerError(`bundler serves chain ${id}, not ${SAFE_ACCOUNT_CHAIN_ID}`, "chain");
    this.chainChecked = true;
  }

  async fees(): Promise<BundlerFees> {
    await this.checkChain();
    const r = (await this.call("pimlico_getUserOperationGasPrice", [])) as { standard?: Record<string, unknown> } | null;
    const s = r && typeof r === "object" ? r.standard : undefined;
    if (!s || typeof s !== "object") throw new BundlerError("bundler answered no standard fee", "shape");
    return { maxFeePerGas: quantity(s.maxFeePerGas, "maxFeePerGas"), maxPriorityFeePerGas: quantity(s.maxPriorityFeePerGas, "maxPriorityFeePerGas") };
  }

  async sponsor(op: UnpackedUserOp): Promise<BundlerSponsorship> {
    await this.checkChain();
    const r = (await this.call("pm_sponsorUserOperation", [op, ENTRY_POINT_V07_ADDRESS, { sponsorshipPolicyId: this.#policyId }])) as Record<
      string,
      unknown
    > | null;
    if (!r || typeof r !== "object") throw new BundlerError("bundler answered no sponsorship", "shape");
    const paymaster = typeof r.paymaster === "string" ? r.paymaster.toLowerCase() : "";
    const paymasterData = typeof r.paymasterData === "string" ? r.paymasterData.toLowerCase() : "";
    if (!ADDRESS.test(paymaster)) throw new BundlerError("bundler answered a bad paymaster", "shape");
    if (!HEX_BYTES.test(paymasterData)) throw new BundlerError("bundler answered bad paymasterData", "shape");
    return {
      verificationGasLimit: quantity(r.verificationGasLimit, "verificationGasLimit"),
      callGasLimit: quantity(r.callGasLimit, "callGasLimit"),
      preVerificationGas: quantity(r.preVerificationGas, "preVerificationGas"),
      paymaster,
      paymasterVerificationGasLimit: quantity(r.paymasterVerificationGasLimit, "paymasterVerificationGasLimit"),
      paymasterPostOpGasLimit: quantity(r.paymasterPostOpGasLimit, "paymasterPostOpGasLimit"),
      paymasterData,
    };
  }

  async send(op: UnpackedUserOp): Promise<string> {
    await this.checkChain();
    const r = await this.call("eth_sendUserOperation", [op, ENTRY_POINT_V07_ADDRESS]);
    const h = typeof r === "string" ? r.toLowerCase() : "";
    if (!/^0x[0-9a-f]{64}$/.test(h)) throw new BundlerError("bundler answered a bad userOpHash", "shape");
    return h;
  }
}
