/**
 * What the chain says about a set of WoCo names: who holds each and what each points at, with the
 * block time of the answer. ONE request (Multicall3 `aggregate3`) straight from the browser, so no
 * screen asks our server whose names are whose.
 *
 * It fails closed as a WHOLE (Fable 12-15, R0): unless every call in the batch answered in the exact
 * shape it must, the read is null - "couldn't check" - and never "nobody holds these". A list that
 * read an outage as "no holder" would show no domains, and its tidying would drop real names. viem's
 * `multicall({ allowFailure: true })`, which this replaces, turned a failed request into a failure of
 * every call, and split a batch past 14 names into requests that could fail apart.
 *
 * The holder is the registry's `owner(bytes32)`, which answers the zero address for a name nobody
 * holds; `ownerOf` reverts for one, and a revert cannot be told from a failed read. The batch also
 * answers the chain's id (an endpoint for another chain is refused) and the block time, the clock the
 * list's tidying goes by - never this device's. On a failed or malformed answer the next endpoint for
 * the chain is asked before giving up.
 *
 * "Points anywhere" gates using a name as a web address. A name with no contenthash fails its
 * certificate on first visit and burns that hostname's retry budget (see `sub-ens/web.ts` in
 * `@woco/shared`), so a code must not carry one until the chain shows it set.
 */

import { SUB_ENS_DEPLOYMENTS, subEnsName, type SubEnsChainId } from "@woco/shared";
import {
  MULTICALL3_ADDRESS,
  decodeAggregate3Data,
  encodeAggregate3,
  ethCall,
  staticCall,
  uintAt,
  type CallResult,
  type ViewCall,
} from "@woco/shared/chain/multicall";
import { bytesToHex } from "@noble/hashes/utils.js";
import { chainReadRpcUrls } from "../chain/read-rpc.js";
import { swarmHashOf } from "./pointer-digest.js";
import { SUB_ENS_CHAIN_ID } from "./rpc.js";

export interface NameRecord {
  label: string;
  /** Lowercased holder, or null when nobody holds the name. */
  owner: string | null;
  /** True when the name has a contenthash, so its web address loads something. */
  points: boolean;
  /** The Swarm reference the name points at, or null: none, or not a Swarm record. */
  swarmHash: string | null;
}

/** One read: a record per name asked, in the order asked, and the time of the block it ran at. */
export interface NameRead {
  records: NameRecord[];
  /** Seconds. */
  blockTime: number;
}

export interface NameReadDeps {
  chainId?: SubEnsChainId;
  /** The endpoints to try, in order. Default: the chain's (`chainReadRpcUrls`). */
  rpcUrls?: readonly string[];
  doFetch?: typeof fetch;
  /** Per endpoint. */
  timeoutMs?: number;
  /** The clock and the pause before a second pass (tests). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A pass over every endpoint that failed this fast was refused (a 429, a 5xx, a dropped connection), not
 * left hanging: one more pass after a short pause. The read before R0 went through viem's transport, which
 * tries three more times, and Arbitrum One has one public endpoint (Fable 12-18, 3). A slow failure is not
 * tried again, so a read stays well inside the names save lock (`NAMES_SAVE_LOCK_MS`).
 */
const QUICK_FAILURE_MS = 5_000;
const RETRY_PAUSE_MS = 400;

const SEL = {
  getChainId: "3408e470",
  getCurrentBlockTimestamp: "0f28c97d",
  owner: "02571be3",
  contenthash: "bc1c58d1",
} as const;

/**
 * The one call: the chain's id, the block time, then each node's holder and contenthash. `nodes` are
 * the names' namehashes (each name's token id IS its node, as the registry and the server derive it).
 */
export function nameRecordsCall(registry: string, nodes: readonly string[]): ViewCall {
  const calls: ViewCall[] = [
    { target: MULTICALL3_ADDRESS, data: `0x${SEL.getChainId}` },
    { target: MULTICALL3_ADDRESS, data: `0x${SEL.getCurrentBlockTimestamp}` },
  ];
  const at = registry.toLowerCase();
  for (const node of nodes) {
    calls.push({ target: at, data: staticCall(SEL.owner, node) }, { target: at, data: staticCall(SEL.contenthash, node) });
  }
  return { target: MULTICALL3_ADDRESS, data: encodeAggregate3(calls) };
}

function word(d: CallResult | undefined, what: string): Uint8Array {
  if (!d || d.length !== 32) throw new Error(`names read: no ${what}`);
  return d;
}

/** An address word: twelve zero bytes, then the address. Zero = nobody. */
function holderOf(d: CallResult | undefined): string | null {
  const w = word(d, "holder");
  for (let k = 0; k < 12; k++) if (w[k] !== 0) throw new Error("names read: the holder is not an address");
  const address = bytesToHex(w.slice(12));
  return /^0+$/.test(address) ? null : `0x${address}`;
}

/** ABI `bytes`, exactly: offset word 0x20, length word, the bytes, zero padding to a whole word. */
function bytesOf(d: CallResult | undefined): string {
  if (!d || d.length < 64 || d.length % 32 !== 0) throw new Error("names read: no contenthash");
  if (uintAt(d, 0) !== 32n) throw new Error("names read: the contenthash is not bytes");
  const len = uintAt(d, 1);
  if (len > BigInt(d.length - 64)) throw new Error("names read: the contenthash runs past its answer");
  const n = Number(len);
  if (d.length !== 64 + Math.ceil(n / 32) * 32) throw new Error("names read: the contenthash answer is the wrong length");
  for (let k = 64 + n; k < d.length; k++) if (d[k] !== 0) throw new Error("names read: the contenthash padding is not zero");
  return `0x${bytesToHex(d.slice(64, 64 + n))}`;
}

/** The read from `hex`, an answer to {@link nameRecordsCall} for `labels`. Throws on any answer not of its shape. */
export function decodeNameRecords(hex: string, labels: readonly string[], chainId: number): NameRead {
  const results = decodeAggregate3Data(hex, 2 + 2 * labels.length);
  if (uintAt(word(results[0], "chain id"), 0) !== BigInt(chainId)) throw new Error("names read: another chain answered");
  const time = uintAt(word(results[1], "block time"), 0);
  if (time === 0n || time > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("names read: the block time is out of range");
  return {
    blockTime: Number(time),
    records: labels.map((label, i) => {
      const contenthash = bytesOf(results[3 + 2 * i]);
      return {
        label,
        owner: holderOf(results[2 + 2 * i]),
        points: contenthash.length > 2,
        swarmHash: swarmHashOf(contenthash),
      };
    }),
  };
}

/**
 * Records for `labels`, each asked once in lower case, or null when the chain could not be read.
 * Null is not "nobody holds these": callers show no name and change nothing.
 */
export async function readNameRecords(labels: readonly string[], deps: NameReadDeps = {}): Promise<NameRead | null> {
  const unique = [...new Set(labels.map((l) => l.toLowerCase()))];
  const chainId = deps.chainId ?? SUB_ENS_CHAIN_ID;
  const { namehash } = await import("viem");
  const call = nameRecordsCall(
    SUB_ENS_DEPLOYMENTS[chainId].registry,
    unique.map((label) => namehash(subEnsName(label))),
  );
  const urls = deps.rpcUrls ?? chainReadRpcUrls(chainId);
  const pass = async (): Promise<NameRead | null> => {
    for (const url of urls) {
      try {
        const hex = await ethCall(url, call, deps.doFetch, AbortSignal.timeout(deps.timeoutMs ?? 15_000));
        return decodeNameRecords(hex, unique, chainId);
      } catch {
        // This endpoint failed or answered out of shape: the next one may not.
      }
    }
    return null;
  };
  const now = deps.now ?? Date.now;
  const started = now();
  const first = await pass();
  if (first || urls.length === 0 || now() - started >= QUICK_FAILURE_MS) return first;
  await (deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(RETRY_PAUSE_MS);
  return pass();
}
