/**
 * `/api/health` `accountChain` (Phase 5; Fable consult 12-03, 4d): the accounts' chain RPC,
 * reachable and current. Under the Safe stack every sign-in of a deployed account reads it
 * within a minute of the last confirmation, so an RPC that fails, rate-limits or lags is an
 * organiser sign-in outage (guest card sales are unaffected). Red pages; `ok: null` until the
 * first probe. One `eth_getBlockByNumber("latest")` per probe, through the size-capped client.
 */

import { jsonRpc } from "../safe-gas/json-rpc.js";

/** Base makes a block every 2 s; two minutes behind is a stuck or lagging endpoint. */
export const HEAD_MAX_AGE_S = 120;
const QUANTITY = /^0x[0-9a-f]{1,16}$/;

export interface AccountChainSection {
  ok: boolean | null;
  chainId: number;
  head: number | null;
  headAgeS: number | null;
  checkedAt: string | null;
  reason?: string;
}

export class AccountChainProbe {
  private state: Omit<AccountChainSection, "chainId"> = { ok: null, head: null, headAgeS: null, checkedAt: null };

  constructor(
    private readonly deps: { chainId: number; rpcUrl: string; now?: () => number; doFetch?: typeof fetch },
  ) {}

  async probe(): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    const at = new Date(now).toISOString();
    try {
      const b = (await jsonRpc(this.deps.rpcUrl, "eth_getBlockByNumber", ["latest", false], {
        timeoutMs: 10_000,
        maxBytes: 256 * 1024,
        secret: this.deps.rpcUrl,
        doFetch: this.deps.doFetch,
      })) as { number?: unknown; timestamp?: unknown } | null;
      const n = typeof b?.number === "string" ? b.number.toLowerCase() : "";
      const t = typeof b?.timestamp === "string" ? b.timestamp.toLowerCase() : "";
      if (!QUANTITY.test(n) || !QUANTITY.test(t)) throw new Error("malformed head");
      const head = Number.parseInt(n, 16);
      const ageS = Math.max(0, Math.floor(now / 1000) - Number.parseInt(t, 16));
      this.state =
        ageS > HEAD_MAX_AGE_S
          ? { ok: false, head, headAgeS: ageS, checkedAt: at, reason: `head is ${ageS} s behind` }
          : { ok: true, head, headAgeS: ageS, checkedAt: at };
    } catch (e) {
      // Never the error text: the URL may carry a provider key, and so may an echoed message.
      const reason = e instanceof Error && e.message === "malformed head" ? "the RPC answered no usable head" : "the RPC could not be read";
      this.state = { ok: false, head: null, headAgeS: null, checkedAt: at, reason };
    }
  }

  health(): AccountChainSection {
    return { chainId: this.deps.chainId, ...this.state };
  }
}
