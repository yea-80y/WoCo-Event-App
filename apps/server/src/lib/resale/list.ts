/**
 * Putting a ticket up for resale, and taking it down. The rules are in eligible.ts.
 *
 * A guest starts from the ticket itself: its code proves they have it, never that they
 * paid. A ticket email gets forwarded round a group, so the server then asks the purchase
 * inbox, and only that answer lists the ticket. An account it is saved to needs no email.
 */

import { parseTicketQr } from "@woco/shared";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { errorClass } from "../http/error-class.js";
import type { TicketSale } from "../stripe/ticket-sales.js";
import { cardUse } from "./card-limit.js";
import { confirmEmail, listedEmail, type ResaleEmail, type ResaleEmailInput } from "./emails.js";
import { CorrectedAddressMissing } from "../ticket-hold/contact.js";
import { isOver, listingRefusal, maySell, no, resellable, stoppedForGood, type EligibleDeps, type Refusal, type Resellable } from "./eligible.js";
import type { ListingFate } from "./resales.js";
import type { ListedBy, NewListing, ResaleListing } from "./store.js";
import { LIST_TTL_MS, mintResaleToken, readResaleToken } from "./token.js";

export interface ListDeps extends EligibleDeps {
  /** The address that signed this ticket, lowercase; null when the signature is not one. */
  ticketSigner(ticket: { onChainEventId: string; seriesId: string; edition: number; sig: string }): string | null;
  /** The sale's buyer, as corrected by the organiser. Throws on transport. */
  buyerEmail(sessionId: string, account: string): Promise<string | null>;
  isUnreachable(email: string): boolean;
  maskEmail(email: string): string | null;
  send(to: string, mail: ResaleEmail, context: Record<string, string>): Promise<void>;
  /** The page an email's link opens. */
  linkFor(token: string): string;
  /** Without an event: every listing there is. */
  listingsReadable(eventId?: string): boolean;
  listingFor(eventId: string, seriesId: string, slot: number): ResaleListing | null;
  getListing(id: string): ResaleListing | null;
  openListings(): ResaleListing[];
  newestListing(eventId: string, seriesId: string, slot: number): ResaleListing | null;
  pruneListings(now: number): number;
  openListing(l: NewListing, now: number): ResaleListing | null;
  closeListing(id: string, closedFor: string, now: number): boolean;
  /** Coming down, or (null) staying up after all. */
  setWinding(id: string, why: string | null, now: number): boolean;
  /** Take down those coming down that no buyer's hold needs. */
  settleWinding(eventId: string, seriesId: string): Promise<void>;
  /** Seats held by buyers who were given listed tickets, and when the last of those holds can have ended. */
  holdsOnReturns(eventId: string, seriesId: string): { seats: number; until: number };
  /** The records of who bought whose ticket at this event (resales.ts). */
  resalesReadable(eventId: string): boolean;
  /** Tickets one card may have resold for one event. Null = no limit, and no card is read. */
  cardLimit: number | null;
  /** The tag, at this event, of the card that paid for this sale (card-limit.ts). Throws on transport. */
  sellerCard(sale: TicketSale, eventId: string): Promise<string>;
  liveListings(): ResaleListing[];
  soldForCard(tag: string, eventId: string, now: number): Array<{ listingId: string }> | null;
  dropCardTags(now: number): number;
  /** Whether an order has this listing's ticket. Null when that cannot be read. */
  fateOfListing(l: Pick<ResaleListing, "id" | "eventId">): ListingFate | null;
}

const DAY = 24 * 60 * 60_000;
/** Emails about one ticket: enough for a mislaid one, too few to pester anybody with. */
const mails = new SlidingWindowLimiter([{ limit: 3, windowMs: 60 * 60_000 }, { limit: 8, windowMs: DAY }]);
/** And about one whole order (at most ten tickets). */
const orderMails = new SlidingWindowLimiter([{ limit: 20, windowMs: DAY }]);
/** No event sells further ahead: a listing this old is for one that can never be read again. */
export const MAX_LISTED_MS = 400 * DAY;
/** Times one order's tickets can be put up: each is a file kept for good. */
const listings = new SlidingWindowLimiter([{ limit: 40, windowMs: DAY }]);

/** What a holder is told about their ticket. */
export interface TicketResale {
  eventId: string;
  seriesId: string;
  edition: number;
  /** Up for resale now. */
  listed: boolean;
  /** Its seller took it down, and somebody was already paying: still `listed`, for them alone. */
  comingDown?: true;
  /** Why it cannot be put up; absent when it can. */
  refusal?: { code: string; error: string };
  /** `email` = the purchase inbox is asked first. */
  via?: "account" | "email";
  /** What goes back to the card that paid. */
  refundMinor?: number;
  currency?: string;
  closesAt?: string;
}

const view = (t: Resellable, listed: boolean): TicketResale => ({
  eventId: t.eventId,
  seriesId: t.seriesId,
  edition: t.slot + 1,
  listed,
  via: t.account ? "account" : "email",
  refundMinor: t.unitPriceMinor,
  currency: t.sale.currency,
  closesAt: new Date(t.closesAtMs).toISOString(),
});

/** The ticket a presented code really is: the address that signed it is the one this ticket has now. */
function presented(deps: ListDeps, raw: unknown): { eventId: string; seriesId: string; slot: number } | Refusal {
  const qr = typeof raw === "string" && raw.length <= 1_000 ? parseTicketQr(raw) : null;
  if (!qr) return no(400, "BAD_TICKET", "That isn't a WoCo ticket.");
  if (!deps.salesReadable()) return no(503, "UNREADABLE", "Can't check this ticket right now. Try again shortly.");
  const slot = qr.edition - 1;
  const onChainEventId = deps.saleHolding(qr.eventId, qr.seriesId, slot)?.onChainEventId;
  const owner = deps.issuedOwner(qr.eventId, qr.seriesId, slot)?.toLowerCase();
  const signer = onChainEventId ? deps.ticketSigner({ onChainEventId, seriesId: qr.seriesId, edition: qr.edition, sig: qr.sig }) : null;
  if (!owner || signer !== owner) return no(404, "NO_TICKET", "This ticket isn't valid any more, or isn't one of ours.");
  return { eventId: qr.eventId, seriesId: qr.seriesId, slot };
}

const refusalView = (at: { eventId: string; seriesId: string; slot: number }, listed: boolean, r: Refusal): TicketResale => ({
  eventId: at.eventId, seriesId: at.seriesId, edition: at.slot + 1, listed, refusal: { code: r.code, error: r.error },
});

/** Whoever holds a ticket, by its code or in their account, need not be who paid: the payer's money and details are not theirs to read. */
const PAYERS_BUSINESS = new Set(["DISPUTED", "PART_REFUNDED", "ORDER_ERASED", "CARD_LIMIT"]);
const forHolder = (r: Refusal): Refusal => (PAYERS_BUSINESS.has(r.code) ? no(409, "NOT_RESELLABLE", "This ticket can't be resold.") : r);

/** Where a presented ticket stands. */
export async function ticketStatus(deps: ListDeps, qr: unknown): Promise<{ ok: true; data: TicketResale } | Refusal> {
  const at = presented(deps, qr);
  if ("ok" in at) return at;
  return { ok: true, data: await standing(deps, at) };
}

async function standing(deps: ListDeps, at: { eventId: string; seriesId: string; slot: number }): Promise<TicketResale> {
  const t = await resellable(deps, at.eventId, at.seriesId, at.slot);
  const l = deps.listingFor(at.eventId, at.seriesId, at.slot), listed = l !== null;
  return { ...(t.ok ? view(t, listed) : refusalView(at, listed, forHolder(t))), ...(l?.winding ? { comingDown: true as const } : {}) };
}

/** Tickets saved to this account. */
export async function accountTickets(deps: ListDeps, tickets: Array<{ eventId: string; seriesId: string; edition: number }>): Promise<TicketResale[]> {
  const out: TicketResale[] = [];
  for (const t of tickets) out.push(await standing(deps, { eventId: t.eventId, seriesId: t.seriesId, slot: t.edition - 1 }));
  return out;
}

const mailInput = (t: Resellable, link: string): ResaleEmailInput => ({
  title: t.event.title, seriesName: t.seriesName, edition: t.slot + 1, unitPriceMinor: t.unitPriceMinor, currency: t.sale.currency, closesAtMs: t.closesAtMs, link,
});

/** Ask the purchase inbox whether this ticket may go up. */
export async function requestListing(deps: ListDeps, qr: unknown): Promise<{ ok: true; data: { sentTo: string | null } } | Refusal> {
  const at = presented(deps, qr);
  if ("ok" in at) return at;
  const t = await resellable(deps, at.eventId, at.seriesId, at.slot);
  if (!t.ok) return forHolder(t);
  const who = maySell(t, { kind: "payer" });
  if (who) return who;
  const l = deps.listingFor(t.eventId, t.seriesId, t.slot);
  if (l && (!l.winding || l.state !== "open")) return no(409, "ALREADY_LISTED", "This ticket is already up for resale.");
  let to: string | null;
  try {
    to = await deps.buyerEmail(t.sale.sessionId, t.sale.connectedAccountId);
  } catch (err) {
    console.error(`[resale] ${t.sale.sessionId}: the purchase address could not be read:`, errorClass(err));
    if (!(err instanceof CorrectedAddressMissing)) return no(503, "UNREADABLE", "Can't send the confirmation right now. Try again shortly.");
    to = null;
  }
  if (!to || deps.isUnreachable(to)) return no(409, "NO_INBOX", "We can't reach the email address this ticket was bought with. Ask the organiser to correct it.");
  if (!mails.allow(`${t.sale.sessionId}|${t.slot}`, deps.now()) || !orderMails.allow(t.sale.sessionId, deps.now())) return no(429, "RATE_LIMITED", "We've already sent this a few times. Check your spam folder, or try again later.");
  const token = mintResaleToken({ act: "list", eventId: t.eventId, seriesId: t.seriesId, slot: t.slot, owner: t.owner, inbox: inboxOf(t), exp: deps.now() + LIST_TTL_MS });
  try {
    await deps.send(to, confirmEmail(mailInput(t, deps.linkFor(token))), { kind: "resale-confirm", eventId: t.eventId });
  } catch (err) {
    console.error(`[resale] ${t.sale.sessionId}: the confirmation email failed:`, errorClass(err));
    return no(502, "SEND_FAILED", "The email couldn't be sent. Try again shortly.");
  }
  return { ok: true, data: { sentTo: deps.maskEmail(to) } };
}

/** Which correction of the buyer's address a link was sent under; empty = none. */
const inboxOf = (t: Resellable) => t.sale.contact?.toHash ?? "";

const sameDecider = (a: ListedBy, b: ListedBy) => a.kind === "payer" ? b.kind === "payer" : b.kind === "account" && a.account.toLowerCase() === b.account.toLowerCase();

/** Whether an order has it: its record decides, whatever the listing says yet. */
function taken(deps: ListDeps, l: ResaleListing): Refusal | null {
  const f = deps.fateOfListing(l);
  if (!f) return no(503, "UNREADABLE", "Can't check this ticket right now. Try again shortly.");
  if (l.state === "matched" || f.kind === "buying") return no(409, "BEING_BOUGHT", "Someone is buying this ticket right now.");
  return f.kind === "gone" ? no(409, "SOLD", "This ticket has already been sold.") : null;
}

const unreadable = () => no(503, "UNREADABLE", "Can't put tickets up for resale right now. Try again shortly.");

/** The ticket as it stands, and where cards are counted the one its refund would go to. The ticket is read again after Stripe answers. */
async function withCard(deps: ListDeps, eventId: string, seriesId: string, slot: number): Promise<{ ok: true; t: Resellable; card?: string } | Refusal> {
  const before = await resellable(deps, eventId, seriesId, slot);
  if (!before.ok) return before;
  if (deps.cardLimit === null) return { ok: true, t: before };
  let card: string;
  try {
    card = await deps.sellerCard(before.sale, eventId);
  } catch (err) {
    console.error(`[resale] ${before.sale.sessionId}: the card that paid could not be read:`, errorClass(err));
    return unreadable();
  }
  const t = await resellable(deps, eventId, seriesId, slot);
  if (!t.ok) return t;
  return t.sale.sessionId === before.sale.sessionId ? { ok: true, t, card } : unreadable();
}

/** No await between the last check and the record: `t` is still true when the listing is made. */
function put(deps: ListDeps, t: Resellable, by: ListedBy, sellerCard?: string): ResaleListing | Refusal {
  const who = maySell(t, by) ?? stoppedForGood(deps, t.eventId);
  if (who) return who;
  const already = deps.listingFor(t.eventId, t.seriesId, t.slot);
  const busy = already && taken(deps, already);
  if (busy) return busy;
  if (already && already.owner === t.owner && already.sessionId === t.sale.sessionId && already.unitPriceMinor === t.unitPriceMinor && sameDecider(already.by, by)) {
    // They changed their mind again.
    return !already.winding || deps.setWinding(already.id, null, deps.now()) ? already : no(503, "NOT_RECORDED", "Couldn't put this ticket up. Try again shortly.");
  }
  if (!deps.listingsReadable(t.eventId) || !deps.resalesReadable(t.eventId)) return unreadable();
  if (sellerCard !== undefined && deps.cardLimit !== null) {
    const sold = deps.soldForCard(sellerCard, t.eventId, deps.now());
    if (!sold) return unreadable();
    if (cardUse(sellerCard, deps.liveListings(), sold, already?.id) >= deps.cardLimit) {
      return no(409, "CARD_LIMIT", `Up to ${deps.cardLimit} tickets bought with one card can be resold for one event, counting the ones up for resale now.`);
    }
  }
  if (!listings.allow(t.sale.sessionId, deps.now())) return no(429, "RATE_LIMITED", "This has been put up and taken down too many times today.");
  // Put up by somebody who no longer decides, or for the ticket as it was: it could never sell.
  if (already && !deps.closeListing(already.id, "REPLACED", deps.now())) return no(503, "NOT_RECORDED", "Couldn't put this ticket up. Nothing was changed. Try again shortly.");
  const l = deps.openListing({
    eventId: t.eventId, seriesId: t.seriesId, slot: t.slot, owner: t.owner, sessionId: t.sale.sessionId,
    unitPriceMinor: t.unitPriceMinor, currency: t.sale.currency, by, ...(sellerCard !== undefined ? { sellerCard } : {}),
  }, deps.now());
  return l ?? no(503, "NOT_RECORDED", "Couldn't put this ticket up. Try again shortly.");
}

function savedTo(deps: ListDeps, account: string, at: { eventId: string; seriesId: string; edition: number }): Refusal | null {
  if (!deps.salesReadable()) return no(503, "UNREADABLE", "Can't check this ticket right now. Try again shortly.");
  return deps.bindingOf(at.eventId, at.seriesId, at.edition)?.parentAddress.toLowerCase() === account.toLowerCase()
    ? null
    : no(403, "NOT_YOURS", "This ticket isn't saved to your account.");
}

/** Not finding a listing is an answer only when every one it could be was read. */
const noListing = (deps: ListDeps, eventId?: string): Refusal | null =>
  deps.listingsReadable(eventId) ? null : no(503, "UNREADABLE", "Can't check this right now, so this ticket may still be up. Try again shortly.");

export async function listFromAccount(deps: ListDeps, account: string, at: { eventId: string; seriesId: string; edition: number }): Promise<{ ok: true; data: TicketResale } | Refusal> {
  // First: any other answer would tell a stranger who came, and whose payment went wrong.
  const notYours = savedTo(deps, account, at);
  if (notYours) return notYours;
  const r = await withCard(deps, at.eventId, at.seriesId, at.edition - 1);
  if (!r.ok) return forHolder(r);
  const t = r.t, l = put(deps, t, { kind: "account", account }, r.card);
  return "ok" in l ? forHolder(l) : { ok: true, data: view(t, true) };
}

/** The payer's answer from their inbox. */
export async function followLink(deps: ListDeps, raw: unknown): Promise<{ ok: true; data: { act: "list" | "withdraw"; ticket?: TicketResale; withdraw?: string; comesDownBy?: string } } | Refusal> {
  const token = readResaleToken(raw, deps.now());
  if (token === "expired") return no(410, "EXPIRED", "This link has expired. Start again from your ticket.");
  if (!token) return no(400, "BAD_LINK", "This link isn't valid.");
  if (token.act === "withdraw") {
    const l = deps.getListing(token.listingId);
    if (!l) return noListing(deps) ?? no(404, "NO_LISTING", "This ticket isn't up for resale.");
    const down = await takeDown(deps, l);
    return down.ok ? { ok: true, data: { act: "withdraw", ...down.data } } : down;
  }
  const r = await withCard(deps, token.eventId, token.seriesId, token.slot);
  if (!r.ok) return r;
  const t = r.t;
  if (t.owner !== token.owner) return no(409, "TICKET_CHANGED", "This ticket has changed since that email. Start again from your newest ticket email.");
  if (inboxOf(t) !== token.inbox) return no(409, "INBOX_CHANGED", "This order's email address has changed since that email. Start again from your ticket.");
  const now = deps.listingFor(t.eventId, t.seriesId, t.slot), had = now !== null && !now.winding;
  // Pressed twice, the listing it made is still up. Once that is down, or coming down, only a new email puts it back.
  const last = deps.newestListing(t.eventId, t.seriesId, t.slot);
  if (!had && last && Date.parse(last.upAt ?? last.createdAt) >= token.exp - LIST_TTL_MS) return no(409, "LINK_USED", "This link has been used. Start again from your ticket.");
  const l = put(deps, t, { kind: "payer" }, r.card);
  if ("ok" in l) return l;
  const withdraw = mintResaleToken({ act: "withdraw", listingId: l.id });
  // Listed whatever becomes of this email: the page shows the same link.
  if (!had) {
    void deps.buyerEmail(t.sale.sessionId, t.sale.connectedAccountId)
      .then((to) => (to ? deps.send(to, listedEmail(mailInput(t, deps.linkFor(withdraw))), { kind: "resale-listed", eventId: t.eventId }) : undefined))
      .catch((err) => console.error(`[resale] ${t.sale.sessionId}: the "it's up" email failed:`, errorClass(err)));
  }
  return { ok: true, data: { act: "list", ticket: view(t, true), withdraw } };
}

/** `comesDownBy`: somebody holds it and may be paying. It is off sale to everybody else, and gone by then unless they buy it. */
type Down = { ok: true; data: { comesDownBy?: string } };

async function takeDown(deps: ListDeps, l: ResaleListing, why = "WITHDRAWN"): Promise<Down | Refusal> {
  const state = (now: ResaleListing): Down | Refusal | null =>
    now.state === "closed" ? (now.closedFor === "SOLD" ? no(409, "SOLD", "This ticket has already been sold.") : { ok: true, data: {} }) : taken(deps, now);
  const before = state(l);
  if (before) return before;
  const failed = no(503, "NOT_RECORDED", "Couldn't take this ticket down. Try again shortly.");
  if (deps.holdsOnReturns(l.eventId, l.seriesId).seats === 0) return deps.closeListing(l.id, why, deps.now()) ? { ok: true, data: {} } : failed;
  if (!deps.setWinding(l.id, why, deps.now())) return failed;
  await deps.settleWinding(l.eventId, l.seriesId);
  const after = deps.getListing(l.id);
  return (after && state(after)) ?? { ok: true, data: { comesDownBy: new Date(deps.holdsOnReturns(l.eventId, l.seriesId).until).toISOString() } };
}

/**
 * This ticket is about to be saved to an account or given a new code, and its listing dies with that.
 * False = somebody is buying it, or is holding it and may be: not now.
 */
export async function offSaleFor(deps: ListDeps, at: { eventId: string; seriesId: string; slot: number }, why: string): Promise<boolean> {
  const l = deps.listingFor(at.eventId, at.seriesId, at.slot);
  if (!l) return true;
  const down = await takeDown(deps, l, why);
  return down.ok && !down.data.comesDownBy;
}

/** Whoever holds the ticket may take it down, whoever put it up. */
export async function withdrawFromAccount(deps: ListDeps, account: string, at: { eventId: string; seriesId: string; edition: number }): Promise<Down | Refusal> {
  const notYours = savedTo(deps, account, at);
  if (notYours) return notYours;
  const l = deps.listingFor(at.eventId, at.seriesId, at.edition - 1);
  return l ? takeDown(deps, l) : noListing(deps, at.eventId) ?? { ok: true, data: {} };
}

/** Listings of events whose resale read as over in the last pass. One read can be of an older version of the event. */
let over = new Set<string>();

/** Take down every listing that may no longer sell. One that could not be checked is left for the next pass. */
export async function closeStaleListings(deps: ListDeps): Promise<number> {
  let closed = 0;
  // Each event read once a pass, however many of its tickets are up.
  const events = new Map<string, ReturnType<ListDeps["getEvent"]>>();
  const once: ListDeps = {
    ...deps,
    getEvent: (id) => {
      const read = events.get(id) ?? deps.getEvent(id);
      events.set(id, read);
      return read;
    },
  };
  deps.pruneListings(deps.now());
  deps.dropCardTags(deps.now());
  const overNow = new Set<string>();
  for (const l of deps.openListings()) {
    let r = await listingRefusal(once, l).catch(() => no(503, "UNREADABLE", ""));
    if (deps.now() - Date.parse(l.createdAt) > MAX_LISTED_MS) r = no(409, "EXPIRED", "");
    // Resale is open again, so this one is too - unless its seller took it down meanwhile.
    if (!r && isOver(deps.getListing(l.id)?.winding?.why ?? "")) deps.setWinding(l.id, null, deps.now());
    // Taken by an order while this looked: that order decides now.
    if (!r || r.status === 503 || deps.getListing(l.id)?.state !== "open" || deps.fateOfListing(l)?.kind !== "free") continue;
    if (isOver(r.code)) {
      overNow.add(l.id);
      // Its seller may have taken it down while this looked, and that reason outlasts resale opening again.
      if (over.has(l.id) && !deps.getListing(l.id)?.winding) deps.setWinding(l.id, r.code, deps.now());
    } else if (deps.closeListing(l.id, r.code, deps.now())) closed++;
  }
  over = overNow;
  const coming = deps.openListings().filter((l) => l.winding);
  for (const at of new Map(coming.map((l) => [`${l.eventId}|${l.seriesId}`, l])).values()) await deps.settleWinding(at.eventId, at.seriesId);
  closed += coming.filter((l) => deps.getListing(l.id)?.state === "closed").length;
  return closed;
}
