/** The links an AI may hand back, whatever they prepare: another job is another route here. */
import { EVENT_LINK_ROUTE } from "../event/event-link.js";
import { SITE_LINK_ROUTE } from "../site/site-link.js";
import { linkFieldsIn } from "./link-text.js";

/** Where in the app the link inside a pasted message leads, its fields included; null when there is none. */
export function preparedLinkIn(pasted: string): string | null {
  // Of two in one message, the first.
  const at = (route: string) => (pasted.indexOf(`#${route}?`) + 1 || Infinity);
  const route = [SITE_LINK_ROUTE, EVENT_LINK_ROUTE].reduce((a, b) => (at(b) < at(a) ? b : a));
  const fields = linkFieldsIn(pasted, route);
  return fields === null ? null : `${route}?${fields}`;
}
