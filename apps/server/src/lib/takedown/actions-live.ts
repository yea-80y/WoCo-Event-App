/** Production wiring for `actions.ts`. */

import { eachSiteImage } from "@woco/shared";
import { eventVerdict } from "./gate.js";
import { finishTakedowns, type Money, type StoredFile, type TakedownDeps } from "./actions.js";
import { denySyncDue, releaseDenied, syncDenied } from "./gateway-deny.js";
import { cancellationGate } from "../event/cancellations.js";
import { getRecordedFeedSigner } from "../event/feed-signer-record.js";
import { isListedForSnapshot } from "../event/listing-state.js";
import { getEventsSnapshot, scheduleSnapshotRebuild } from "../event/directory-snapshot.js";
import { getEvent, readCreatorEvents } from "../event/service.js";
import { getApexContenthash } from "../chain/sub-ens-apex.js";
import { isAvatarPicture } from "../profile/avatar-picture.js";
import { resolveSiteConfig } from "../site/service.js";
import { sniffPhoto } from "../ticket/event-photo.js";
import { BEE_URL } from "../../config/swarm.js";
import { endJobsOf } from "../email/drain-worker.js";
import { getStripeAccount } from "../stripe/accounts.js";
import { expireCheckoutSession } from "../stripe/checkout-session-expire.js";
import { getStripe } from "../stripe/client.js";
import { listByOrganiser, listEntriesForEvent, type PayoutLedgerEntry } from "../stripe/payout-ledger.js";
import { isSaleVoid, listSalesForEvent, liveSlots } from "../stripe/ticket-sales.js";
import { allNameTargets, nameTargetsHealth } from "../sub-ens/name-targets.js";
import { getUploads } from "../swarm/storage-ledger.js";

function moneyOf(entries: PayoutLedgerEntry[]): Money {
  const held = entries.filter((e) => e.status === "held");
  const sums: Record<string, number> = {};
  for (const e of held) {
    // The net once the sweep has read it, what the buyer paid until then.
    const currency = e.netAmount === undefined ? e.currency : (e.settlementCurrency ?? e.currency);
    sums[currency] = (sums[currency] ?? 0) + (e.netAmount ?? e.grossAmount);
  }
  return { heldSales: held.length, held: sums, paidOutSales: entries.filter((e) => e.status === "released" && e.kind !== "reconciliation").length };
}

export const liveTakedownDeps: TakedownDeps = {
  async event(eventId) {
    const e = await getEvent(eventId);
    return e ? { title: e.title, creator: e.creatorAddress, imageHash: e.imageHash } : null;
  },
  creatorOf: (eventId) => getRecordedFeedSigner(eventId)?.creatorAddress,
  signerOf: (eventId) => getRecordedFeedSigner(eventId)?.signer,
  async site(siteId) {
    const read = await resolveSiteConfig(siteId);
    if (read.status === "absent") return null;
    if (read.status === "unavailable") throw new Error(read.reason);
    const pictures: unknown[] = [];
    eachSiteImage(read.site, (ref) => { pictures.push(ref); });
    return { owner: read.site.ownerAddress, name: read.site.theme?.brandName, ...(read.siteFeedSigner ? { feedSigner: read.siteFeedSigner } : {}), pictures };
  },
  stored: (address) => getUploads(address).flatMap((u): StoredFile[] => {
    if (u.kind === "site-image") return [{ kind: "picture", ref: u.ref }];
    const of = u.kind === "site-deploy" ? "site" : u.kind === "event-site-deploy" ? "event" : null;
    return of && u.note ? [{ kind: "page", of, id: u.note, ref: u.ref }] : [];
  }).reverse(),
  async creatorEvents(address) {
    const list = await readCreatorEvents(address);
    if (!list) throw new Error("the account's list of events cannot be read");
    return list.map((e) => ({ eventId: e.eventId, title: e.title }));
  },
  isListed: isListedForSnapshot,
  isCancelled: (eventId) => cancellationGate(eventId) === "cancelled",
  ticketsSold: (eventId) => listSalesForEvent(eventId).filter((s) => !isSaleVoid(s)).reduce((n, s) => n + liveSlots(s).length, 0),
  eventMoney: (eventId) => moneyOf(listEntriesForEvent(eventId)),
  accountMoney: (address) => moneyOf(listByOrganiser(address)),
  builds: allNameTargets,
  pagesUnread: () => nameTargetsHealth().unreadable,
  async pictureAt(ref) {
    const resp = await fetch(`${BEE_URL}/bytes/${ref}`, { signal: AbortSignal.timeout(8_000) });
    const reader = resp.body?.getReader();
    const first = resp.ok ? (await reader?.read())?.value : undefined;
    await reader?.cancel().catch(() => {});
    if (!first) return "unreadable";
    return isAvatarPicture(first) || sniffPhoto(first) ? "picture" : "other";
  },
  async eventsShowing(ref) {
    const list = await getEventsSnapshot();
    // Not an empty list: that would say nobody else shows it.
    if (!list) throw new Error("the public events list cannot be read");
    return list.cards.filter((e) => typeof e.imageHash === "string" && e.imageHash.toLowerCase() === ref).map((e) => ({ eventId: e.eventId, title: e.title }));
  },
  appRef: getApexContenthash,
  stripeAccountOf: (address) => getStripeAccount(address)?.stripeAccountId,
  async expireSessions(account, eventId) {
    let expired = 0;
    let failed = 0;
    // A payment page lives 24 hours at most; ten minutes more for the clocks.
    const since = Math.floor(Date.now() / 1000) - 24 * 60 * 60 - 10 * 60;
    for await (const s of getStripe().checkout.sessions.list({ status: "open", created: { gte: since }, limit: 100 }, { stripeAccount: account })) {
      if (eventId === null ? !s.metadata?.eventId : s.metadata?.eventId !== eventId) continue;
      const how = await expireCheckoutSession({ sessionId: s.id, account });
      if (how === "expired") expired++;
      else if (how === "error") failed++;
    }
    if (failed > 0) throw new Error(`${failed} payment page(s) could not be closed`);
    return expired;
  },
  endSends: endJobsOf,
  rebuildList: (eventId) => scheduleSnapshotRebuild(eventId ?? undefined),
  syncGateway: () => syncDenied(),
  releaseFromGateway: (refs) => releaseDenied(refs),
};

export const stillHidden = (eventId: string): boolean => eventVerdict(eventId) !== "open";

/** Finishes what a restart or an outage cut short, and keeps the gateway's list in step. */
export function startTakedowns(): void {
  let running = false;
  const pass = async (sync: boolean) => {
    if (running) return;
    running = true;
    try {
      await finishTakedowns(liveTakedownDeps);
      if (sync || denySyncDue()) await syncDenied();
    } catch (err) {
      console.error("[takedowns] pass failed:", err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void pass(true), 20_000).unref();
  setInterval(() => void pass(false), 60_000).unref();
  // Often, because a gateway that lost its copy shows everything again until this runs.
  setInterval(() => void pass(true), 5 * 60_000).unref();
}
