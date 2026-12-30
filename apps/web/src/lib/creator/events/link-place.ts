import type { PlaceResult } from "../../geo/photon.js";
import type { LinkPlace } from "./event-drafts.js";

/** Whole words, in order: "21 Mill Lane" does not hold "1 Mill Lane". */
function holds(text: string, part: string): boolean {
  const words = (s: string) => ` ${s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ")} `;
  return words(text).includes(words(part));
}

/**
 * What the map found for a link's own words, called what the link calls it. The map often knows
 * where a place is and not its name: a road, a house number or the town. A place it does name is
 * left as it is: the organiser chose that one.
 */
export function withLinkNames(found: PlaceResult, link: LinkPlace): PlaceResult {
  if (found.venue || !link.venue) return found;
  // Another town is another place, whatever its road is called.
  if (found.city && link.city && !holds(link.city, found.city) && !holds(found.city, link.city)) return found;
  const said = link.address ?? "";
  // The link's address has the house number; one on another road is not where they pointed.
  const same = !found.address || holds(said, found.address);
  return { ...found, venue: link.venue, address: same && said ? said : found.address };
}
