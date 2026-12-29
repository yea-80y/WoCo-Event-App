/**
 * Exactly-once on-chain registration for a ticket series.
 *
 * `WoCoEventV2.registerEvent` is NOT idempotent: it derives the event id from a
 * sponsor-nonce counter (`keccak256(abi.encode(msg.sender, organiserNonce[msg.sender]++))`,
 * WoCoEventV2.sol:247), not from the manifest. Registering the same series twice
 * therefore mints two independent on-chain events, each with its own supply, and
 * leaves the server's id→series map pointing at whichever landed last. Publish is a
 * two-phase flow (Swarm write, then register) whose phase 2 can fail on its own, so
 * retrying registration is a REQUIREMENT — which makes an exactly-once guard the
 * precondition for offering a retry at all.
 *
 * The guard is a ladder, cheapest first, and it never re-sends a tx that might be
 * in flight:
 *
 *   1. the feed already carries the id                    → nothing to do
 *   2. the id is in the persisted registry (zero I/O)     → tx landed, feed write
 *      didn't; heal the feed. This is the observed failure (the route's own 500
 *      says "Tx confirmed but feed update failed — retry"), and it survives a
 *      restart because the registry is `.data`-backed.
 *   3. a pending-tx marker exists                         → resolve THAT tx: mined
 *      ⇒ adopt its id; reverted/replaced ⇒ safe to send again; still in flight
 *      ⇒ refuse and let the caller come back. A marker WITHOUT a hash (#318 —
 *      the intent journalled, the broadcast unproven) resolves through the
 *      nonce/manifest ladder in registration-intent.ts instead.
 *   4. otherwise                                          → broadcast, journalling
 *      the INTENT (with the reserved nonce) before the node sees the tx — an
 *      unwritable journal ABORTS the send (#318) — then upgrading the marker
 *      with the hash before the tx can mine.
 *
 * Concurrent callers for the same series join one in-flight promise rather than
 * racing to step 4.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import type { EventFeed } from "@woco/shared";
import {
  registerEventOnChain as realRegisterEventOnChain,
  resolveRegisterTx as realResolveRegisterTx,
  type RegisterV2Params,
} from "../chain/sponsor-wallet.js";
import { confirmSeriesOnChain as realConfirmSeriesOnChain } from "./service.js";
import {
  lookupOnChainEventId as realLookupOnChainEventId,
  lookupPendingRegistration as realLookupPending,
  recordPendingRegistration as realRecordPending,
  recordRegistrationIntent as realRecordIntent,
  clearPendingRegistration as realClearPending,
} from "./onchain-registry.js";
import { resolveRegistrationIntent as realResolveIntent } from "./registration-intent.js";
import { getDefaultEventContract, type EventContractTarget } from "../chain/event-contract.js";

export type RegisterResult =
  | { status: "registered"; onChainEventId: string; txHash?: string; feed?: EventFeed }
  /** Already on chain before this call — no tx was sent. */
  | { status: "already"; onChainEventId: string; feed?: EventFeed }
  /** A previous tx may still mine. No tx sent; the caller should retry later.
   *  `txHash` is absent when only the broadcast INTENT is on record (#318). */
  | { status: "pending"; txHash?: string };

export interface RegisterParams {
  eventId: string;
  seriesId: string;
  supply: number;
  manifestRef: string;
  v2Params: RegisterV2Params;
  /** The trusted feed's own signer — cold-cache carrier for the confirm read. */
  signerHint?: string;
  /** `onChainEventId` already present on the feed's series, if any. */
  feedOnChainEventId?: string;
  /** Seated (docs/SEATING.md): registered with `registerSeatedEvent` and recorded
   *  with this plan, on every path - fresh, recovered, or replayed. */
  seating?: { planDigest: string };
}

/** Seams for tests — every one of these either touches the chain or the disk. */
export interface RegisterDeps {
  lookupOnChainEventId: typeof realLookupOnChainEventId;
  lookupPending: typeof realLookupPending;
  recordPending: typeof realRecordPending;
  /** Phase-1 intent journal — THROWS to abort the broadcast (#318). */
  recordIntent: typeof realRecordIntent;
  clearPending: typeof realClearPending;
  resolveRegisterTx: typeof realResolveRegisterTx;
  /** Hash-less marker resolution (#318). */
  resolveIntent: typeof realResolveIntent;
  registerEventOnChain: typeof realRegisterEventOnChain;
  confirmSeriesOnChain: typeof realConfirmSeriesOnChain;
  /** The ledger's `isSeated` for a recovered registration. Throws when it cannot be read. */
  isSeatedOnChain(onChainEventId: string, contract: EventContractTarget): Promise<boolean>;
}

/** Nothing registered on a contract without seats is seated. */
async function realIsSeatedOnChain(onChainEventId: string, contract: EventContractTarget): Promise<boolean> {
  if (!ledgerTraits(contract.version).seats) return false;
  const { isSeatedLedger2 } = await import("../chain/event-contract-ledger.js");
  return isSeatedLedger2(contract.address, contract.chainId, onChainEventId);
}

/**
 * A recovered registration (a pending tx's receipt, or an intent resolved by walking the
 * chain) is recorded only if the chain agrees it is seated exactly when this series is:
 * a seated record on a general event would sell seats the ledger refuses, and the
 * reverse would mint seatless tickets. Throws, leaving the marker for an operator.
 */
async function assertSeatingMatches(
  deps: RegisterDeps,
  onChainEventId: string,
  contract: EventContractTarget | undefined,
  seating: RegisterParams["seating"],
): Promise<void> {
  if (!contract && !seating) return;
  const onChain = contract ? await deps.isSeatedOnChain(onChainEventId, contract) : false;
  if (onChain !== !!seating) {
    throw new Error(
      `recovered registration ${onChainEventId} is ${onChain ? "" : "not "}seated on chain but the series ` +
        `${seating ? "is" : "is not"} - not recorded, marker kept`,
    );
  }
}

const defaultDeps: RegisterDeps = {
  lookupOnChainEventId: realLookupOnChainEventId,
  lookupPending: realLookupPending,
  recordPending: realRecordPending,
  recordIntent: realRecordIntent,
  clearPending: realClearPending,
  resolveRegisterTx: realResolveRegisterTx,
  resolveIntent: realResolveIntent,
  registerEventOnChain: realRegisterEventOnChain,
  confirmSeriesOnChain: realConfirmSeriesOnChain,
  isSeatedOnChain: realIsSeatedOnChain,
};

/**
 * The feed to hand the organiser's client for re-signing, or none: a feed built
 * on a read that could not show it is the head would be signed over the newer
 * version (#657). Without one the client merges the on-chain id into the feed
 * it already holds (PublishButton).
 */
function resignableFeed(confirmed: { feed: EventFeed; resignable: boolean }): EventFeed | undefined {
  return confirmed.resignable ? confirmed.feed : undefined;
}

/** `${eventId}|${seriesId}` → the registration currently running in THIS process. */
const inFlight = new Map<string, Promise<RegisterResult>>();

export function registerSeriesExactlyOnce(
  params: RegisterParams,
  deps: RegisterDeps = defaultDeps,
): Promise<RegisterResult> {
  const key = `${params.eventId}|${params.seriesId}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const run = register(params, deps).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function register(params: RegisterParams, deps: RegisterDeps): Promise<RegisterResult> {
  const { eventId, seriesId, supply, manifestRef, signerHint, feedOnChainEventId, seating } = params;
  const v2Params = seating ? { ...params.v2Params, seated: true } : params.v2Params;

  if (feedOnChainEventId) {
    return { status: "already", onChainEventId: feedOnChainEventId };
  }

  const recorded = deps.lookupOnChainEventId(eventId, seriesId);
  if (recorded) {
    // The tx landed; only the feed write is outstanding. Re-run it — confirm is
    // itself idempotent (it re-records the same id and rewrites the same feed).
    const feed = resignableFeed(await deps.confirmSeriesOnChain(eventId, seriesId, recorded, signerHint, undefined, seating));
    deps.clearPending(eventId, seriesId);
    console.log(`[register-once] ${eventId}/${seriesId} already registered (${recorded}) — feed healed`);
    return { status: "already", onChainEventId: recorded, feed };
  }

  const pending = deps.lookupPending(eventId, seriesId);
  if (pending && pending.txHash) {
    // OUR OWN RECEIPT OUTRANKS A MANIFEST MATCH, and this ordering is the rule,
    // not an accident of layout (#434). `byManifestRef` is first-writer-wins and
    // the digest is creator-supplied and public, so an attacker who registers a
    // COPY of this series' manifest earlier than we did becomes the entry
    // `findByManifestRef` returns. Adopting that answer would bind their on-chain
    // event to this series and wedge the real registration behind a
    // RegistrationRebindError forever. A receipt cannot be raced: it names the
    // event OUR tx created. So the manifest ladder below is for markers that have
    // no receipt to consult, and never a shortcut past one.
    const outcome = await deps.resolveRegisterTx(pending.txHash, pending.nonce);
    if (outcome.status === "pending") {
      console.log(`[register-once] ${eventId}/${seriesId} tx ${pending.txHash} still in flight — not re-sending`);
      return { status: "pending", txHash: pending.txHash };
    }
    if (outcome.status === "registered") {
      // The receipt was read and parsed against the env-selected contract, so
      // that is the contract it was found on (#563).
      await assertSeatingMatches(deps, outcome.onChainEventId, getDefaultEventContract(), seating);
      const feed = resignableFeed(await deps.confirmSeriesOnChain(
        eventId, seriesId, outcome.onChainEventId, signerHint, getDefaultEventContract(), seating,
      ));
      deps.clearPending(eventId, seriesId);
      console.log(`[register-once] ${eventId}/${seriesId} recovered from broadcast tx ${outcome.txHash}`);
      return { status: "registered", onChainEventId: outcome.onChainEventId, txHash: outcome.txHash, feed };
    }
    // reverted | replaced — that tx can never register anything, so a fresh send is safe.
    console.log(`[register-once] ${eventId}/${seriesId} previous tx ${pending.txHash} ${outcome.status} — re-sending`);
    deps.clearPending(eventId, seriesId);
  } else if (pending) {
    // Intent-only marker (#318): the journal says a broadcast was about to
    // happen at `nonce` and nothing proves whether it did. Throws (a chain walk
    // that couldn't run) propagate — refusing beats guessing on a path whose
    // wrong guess mints a duplicate on-chain event.
    const outcome = await deps.resolveIntent(pending, manifestRef);
    if (outcome.status === "registered") {
      // Resolved by walking the env-selected contract (#563).
      await assertSeatingMatches(deps, outcome.onChainEventId, getDefaultEventContract(), seating);
      const feed = resignableFeed(await deps.confirmSeriesOnChain(
        eventId, seriesId, outcome.onChainEventId, signerHint, getDefaultEventContract(), seating,
      ));
      deps.clearPending(eventId, seriesId);
      console.log(`[register-once] ${eventId}/${seriesId} intent marker resolved to ${outcome.onChainEventId}`);
      return { status: "registered", onChainEventId: outcome.onChainEventId, feed };
    }
    if (outcome.status === "pending") {
      console.log(`[register-once] ${eventId}/${seriesId} intent nonce ${pending.nonce} may still be in flight — not re-sending`);
      return { status: "pending" };
    }
    console.log(`[register-once] ${eventId}/${seriesId} intent at nonce ${pending.nonce} proven never-registered — re-sending`);
    deps.clearPending(eventId, seriesId);
  }

  // The marker carries the manifest digest as well as the nonce (#434): it is what
  // lets the tier-3 fill refuse to hand THIS registration's on-chain event to
  // another series while the confirm below has not run yet.
  const { onChainEventId, txHash, contract } = await deps.registerEventOnChain(
    supply,
    manifestRef,
    v2Params,
    (tx) => deps.recordPending(eventId, seriesId, tx, manifestRef),
    (r) => deps.recordIntent(eventId, seriesId, r, manifestRef),
  );

  // A throw here leaves the marker in place ON PURPOSE: the tx is already on chain,
  // and step 3 of the next attempt is what turns it back into a completed registration.
  const feed = resignableFeed(await deps.confirmSeriesOnChain(eventId, seriesId, onChainEventId, signerHint, contract, seating));
  deps.clearPending(eventId, seriesId);
  return { status: "registered", onChainEventId, txHash, feed };
}
