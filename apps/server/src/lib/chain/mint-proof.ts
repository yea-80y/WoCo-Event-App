/**
 * Proof that a signed mint can never land, so its order may sign another.
 *
 * A node's own words prove nothing: "nonce too low" can be about our own transaction, already
 * taken. What proves it is one block at which the account is past every number this order used
 * and none of its keys owns a slot. The ledger never clears an owner and numbers are used once,
 * so no later block changes that.
 *
 * The block is named by its HASH (EIP-1898): a node behind, or on another fork, has to refuse,
 * where a block NUMBER could be answered from its own head. Every slot of the event is looked
 * at, not only those since the send: a count read earlier could belong to a replaced block.
 */

import { Interface, type JsonRpcProvider } from "ethers";
import { decodeAggregate3, encodeAggregate3, MULTICALL3_ADDRESS } from "@woco/shared/chain/multicall";

/** One JSON-RPC call, never answered from memory (ethers remembers its own reads for 250 ms). */
export type Rpc = (method: string, params: unknown[]) => Promise<unknown>;
export const rpcOf = (provider: Pick<JsonRpcProvider, "send">): Rpc => (method, params) => provider.send(method, params);

export interface SentTx {
  nonce: number;
  from: string;
}

export interface MintProofQuery {
  chainId: number;
  contract: string;
  /** 0x-prefixed bytes32 on-chain event id. */
  eventId: string;
  /** The order's fresh keys, in the order their slots are wanted. */
  owners: readonly string[];
  /** Every transaction this order signed that may have reached a node. */
  txs: readonly SentTx[];
}

export type MintProof =
  /** None of `txs` can ever run. `next`: the lowest number a new one may take. */
  | { kind: "dead"; next: number }
  | { kind: "minted"; slots: number[] }
  | { kind: "unknown"; why: string };

/** Reads at one block; a node that does not hold it refuses. */
export type BlockRef = { blockHash: string; requireCanonical: true };

export async function blockRef(rpc: Rpc, tag: "latest" | "finalized"): Promise<BlockRef> {
  const head = (await rpc("eth_getBlockByNumber", [tag, false])) as { hash?: unknown } | null;
  if (typeof head?.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(head.hash)) throw new Error(`no ${tag} block`);
  return { blockHash: head.hash, requireCanonical: true };
}

export async function accountNumberAt(rpc: Rpc, account: string, at: BlockRef): Promise<number> {
  const raw = await rpc("eth_getTransactionCount", [account, at]);
  if (typeof raw !== "string" || !/^0x[0-9a-f]+$/i.test(raw)) throw new Error("no transaction count");
  return Number(raw);
}

/** Whether every sender is past its number at `at`; the count of the first sender, or null while one may still run. */
export async function numbersPassed(rpc: Rpc, txs: readonly SentTx[], at: BlockRef): Promise<number | null> {
  let next = 0;
  for (const from of new Set(txs.map((t) => t.from.toLowerCase()))) {
    const count = await accountNumberAt(rpc, from, at);
    if (txs.some((t) => t.from.toLowerCase() === from && t.nonce >= count)) return null;
    next = Math.max(next, count);
  }
  return next;
}

const LEDGER = new Interface([
  "function getEvent(bytes32) view returns (uint64 totalSupply, uint64 nextSlot, address organiser, bytes32 manifestRef)",
  "function slotOwner(bytes32 eventId, uint256 slot) view returns (address)",
]);
const SLOTS_PER_CALL = 500;
const CALLS_AT_ONCE = 4;

/** Every slot each of `owners` holds at `at`. Throws rather than leave one unread. */
export async function slotsHeldAt(rpc: Rpc, q: Pick<MintProofQuery, "contract" | "eventId" | "owners">, at: BlockRef): Promise<Map<string, number[]>> {
  const ev = await rpc("eth_call", [{ to: q.contract, data: LEDGER.encodeFunctionData("getEvent", [q.eventId]) }, at]);
  const minted = Number(LEDGER.decodeFunctionResult("getEvent", ev as string).nextSlot);
  const held = new Map<string, number[]>(q.owners.map((o) => [o.toLowerCase(), []]));
  const read = async (first: number) => {
    const n = Math.min(SLOTS_PER_CALL, minted - first);
    const calls = Array.from({ length: n }, (_, i) => ({ target: q.contract, data: LEDGER.encodeFunctionData("slotOwner", [q.eventId, first + i]) }));
    const out = decodeAggregate3((await rpc("eth_call", [{ to: MULTICALL3_ADDRESS, data: encodeAggregate3(calls) }, at])) as string, calls.map(() => 32));
    out.forEach((word, i) => {
      if (!word) throw new Error(`slot ${first + i} could not be read`);
      held.get("0x" + Buffer.from(word.slice(12)).toString("hex"))?.push(first + i);
    });
  };
  for (let first = 0; first < minted; first += SLOTS_PER_CALL * CALLS_AT_ONCE) {
    const starts = Array.from({ length: CALLS_AT_ONCE }, (_, i) => first + i * SLOTS_PER_CALL).filter((s) => s < minted);
    await Promise.all(starts.map(read));
  }
  for (const slots of held.values()) slots.sort((a, b) => a - b);
  return held;
}

// ── what health shows ───────────────────────────────────────────────────────

/** Keys seen owning two slots: one payment got two sets. */
const twice = new Set<string>();
/** By chain: the node answered for a block that does not exist, or could not read a real one by hash. */
const nodes = new Map<number, { answersAnything: boolean; failures: number }>();
const nodeState = (chainId: number) => {
  let s = nodes.get(chainId);
  if (!s) nodes.set(chainId, (s = { answersAnything: false, failures: 0 }));
  return s;
};
/** One failed read is a blip. */
const FAILURES_ALARM = 3;

export function mintProofHealth(): { ok: boolean; mintedTwice: number; nodeAnswersAnyBlock: boolean; readsByHashFail: boolean } {
  const all = [...nodes.values()];
  const nodeAnswersAnyBlock = all.some((n) => n.answersAnything);
  const readsByHashFail = all.some((n) => n.failures >= FAILURES_ALARM);
  return { ok: twice.size === 0 && !nodeAnswersAnyBlock && !readsByHashFail, mintedTwice: twice.size, nodeAnswersAnyBlock, readsByHashFail };
}

function noteTwice(q: Pick<MintProofQuery, "contract" | "eventId">, held: Map<string, number[]>): void {
  for (const [owner, slots] of held) {
    if (slots.length < 2) continue;
    twice.add(`${q.contract}:${q.eventId}:${owner}`.toLowerCase());
    console.error(`[mint-proof] TWO SLOTS FOR ONE KEY: event=${q.eventId} contract=${q.contract} owner=${owner} slots=${slots.join(",")}`);
  }
}

const ACCOUNT = "0x000000000000000000000000000000000000dead";
/** No block has it. */
const NO_BLOCK: BlockRef = { blockHash: "0x" + "11".repeat(32), requireCanonical: true };

type NodeWords = { code?: unknown; message?: unknown } | undefined;
const nodeWords = (err: unknown): NodeWords => {
  const e = err as { error?: NodeWords; info?: { error?: NodeWords } } | null;
  return e?.error ?? e?.info?.error;
};

/** A chain fault for the log. Never an ethers `message`: it carries the request URL, and the node's key in it. */
export function chainFault(err: unknown): string {
  const e = err as { shortMessage?: unknown; code?: unknown; message?: unknown } | null;
  const said = nodeWords(err)?.message;
  const own = e?.shortMessage ?? e?.code ?? e?.message ?? "read failed";
  return (said ? `${String(own)} (${String(said)})` : String(own)).replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300);
}

/** The node's own "I have no such block", in the words of geth, Nitro, Erigon and Reth. A timeout or a rate limit is not one. */
function saysNoSuchBlock(err: unknown): boolean {
  const said = nodeWords(err);
  if (!said) return false;
  return said.code === -32001 || /unknown block|(header|block)\b.*\bnot found/i.test(String(said.message));
}

/** False when the node answers for a block that does not exist: nothing it says about a block then counts. Throws when it said neither. */
async function refusesUnknownBlock(rpc: Rpc, chainId: number): Promise<boolean> {
  let answer: unknown;
  try {
    answer = await rpc("eth_getTransactionCount", [ACCOUNT, NO_BLOCK]);
  } catch (err) {
    if (!saysNoSuchBlock(err)) throw err;
    nodeState(chainId).answersAnything = false;
    return true;
  }
  if (answer === null || answer === undefined) throw new Error("no answer for an unknown block");
  nodeState(chainId).answersAnything = true;
  console.error(`[mint-proof] chain ${chainId}: the node answered for a block that does not exist - no mint is proved dead`);
  return false;
}

/** At boot and on a timer: whether this node can support the proof at all. Never throws. */
export async function checkNodeForProofs(rpc: Rpc, chainId: number): Promise<void> {
  const s = nodeState(chainId);
  try {
    await refusesUnknownBlock(rpc, chainId);
    await accountNumberAt(rpc, ACCOUNT, await blockRef(rpc, "latest"));
    s.failures = 0;
  } catch (err) {
    s.failures++;
    console.warn(`[mint-proof] chain ${chainId}: reading by block hash failed (${s.failures}):`, chainFault(err));
  }
}

// ── the proof ───────────────────────────────────────────────────────────────

/**
 * What became of an order's mints, at the newest block (enough to sign again) or a finalised
 * one (needed before money goes back by hand). Throws when a read fails: that is no answer.
 */
export async function proveMint(q: MintProofQuery, rpc: Rpc, tag: "latest" | "finalized" = "latest"): Promise<MintProof> {
  const at = await blockRef(rpc, tag);
  // First, and cheap: while a number is open there is nothing to scan for.
  const next = await numbersPassed(rpc, q.txs, at);
  if (next === null) return { kind: "unknown", why: "its transaction may still land" };
  if (!(await refusesUnknownBlock(rpc, q.chainId))) return { kind: "unknown", why: "the chain node cannot be trusted to say" };
  const held = await slotsHeldAt(rpc, q, at);
  noteTwice(q, held);
  const slots: Array<number | undefined> = q.owners.map((o) => held.get(o.toLowerCase())![0]);
  if (slots.every((s): s is number => s !== undefined)) return { kind: "minted", slots };
  if (!slots.some((s) => s !== undefined)) return { kind: "dead", next };
  console.error(`[mint-proof] event=${q.eventId}: only some of an order's keys own a slot`);
  return { kind: "unknown", why: "only some of its tickets are on the chain" };
}

/** After an order that signed more than once: a reorg can still land both (alarm only). */
export async function lookForTwice(q: Pick<MintProofQuery, "contract" | "eventId" | "owners">, rpc: Rpc): Promise<void> {
  noteTwice(q, await slotsHeldAt(rpc, q, await blockRef(rpc, "latest")));
}
