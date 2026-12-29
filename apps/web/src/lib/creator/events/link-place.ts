import type { PlaceResult } from "../../geo/photon.js";
import type { LinkPlace } from "./event-drafts.js";

/**
 * What the map found for a link's own words, called what the link calls it. The map often knows
 * where a place is and not its name: a road, a house number or the town. A place it does name is
 * left as it is: the organiser chose that one.
 */
export function withLinkNames(found: PlaceResult, link: LinkPlace): PlaceResult {
  if (found.venue || !link.venue) return found;
  const said = link.address ?? "";
  // The link's address has the house number; one on another road is not where they pointed.
  const same = !found.address || said.toLowerCase().includes(found.address.toLowerCase());
  return { ...found, venue: link.venue, address: same && said ? said : found.address };
}
