/**
 * Makes each listing agree with the rows of the orders that took it (resales.ts), which decide:
 * the two files are written one after the other, and a crash or a full disk can fall between.
 *
 *   being bought        -> matched
 *   the buyer has it    -> closed
 *   it fell through     -> open again, or closed for the reason it may not sell
 *   matched, and no row -> left alone: the row comes first, so its file was lost, and the
 *                          ticket may be the buyer's by now. Health alarms
 *
 * Safe to run at any time, and with no await inside: nothing is claimed or taken down meanwhile.
 */

import { listingFates } from "./resales.js";
import { closeListing, endMatch, listingsReadable, liveListings, matchListing, resaleListingsHealth } from "./store.js";

const reported = new Set<string>();

/** Returns how many listings changed. Nothing changes while any of the records cannot be read. */
export function settleListings(now = Date.now()): number {
  const fates = listingsReadable() ? listingFates() : null;
  if (!fates) return 0;
  let changed = 0;
  for (const l of liveListings()) {
    const f = fates.get(l.id);
    if (!f) {
      if (l.state === "matched" && !reported.has(l.id)) {
        reported.add(l.id);
        console.error(`[resale-listings] ${l.id} is being bought by ${l.matchedBy?.sessionId}, and there is no record of that resale: left off sale`);
      }
      continue;
    }
    let done = false;
    if (f.kind === "buying") done = l.matchedBy?.sessionId !== f.buyer && matchListing(l.id, f.buyer, now);
    else if (f.kind === "gone") done = l.state === "matched" ? endMatch(l.id, f.why, now) : closeListing(l.id, f.why, now);
    else if (l.state === "matched") done = endMatch(l.id, f.why ?? null, now);
    else if (f.why) done = closeListing(l.id, f.why, now);
    if (done) changed++;
  }
  return changed;
}

/** With the listings whose resale record is lost: nothing here can end those, and their seller cannot take them down. */
export function listingsHealth() {
  const h = resaleListingsHealth();
  const fates = listingFates();
  // Unreadable rows raise their own alarm (`resales`).
  const lost = fates ? liveListings().filter((l) => l.state === "matched" && !fates.has(l.id)).length : 0;
  return { ...h, ok: h.ok && lost === 0, lost };
}
