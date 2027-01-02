/**
 * Every route that reads an event or a website either asks whether WoCo has taken it down, or is listed here as
 * one that must not: someone who paid still gets in, still sees their ticket and is still refunded.
 *
 * It reads the source, so a new route fails until somebody has chosen.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const READS = /\b(getEvent|getEventOnce|getEventForDisplayMemo|readEventDetails|getEventForOwner|getSettledEvent|listEvents|getCreatorEvents|readSiteEventsList|resolveOwnEventLocally|eventKeys|cancellationGate|readSiteConfig|resolveSiteConfig|resolveSiteConfigOrNull|resolveSiteEventSigner|getSiteTheme|getCreatorSites|readCreatorEvents|getEventsSnapshot|getEventBySigner|getEventForOwnerRead|readSale|resolveSeriesPayment)\(/;
const ASKS = /\b(eventRefusal|eventVerdict|siteVerdict|siteRefusal|listRefusal|accountVerdict|buildVerdict|withoutHidden|pageGate)\(|filter\(showable\)/;

const HOLDER = "somebody who paid: their ticket, their entry, their refund";
const OWN = "the organiser's own screen: it shows the mark, and they can put it right and appeal";

const ROUTES: Record<string, "asks" | string> = {
  "index.ts POST /api/payment/quote": "asks",
  "middleware/x402-payment.ts (top)": "asks",
  "routes/agent.ts USE /buy": "asks",
  "routes/agent.ts GET /events": "asks",
  "routes/agent.ts GET /events/:eventId": "asks",
  "routes/agent.ts POST /grant-params": "asks",
  "routes/agent.ts POST /quote": "asks, inside resolveSeriesPayment",
  "routes/agent.ts POST /buy": "asks, inside resolveSeriesPayment",
  "routes/attendee-gate.ts (top)": HOLDER,
  "routes/attendee-gate.ts GET /seats": HOLDER,
  "routes/attendee-gate.ts POST /token-info": HOLDER,
  "routes/broadcast-jobs.ts POST /jobs": "asks",
  "routes/checkin.ts (top)": HOLDER,
  "routes/checkin.ts GET /:eventId/pack": HOLDER,
  "routes/checkin.ts POST /:id/door-pass": HOLDER,
  "routes/checkin.ts POST /:id/door-pass/challenge": HOLDER,
  "routes/checkin.ts POST /:id/resale/stop": HOLDER,
  "routes/claims.ts (top)": "which marketing wording applies: asked for only once claim-status has let the event through",
  "routes/claims.ts GET /:eventId/series/:seriesId/claim-status": "asks",
  "routes/domains.ts POST /": "connects a domain; what it shows is asked on every visit (middleware/custom-domain.ts)",
  "routes/event-cancel.ts (top)": HOLDER,
  "routes/event-cancel.ts POST /:id/cancel": HOLDER,
  "routes/events.ts GET /": "asks",
  "routes/events.ts GET /mine": OWN,
  "routes/events.ts GET /by-creator/:address": "asks",
  "routes/events.ts GET /:id": "asks",
  "routes/events.ts GET /:id/owned": OWN,
  "routes/events.ts POST /discover": OWN,
  "routes/events.ts POST /:id/list": "asks",
  "routes/events.ts POST /:id/unlist": OWN,
  "routes/events.ts POST /:id/register-on-chain": "asks",
  "routes/ops.ts POST /events/:id/cancel": HOLDER,
  "routes/orders.ts GET /:id/orders/count": HOLDER,
  "routes/orders.ts POST /:id/orders/status": HOLDER,
  "routes/orders.ts GET /:id/orders": HOLDER,
  "routes/orders.ts GET /:id/attendee-keys": HOLDER,
  "routes/orders.ts POST /:id/webhook-relay": HOLDER,
  "routes/privacy-notice.ts GET /event/:eventId": "asks",
  "routes/privacy-notice.ts GET /site/:siteId": "asks",
  "routes/reservations.ts POST /:eventId/series/:seriesId/reserve": "asks",
  "routes/seat-moved.ts (top)": HOLDER,
  "routes/site.ts GET /:eventId/page-config": "asks",
  "routes/sites.ts (top)": "helpers: each route below asks for itself",
  "routes/sites.ts GET /mine": "asks, and marks it: the organiser's own list",
  "routes/sites.ts GET /:id": "asks",
  "routes/sites.ts GET /:id/events-full": "asks",
  "routes/sites.ts POST /": "asks",
  "routes/sites.ts POST /:id/deploy": "asks",
  "routes/sites.ts POST /:id/events": "asks",
  "routes/sites.ts POST /:id/contact": "asks",
  "routes/stripe.ts POST /prepare-order": "asks",
  "routes/stripe.ts POST /create-checkout": "asks",
  "routes/stripe.ts GET /checkout-status": HOLDER,
};

/** What reads an event outside a route. The same choice, by file. */
const LIBS: Record<string, "asks" | string> = {
  "lib/domains/site-ownership.ts": "whose website it is, to connect a domain; what the domain shows is asked on every visit",
  "lib/event/cancellations.ts": "the cancellation record itself",
  "lib/event/directory-snapshot.ts": "asks",
  "lib/event/event-details.ts": "a kept copy: the route asks before it reads one",
  "lib/event/ledger2-relay.ts": "the organiser's signed changes to supply and closing time",
  "lib/event/service.ts": "the read itself: asked at the edges, or the door would stop too",
  "lib/gate/check.ts": "whether an account may use WoCo, from tickets it holds",
  "lib/keyring/event-keys.ts": "the read itself",
  "lib/ledger3-mint/finish-live.ts": HOLDER,
  "lib/resale/door-list.ts": HOLDER,
  "lib/resale/door.ts": HOLDER,
  "lib/resale/eligible.ts": "asks, through `contentVerdict`, unless the buyer held it in time",
  "lib/resale/list.ts": "through eligible.ts",
  "lib/resale/match.ts": "a paid order finishes; nothing new can be held (reserve asks)",
  "lib/resale/opening.ts": "whether the organiser's own are gone: the page and reserve ask first",
  "lib/resale/trim.ts": "only lowers what is up for resale",
  "lib/resale/winding.ts": "takes a ticket off sale once nobody paying needs it",
  "lib/seating/seat-state-gate.ts": "which seats are free; the hold itself asks",
  "lib/site/pages-behind.ts": "asks",
  "lib/site/service.ts": "the read itself",
  "lib/site/site-event-copies.ts": "asks",
  "lib/site/site-events-list.ts": "a kept list, filtered per answer (withoutHidden)",
  "lib/stripe/fulfilment.ts": "a payment that got through is fulfilled, whatever has happened since",
  "lib/stripe/payout-release.ts": "asks",
  "lib/takedown/actions-live.ts": "asks",
  "lib/takedown/gate.ts": "asks",
  "lib/ticket-hold/contact-live.ts": HOLDER,
  "lib/ticket-hold/organiser-notice-live.ts": HOLDER,
  "lib/ticket-hold/resend-live.ts": HOLDER,
  "lib/ticket-hold/resend.ts": HOLDER,
  "lib/ticket-move/deliver.ts": HOLDER,
  "lib/ticket-move/live.ts": HOLDER,
  "lib/ticket-move/replace.ts": HOLDER,
};

const walk = (d: string): string[] =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/^import[\s\S]*?;$/gm, "");

const routes = new Map<string, boolean>();
const libs = new Map<string, boolean>();
for (const p of walk(SRC)) {
  const f = relative(SRC, p);
  const s = readFileSync(p, "utf8");
  // Reads of a contract's own `getEvent`, not of the page.
  if (f.startsWith("lib/chain/")) continue;
  if (f.startsWith("lib/")) {
    if (READS.test(code(s))) libs.set(f, ASKS.test(code(s)));
    continue;
  }
  const heads = [...s.matchAll(/^\s*(\w+)\.(get|post|put|delete|use)\(\s*"(\/[^"]*)"/gm)];
  const blocks: Array<[string, string]> = [
    [`${f} (top)`, s.slice(0, heads[0]?.index ?? s.length)],
    ...heads.map((h, i): [string, string] => [`${f} ${h[2].toUpperCase()} ${h[3]}`, s.slice(h.index, heads[i + 1]?.index ?? s.length)]),
  ];
  for (const [name, block] of blocks) if (READS.test(code(block))) routes.set(name, ASKS.test(code(block)));
}

test("the scan sees the routes it is about", () => {
  assert.ok(routes.size > 40, String(routes.size));
  assert.ok(routes.has("routes/events.ts GET /:id"));
});

for (const [what, found, table] of [["route", routes, ROUTES], ["module", libs, LIBS]] as const) {
  test(`every ${what} that reads an event is listed: asks, or why it must not`, () => {
    assert.deepEqual([...found.keys()].filter((n) => !(n in table)), [], "new: decide, wire it, then list it");
    assert.deepEqual(Object.keys(table).filter((n) => !found.has(n)), [], "gone: take it off the list");
  });

  test(`a ${what} listed as asking does, and the others do not`, () => {
    for (const [name, asks] of found) {
      if (table[name] === "asks") assert.ok(asks, `${name} must ask`);
      // Asking here would shut out a ticket holder, or hide an organiser's own event from them.
      else if (table[name] === HOLDER || table[name] === OWN) assert.ok(!asks, `${name} must not ask`);
    }
  });
}
