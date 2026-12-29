/**
 * What became of a paid order's mint, for finishing it and for forgetting its keys.
 *
 * On a version where the organiser replaces tickets, a ticket can leave the key it was minted to
 * without this server hearing of it. So "its key holds nothing" never means "it was never minted": what
 * a replaced ticket keeps is the order reference it was minted with.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { ledgerRpc, readSentMint } from "../chain/event-contract-ledger.js";
import { chainFault, isAfter, newestBlock, numbersPassed, slotsHeldAt, slotsOfOrderAt, type Rpc } from "../chain/mint-proof.js";
import type { SignedBefore } from "../stripe/fulfilment.js";
import type { OrderOnRecord, PaidOrder } from "../stripe/paid-orders.js";

export type Look = SignedBefore | { kind: "unknown"; why: string };

type ReadSent = (q: Parameters<typeof readSentMint>[0]) => ReturnType<typeof readSentMint>;

export const REPLACED = "its tickets are not with the keys they were made for: replaced by the organiser, or the node is behind";

const queryOf = ({ mint }: PaidOrder) => ({ txs: mint.attempts, eventId: mint.onChainEventId, contract: mint.contract.address, owners: mint.owners, chainId: mint.contract.chainId });

/** Throws when the chain could not be read. */
export async function whatBecameOf(o: PaidOrder, readSent: ReadSent = readSentMint, rpc: Rpc = ledgerRpc(o.mint.contract.chainId)): Promise<Look> {
  const q = queryOf(o);
  const r = await readSent(q);
  if (r.kind === "unknown") return r;
  if (r.kind === "minted") {
    const held = await slotsHeldAt(rpc, q, await newestBlock(rpc, "latest"));
    const theirs = q.owners.every((owner, i) => held.get(owner.toLowerCase())!.includes(r.slots[i]!));
    return theirs ? { kind: "minted", slots: r.slots, mint: o.mint } : { kind: "unknown", why: REPLACED };
  }
  // Its numbers used and no ticket of its order, at ONE block: a node behind the last one asked could
  // show a block from before the mint.
  const at = await newestBlock(rpc, "finalized");
  const passed = await numbersPassed(rpc, q.chainId, q.txs, at);
  if (!passed || !isAfter(at, passed.since)) return { kind: "unknown", why: "its transactions are not final yet" };
  return (await slotsOfOrderAt(rpc, q, o.mint.orderRef, at)).length > 0 ? { kind: "unknown", why: REPLACED } : { kind: "not-minted" };
}

/** An order something was signed for, on a version where its keys can be made again: the only kind finished here. */
export function resumable(r: OrderOnRecord): r is Extract<OrderOnRecord, { kind: "record" }> {
  return r.kind === "record" && ledgerTraits(r.order.mint.contract.version).keysRemade && r.order.mint.attempts.length > 0;
}

/** `FulfilmentDeps.signedBefore`. Never throws. */
export async function signedBefore(r: OrderOnRecord, look: (o: PaidOrder) => Promise<Look> = whatBecameOf): Promise<SignedBefore | null> {
  if (!resumable(r)) return null;
  try {
    const seen = await look(r.order);
    return seen.kind === "unknown" ? null : seen;
  } catch (err) {
    console.error(`[ledger3-mint] ${r.order.id}: what became of its mint could not be read:`, chainFault(err));
    return null;
  }
}

/** Whether every one of `slots` was minted for this order, whoever holds it now, at a block of that kind. */
export async function mintedForOrder(o: PaidOrder, slots: readonly number[], tag: "safe" | "finalized", rpc: Rpc = ledgerRpc(o.mint.contract.chainId)): Promise<boolean> {
  if (slots.length === 0) return false;
  return (await slotsOfOrderAt(rpc, queryOf(o), o.mint.orderRef, await newestBlock(rpc, tag), slots)).length === slots.length;
}
