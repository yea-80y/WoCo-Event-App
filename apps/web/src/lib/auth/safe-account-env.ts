/**
 * The live `SafeAccountEnv` (Base + Safe move, Phase 5b2). DARK: nothing calls it until the
 * reset wires it in (5b3 passes the Base RPC lists from the client chain table, 5b4 the hooks).
 *
 * Every read is the browser's own (owner 12-04: the server only decides paying and relays): the
 * account read and the funds read go to `readRpcs` in turn; a self-paid op's fees, head and receipt
 * go to `logRpcs[0]`, an RPC that serves `eth_getLogs` (Base's own public one does not). One set of
 * device marks per tab, whichever env or payer (`tabSafeDeviceMarks`).
 */

import { readSafeAccountState, type SafeAccountState, type SafeBlockTag } from "@woco/shared/safe/account-state";
import { SAFE_CALL_PINS, type SafeCallPins } from "@woco/shared/safe/calls";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import {
  SAFE_EXPIRY_MARGIN_SECS,
  SAFE_OP_WINDOW_SECS,
  tabSafeDeviceMarks,
  type SafeAccountEnv,
  type SafeSelfPayFunds,
  type SafeSponsorHooks,
  type SelfPayOfferReason,
} from "./safe-account.js";
import { loadSafeBundlers, type SafeBundler } from "./safe-bundlers.js";
import { liveSafeOpIo, safeOpApi } from "../api/safe-op.js";
import { SAFE_LIVE_PAYMASTERS, serverSafeOpTransport, type SafeOpApi } from "./safe-op-transport.js";
import type { SelfPayAsk } from "./safe-selfpay-copy.js";
import { selfPayFundsReader, selfPaySafeOpTransport } from "./safe-selfpay-transport.js";

/**
 * A sponsored op's receipt wait: Pimlico's bundler lands it in a block or two, and past this the
 * pipeline's nonce read covers the rest of the op's life (asking the receipt again as it goes).
 */
export const SAFE_SPONSORED_RECEIPT_WAIT_MS = 60_000;
/**
 * A self-paid op's receipt wait: the hand-over to the next service happens only inside this wait
 * (4c note a), so it lasts the op's whole life; the log scan stops by itself once the chain passes
 * the op's end.
 */
export const SELF_PAY_RECEIPT_WAIT_MS = (SAFE_OP_WINDOW_SECS + SAFE_EXPIRY_MARGIN_SECS + 30) * 1_000;

export interface LiveSafeEnvOptions {
  /** Base RPCs for the account read and the funds read, in order. At least one. */
  readRpcs: readonly string[];
  /** Base RPCs that serve `eth_getLogs`: a self-paid op's fees, head and receipt. Needed to pay from the account. */
  logRpcs: readonly string[];
  payer: "sponsor" | "account";
  /** The ask before a self-paid op: only a person's tap may resolve true. Needed to pay from the account. */
  confirmSelfPay?: (ask: SelfPayAsk) => Promise<boolean>;
  /** "locked": the unlock sheet. True once the account is unlocked. */
  unlock?: () => Promise<boolean>;
  /** "not_payable" / "unavailable": offer to pay from the account's own ETH. True = the person said yes. */
  offerSelfPay?: (why: SelfPayOfferReason) => Promise<boolean>;
  /** Defaults: the live API, the person's stored service list, `fetch`, the shared readers. */
  api?: SafeOpApi;
  bundlers?: readonly SafeBundler[];
  doFetch?: typeof fetch;
  readStateAt?: (rpcUrl: string, account: string, tag: SafeBlockTag) => Promise<SafeAccountState>;
  readFundsAt?: (rpcUrl: string, account: string) => Promise<SafeSelfPayFunds>;
  /** Default the live pins. The account read follows them: with a ledger pinned, its account key is in the same call. */
  pins?: SafeCallPins;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * What every env built from one call shares, the offered self-pay env included: which RPC answered
 * last, and the highest block each account was read at (a funds read below it is from a replica
 * behind the plan, so the offered env must see the sponsor env's plan read).
 */
interface ReadMemory {
  first: number;
  readAt: Map<string, number>;
}

export function liveSafeAccountEnv(o: LiveSafeEnvOptions): SafeAccountEnv {
  return buildEnv(o, { first: 0, readAt: new Map() });
}

function buildEnv(o: LiveSafeEnvOptions, mem: ReadMemory): SafeAccountEnv {
  if (o.readRpcs.length === 0) throw new Error("safe env: no Base RPC to read the account from");
  const paysItself = o.payer === "account";
  if (paysItself && o.logRpcs.length === 0) throw new Error("safe env: paying from the account needs an RPC that serves logs");
  if (paysItself && !o.confirmSelfPay) throw new Error("safe env: paying from the account needs the person's ask");
  const doFetch = o.doFetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const pins = o.pins ?? SAFE_CALL_PINS;
  const readStateAt =
    o.readStateAt ??
    ((url: string, account: string, tag: SafeBlockTag) => readSafeAccountState(url, account, pins.keyRing, doFetch, undefined, undefined, pins.ledger2, tag));
  const readAt = mem.readAt;

  // An RPC that ANSWERS below the floor is a replica behind, not an outage: ask the next one, and
  // never make it the one asked first. None at the floor -> the highest answer, which `readAccount`
  // refuses as behind.
  const readState = async (account: string, floor = 0, tag: SafeBlockTag = "latest"): Promise<SafeAccountState> => {
    let last: unknown = new Error("safe env: no read");
    let best: SafeAccountState | null = null;
    for (let k = 0; k < o.readRpcs.length; k++) {
      const i = (mem.first + k) % o.readRpcs.length;
      try {
        const s = await readStateAt(o.readRpcs[i]!, account, tag);
        const a = account.toLowerCase();
        readAt.set(a, Math.max(readAt.get(a) ?? 0, s.block));
        if (s.block >= floor) {
          mem.first = i;
          return s;
        }
        if (!best || s.block > best.block) best = s;
      } catch (e) {
        // An answer about the account, not an outage: another RPC would only be asked to say it again.
        if (e instanceof SafeShapeError) throw e;
        last = e;
      }
    }
    if (best) return best;
    throw last;
  };

  const env: SafeAccountEnv = {
    readState,
    transport: paysItself
      ? selfPaySafeOpTransport({ bundlers: o.bundlers ?? loadSafeBundlers(), rpcUrl: o.logRpcs[0]!, doFetch })
      : serverSafeOpTransport(o.api ?? safeOpApi(liveSafeOpIo())),
    pins,
    paymasters: SAFE_LIVE_PAYMASTERS,
    marks: tabSafeDeviceMarks(),
    now: () => Math.floor(Date.now() / 1000),
    sleep,
    receiptTimeoutMs: paysItself ? SELF_PAY_RECEIPT_WAIT_MS : SAFE_SPONSORED_RECEIPT_WAIT_MS,
  };

  if (paysItself) {
    const readFundsAt = o.readFundsAt ?? ((url: string, account: string) => selfPayFundsReader(url, { doFetch })(account));
    env.selfPay = {
      confirm: o.confirmSelfPay!,
      // In turn until one has reached the plan read; else the highest, which the pipeline refuses as behind.
      readFunds: async (account) => {
        const floor = readAt.get(account.toLowerCase()) ?? 0;
        let best: SafeSelfPayFunds | null = null;
        let last: unknown = new Error("safe env: no funds read");
        for (const url of o.readRpcs) {
          try {
            const f = await readFundsAt(url, account);
            if (f.block >= floor) return f;
            if (!best || f.block > best.block) best = f;
          } catch (e) {
            last = e;
          }
        }
        if (best) return best;
        throw last;
      },
    };
    return env;
  }

  const hooks: SafeSponsorHooks = {};
  if (o.unlock) hooks.unlock = o.unlock;
  const offer = o.offerSelfPay;
  const confirm = o.confirmSelfPay;
  // Offered only where it could be done: an ask to put to the person and an RPC that serves logs.
  if (offer && confirm && o.logRpcs.length > 0) {
    hooks.offerSelfPay = async (why) => ((await offer(why)) ? buildEnv({ ...o, payer: "account" }, mem) : null);
  }
  if (hooks.unlock || hooks.offerSelfPay) env.sponsorHooks = hooks;
  return env;
}
