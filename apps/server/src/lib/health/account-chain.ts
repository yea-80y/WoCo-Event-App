/**
 * `/api/health` `accountChain` (Phase 5; Fable consult 12-03, 4d): the accounts' chain RPC,
 * reachable and current. Under the Safe stack every sign-in of a deployed account reads it
 * within a minute of the last confirmation, so an RPC that fails, rate-limits or lags is an
 * organiser sign-in outage (guest card sales are unaffected). Red pages; `ok: null` until the
 * first probe. One `eth_getBlockByNumber("latest")` per probe, through the size-capped client.
 *
 * Fable 5a sign-off: a failed read pages only when the next one, 30 s later, fails too (change 4);
 * a head over two minutes old is an answer, red at once. A production server reading the public
 * default endpoint is red whatever it answers (change 3b): the env docs promise a keyed one.
 */

import { jsonRpc } from "../safe-gas/json-rpc.js";

/** Base makes a block every 2 s; two minutes behind is a stuck or lagging endpoint. */
export const HEAD_MAX_AGE_S = 120;
/** Failed reads in a row that page; the first is followed by another read this much later. */
export const READ_FAILURES_PAGE = 2;
export const RETRY_AFTER_MS = 30_000;
const QUANTITY = /^0x[0-9a-f]{1,16}$/;

export interface AccountChainSection {
  ok: boolean | null;
  chainId: number;
  head: number | null;
  headAgeS: number | null;
  checkedAt: string | null;
  readFailuresInARow: number;
  reason?: string;
}

type ProbeState = Omit<AccountChainSection, "chainId" | "readFailuresInARow">;

export class AccountChainProbe {
  private state: ProbeState = { ok: null, head: null, headAgeS: null, checkedAt: null };
  private readFailuresInARow = 0;

  constructor(
    private readonly deps: {
      chainId: number;
      rpcUrl: string;
      /** True on a production server whose RPC is the public default (no `RPC_URL_<chainId>`). */
      defaultEndpoint?: boolean;
      now?: () => number;
      doFetch?: typeof fetch;
    },
  ) {}

  /** One read. Answers true after a first failed read: the caller reads again in {@link RETRY_AFTER_MS}. */
  async probe(): Promise<boolean> {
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
      this.readFailuresInARow = 0;
      this.state =
        ageS > HEAD_MAX_AGE_S
          ? { ok: false, head, headAgeS: ageS, checkedAt: at, reason: `head is ${ageS} s behind` }
          : { ok: true, head, headAgeS: ageS, checkedAt: at };
      return false;
    } catch (e) {
      this.readFailuresInARow++;
      // The first failure keeps the last state (a blip); the next read decides.
      if (this.readFailuresInARow < READ_FAILURES_PAGE) return true;
      // Never the error text: the URL may carry a provider key, and so may an echoed message.
      const reason = e instanceof Error && e.message === "malformed head" ? "the RPC answered no usable head" : "the RPC could not be read";
      this.state = { ok: false, head: null, headAgeS: null, checkedAt: at, reason };
      return false;
    }
  }

  health(): AccountChainSection {
    const s = { chainId: this.deps.chainId, ...this.state, readFailuresInARow: this.readFailuresInARow };
    // Never the URL: only that it is the public default.
    if (this.deps.defaultEndpoint) {
      return { ...s, ok: false, reason: `RPC_URL_${this.deps.chainId} is not set: sign-in reads the public default endpoint` };
    }
    return s;
  }
}
