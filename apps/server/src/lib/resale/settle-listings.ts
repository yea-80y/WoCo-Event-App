/**
 * Makes each listing agree with the rows of the orders that took it (resales.ts), which decide:
 * the two files are written one after the other, and a crash or a full disk can fall between.
 *
 *   being bought        -> matched
 *   the buyer has it    -> closed
 *   it fell through     -> open again, or closed for the reason it may not sell
 *   matched, and no row -> left alone: the row comes first, so its file was lost, and the
 *                          ticket may be the buyer's by now
 *
 * Safe to run at any time, and with no await inside: nothing is claimed or taken down meanwhile.
 */

import { listingFates, resalesOfBuyer } from "./resales.js";
import { closeListing, endMatch, listingsReadable, liveListings, matchListing, type ResaleListing } from "./store.js";

/** Why the ticket may not sell to anybody, as the order that gave it up found. */
const closeAs = (l: ResaleListing): string | null =>
  resalesOfBuyer(l.matchedBy!.sessionId).filter((r) => r.listingId === l.id).pop()?.closeAs ?? null;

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
    else if (l.state === "matched") done = endMatch(l.id, closeAs(l), now);
    if (done) changed++;
  }
  return changed;
}
