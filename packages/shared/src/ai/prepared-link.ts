/** The links an AI may hand back, whatever they prepare: another job is another route here. */
import { EVENT_LINK_FIELDS, EVENT_LINK_ROUTE } from "../event/event-link.js";
import { EMAIL_LINK_FIELDS, EMAIL_LINK_ROUTE } from "../marketing/email-link.js";
import { SITE_LINK_FLOW, SITE_LINK_LOOK, SITE_LINK_ROUTE } from "../site/site-link.js";
import { linkFieldsIn } from "./link-text.js";

const KINDS: readonly { route: string; fields: readonly string[] }[] = [
  { route: SITE_LINK_ROUTE, fields: [...SITE_LINK_LOOK, "colors", ...SITE_LINK_FLOW] },
  { route: EVENT_LINK_ROUTE, fields: EVENT_LINK_FIELDS },
  { route: EMAIL_LINK_ROUTE, fields: EMAIL_LINK_FIELDS },
];

/** `to`: where in the app the link leads, its fields included. `broken`: why it is not opened, in words for the person. */
export type PreparedLink = { to: string } | { broken: string };

/** The link inside a pasted message; null when there is none. */
export function preparedLinkIn(pasted: string): PreparedLink | null {
  // Of two in one message, the first.
  const at = (route: string) => (pasted.indexOf(`#${route}?`) + 1 || Infinity);
  const { route, fields } = KINDS.reduce((a, b) => (at(b.route) < at(a.route) ? b : a));
  const found = linkFieldsIn(pasted, route, fields);
  if (!found) return null;
  if (found.broken) return { broken: "This link has a space in it, so part of it would be lost. Ask your AI for the link again, with no spaces." };
  return { to: `${route}?${found.query}` };
}
