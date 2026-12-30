/**
 * Proof that a signed mint can never land, so its order may sign another.
 *
 * A node's own words prove nothing: "nonce too low" can be about our own transaction, already
 * taken. What proves it: the account is past every number this order used, and at a block after
 * that none of its keys owns a slot. The ledger never clears an owner and numbers are used once,
 * so no later block changes that.
 *
 * The block is named by its HASH (EIP-1898): a node behind, or on another fork, has to refuse,
 * where a block NUMBER could be answered from its own head. Each read of the ledger also brings
 * back the block it ran at, for a node that answers anyway: behind a provider's address there are
 * many nodes, and asking one says nothing of the next. Every slot of the event is looked
 * at, not only those since the send: a count read earlier could belong to a replaced block.
 */

import { Interface, type JsonRpcProvider } from "ethers";
import { blockNumberCall, decodeAggregate3, encodeAggregate3, MULTICALL3_ADDRESS, staticCall, uintAt, type ViewCall } from "@woco/shared/chain/multicall";
import type { MintDead, SeenAt } from "./mint-resolve.js";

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
  | MintDead
  /** `twice`: a key owns two slots, so one payment got two sets. */
  | { kind: "minted"; slots: number[]; at: SeenAt; twice: boolean }
  /** `partly`: some of the keys own a slot and some do not. */
  | { kind: "unknown"; why: string; partly?: true };

/** Reads at one block; a node that does not hold it refuses. */
type BlockRef = { blockHash: string; requireCanonical: true };
export interface Block {
  number: number;
  /** Epoch ms, to the second. */
  time: number;
  ref: BlockRef;
}

export async function newestBlock(rpc: Rpc, tag: "latest" | "safe" | "finalized"): Promise<Block> {
  const head = (await rpc("eth_getBlockByNumber", [tag, false])) as { hash?: unknown; number?: unknown; timestamp?: unknown } | null;
  if (typeof head?.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(head.hash) || typeof head.number !== "string" || typeof head.timestamp !== "string") throw new Error(`no ${tag} block`);
  return { number: Number(head.number), time: Number(head.timestamp) * 1000, ref: { blockHash: head.hash, requireCanonical: true } };
}

async function accountNumberAt(rpc: Rpc, account: string, at: Block): Promise<number> {
  const raw = await rpc("eth_getTransactionCount", [account, at.ref]);
  if (typeof raw !== "string" || !/^0x[0-9a-f]+$/i.test(raw)) throw new Error("no transaction count");
  return Number(raw);
}

/** What our clock may be behind the chain's. */
const CLOCK_MARGIN_MS = 5_000;
/** `chain:sender:number` -> when that number was first seen used (epoch ms). Lost at a restart: only the wait starts again. */
const passedAt = new Map<string, number>();
const PASSED_KEPT = 1_000;

/** Tests only. */
export const forgetPassed = (): void => passedAt.clear();

/**
 * Whether every sender is past its number at `at`: the highest count, and when the last of them was
 * first seen past. Null while one may still run.
 *
 * A count cannot say which block it was read at. A node ahead that ignores the block named would
 * report a transaction whose slots that block does not have yet, so slots decide only at a block
 * `isAfter` that moment.
 */
export async function numbersPassed(rpc: Rpc, chainId: number, txs: readonly SentTx[], at: Block): Promise<{ next: number; since: number } | null> {
  let next = 0;
  let since = -Infinity;
  for (const from of new Set(txs.map((t) => t.from.toLowerCase()))) {
    const count = await accountNumberAt(rpc, from, at);
    for (const t of txs) {
      if (t.from.toLowerCase() !== from) continue;
      if (t.nonce >= count) return null;
      const key = `${chainId}:${from}:${t.nonce}`;
      if (!passedAt.has(key)) {
        if (passedAt.size >= PASSED_KEPT) passedAt.delete(passedAt.keys().next().value!);
        passedAt.set(key, Date.now());
      }
      since = Math.max(since, passedAt.get(key)!);
    }
    next = Math.max(next, count);
  }
  return { next, since };
}

export const isAfter = (at: Block, since: number): boolean => at.time > since + CLOCK_MARGIN_MS;

const LEDGER = new Interface([
  "function getEvent(bytes32) view returns (uint64 totalSupply, uint64 nextSlot, address organiser, bytes32 manifestRef)",
]);
/** `slotOwner(bytes32,uint256)`. By hand: ethers' encoder takes seconds, on the one thread, for a big event. */
const SLOT_OWNER = "0x17e7f2ff";
/** `getSlotData(bytes32,uint256)`: the holder now, then the claimer and the order reference it was MINTED with. */
const SLOT_DATA = "0x7bc1a811";
const SLOTS_PER_CALL = 500;
const CALLS_AT_ONCE = 4;

/**
 * Views at `at`, each `[call, exact answer length]`. Throws unless the answer says it ran at that
 * very block, or when any view failed. A chain with no block source (`blockNumberCall`) always throws.
 */
export async function readAt(rpc: Rpc, chainId: number, at: Block, views: ReadonlyArray<readonly [ViewCall, number]>): Promise<Uint8Array[]> {
  const calls: Array<readonly [ViewCall, number]> = [[blockNumberCall(chainId), 32], ...views];
  const raw = await rpc("eth_call", [{ to: MULTICALL3_ADDRESS, data: encodeAggregate3(calls.map((c) => c[0])) }, at.ref]);
  const [ran, ...out] = decodeAggregate3(raw as string, calls.map((c) => c[1]));
  if (!ran || uintAt(ran, 0) !== BigInt(at.number)) {
    if (ran) noteWrongBlock(chainId);
    throw new Error(`asked for block ${at.number}, answered at ${ran ? uintAt(ran, 0) : "none"}`);
  }
  return out.map((word, i) => {
    if (!word) throw new Error(`view ${i} could not be read`);
    return word;
  });
}

/** Every slot each of `owners` holds at `at`. Throws rather than leave one unread. */
export async function slotsHeldAt(rpc: Rpc, q: Pick<MintProofQuery, "chainId" | "contract" | "eventId" | "owners">, at: Block): Promise<Map<string, number[]>> {
  const [ev] = await readAt(rpc, q.chainId, at, [[{ target: q.contract, data: LEDGER.encodeFunctionData("getEvent", [q.eventId]) }, 128]]);
  const minted = Number(LEDGER.decodeFunctionResult("getEvent", ev!).nextSlot);
  const held = new Map<string, number[]>(q.owners.map((o) => [o.toLowerCase(), []]));
  const read = async (first: number) => {
    const n = Math.min(SLOTS_PER_CALL, minted - first);
    const out = await readAt(rpc, q.chainId, at, Array.from({ length: n }, (_, i) => [{ target: q.contract, data: staticCall(SLOT_OWNER, q.eventId, first + i) }, 32] as const));
    out.forEach((word, i) => {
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

/**
 * Which slots carry `orderRef` at `at`: of `only`, or of the whole event. A ticket given a new key
 * keeps the reference it was minted with, so this finds an order's tickets when its first keys no longer do.
 */
export async function slotsOfOrderAt(rpc: Rpc, q: Pick<MintProofQuery, "chainId" | "contract" | "eventId">, orderRef: string, at: Block, only?: readonly number[]): Promise<number[]> {
  const want = orderRef.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(want) || /^0+$/.test(want)) throw new Error("no order reference to look for");
  const [ev] = await readAt(rpc, q.chainId, at, [[{ target: q.contract, data: LEDGER.encodeFunctionData("getEvent", [q.eventId]) }, 128]]);
  const minted = Number(LEDGER.decodeFunctionResult("getEvent", ev!).nextSlot);
  const slots = only ? only.filter((s) => s < minted) : Array.from({ length: minted }, (_, i) => i);
  const found: number[] = [];
  for (let first = 0; first < slots.length; first += SLOTS_PER_CALL) {
    const some = slots.slice(first, first + SLOTS_PER_CALL);
    const out = await readAt(rpc, q.chainId, at, some.map((s) => [{ target: q.contract, data: staticCall(SLOT_DATA, q.eventId, s) }, 96] as const));
    out.forEach((words, i) => {
      if (Buffer.from(words.slice(64, 96)).toString("hex") === want) found.push(some[i]!);
    });
  }
  return found;
}

// ── what health shows ───────────────────────────────────────────────────────

/** Keys seen owning two slots: one payment got two sets. */
const twice = new Set<string>();
/** By chain: when a node last answered for a block it was not asked about; reads by hash failed in a row, at the newest block and at a finalised one. */
const nodes = new Map<number, { wrongBlockAt: number; failures: number; finalFailures: number }>();
const nodeState = (chainId: number) => {
  let s = nodes.get(chainId);
  if (!s) nodes.set(chainId, (s = { wrongBlockAt: -Infinity, failures: 0, finalFailures: 0 }));
  return s;
};
/** One failed read is a blip. */
const FAILURES_ALARM = 3;
/** One bad node among several is met now and then: a good answer after it does not clear it. */
const WRONG_BLOCK_ALARM_MS = 60 * 60_000;

function noteWrongBlock(chainId: number): void {
  nodeState(chainId).wrongBlockAt = Date.now();
  console.error(`[mint-proof] chain ${chainId}: a node answered for another block than the one asked for`);
}

export function mintProofHealth(now = Date.now()): { ok: boolean; mintedTwice: number; nodeAnswersAnyBlock: boolean; readsByHashFail: boolean; finalReadsFail: boolean } {
  const all = [...nodes.values()];
  const nodeAnswersAnyBlock = all.some((n) => now - n.wrongBlockAt < WRONG_BLOCK_ALARM_MS);
  const readsByHashFail = all.some((n) => n.failures >= FAILURES_ALARM);
  // Not an alarm: orders do not need it, only the operator's "never minted".
  const finalReadsFail = all.some((n) => n.finalFailures >= FAILURES_ALARM);
  return { ok: twice.size === 0 && !nodeAnswersAnyBlock && !readsByHashFail, mintedTwice: twice.size, nodeAnswersAnyBlock, readsByHashFail, finalReadsFail };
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
    return true;
  }
  if (answer === null || answer === undefined) throw new Error("no answer for an unknown block");
  noteWrongBlock(chainId);
  return false;
}

/** At boot and on a timer: whether this node can support the proof at all. Never throws. */
export async function checkNodeForProofs(rpc: Rpc, chainId: number): Promise<void> {
  const s = nodeState(chainId);
  try {
    await refusesUnknownBlock(rpc, chainId);
    await readAt(rpc, chainId, await newestBlock(rpc, "latest"), []);
    s.failures = 0;
  } catch (err) {
    s.failures++;
    console.warn(`[mint-proof] chain ${chainId}: reading by block hash failed (${s.failures}):`, chainFault(err));
  }
  try {
    await readAt(rpc, chainId, await newestBlock(rpc, "finalized"), []);
    s.finalFailures = 0;
  } catch (err) {
    s.finalFailures++;
    console.warn(`[mint-proof] chain ${chainId}: reading a finalised block failed (${s.finalFailures}):`, chainFault(err));
  }
}

// ── the proof ───────────────────────────────────────────────────────────────

/**
 * What became of an order's mints, at the newest block (enough to sign again) or a finalised
 * one (needed before money goes back by hand). Throws when a read fails: that is no answer.
 */
export async function proveMint(q: MintProofQuery, rpc: Rpc, tag: "latest" | "finalized" = "latest"): Promise<MintProof> {
  const at = await newestBlock(rpc, tag);
  // First, and cheap: while a number is open there is nothing to scan for.
  const passed = await numbersPassed(rpc, q.chainId, q.txs, at);
  if (!passed) return { kind: "unknown", why: "its transaction may still land" };
  if (!(await refusesUnknownBlock(rpc, q.chainId))) return { kind: "unknown", why: "the chain node cannot be trusted to say" };
  const held = await slotsHeldAt(rpc, q, at);
  const seen: SeenAt = { number: at.number, blockHash: at.ref.blockHash };
  noteTwice(q, held);
  const slots: Array<number | undefined> = q.owners.map((o) => held.get(o.toLowerCase())![0]);
  if (slots.every((s): s is number => s !== undefined)) return { kind: "minted", slots, at: seen, twice: [...held.values()].some((s) => s.length > 1) };
  if (!slots.some((s) => s !== undefined)) {
    return isAfter(at, passed.since) ? { kind: "dead", next: passed.next, at: seen } : { kind: "unknown", why: "its number was used only just now: look again in a minute" };
  }
  console.error(`[mint-proof] event=${q.eventId}: only some of an order's keys own a slot`);
  return { kind: "unknown", why: "only some of its tickets are on the chain", partly: true };
}

/** When an order that signed more than once is looked at again: a reorg can still land both. */
const TWICE_LOOKS_MS = [0, 2 * 60_000, 20 * 60_000];

/** Alarm only. Never throws; the timers do not hold the process. */
export function watchForTwice(q: Pick<MintProofQuery, "chainId" | "contract" | "eventId" | "owners">, rpc: Rpc, looks: readonly number[] = TWICE_LOOKS_MS): void {
  const look = () =>
    newestBlock(rpc, "latest").then((at) => slotsHeldAt(rpc, q, at)).then((held) => noteTwice(q, held)).catch((err) => {
      console.warn(`[mint-proof] event=${q.eventId}: could not look for a second set:`, chainFault(err));
    });
  for (const ms of looks) setTimeout(() => void look(), ms).unref();
}
