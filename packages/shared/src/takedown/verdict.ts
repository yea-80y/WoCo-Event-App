/**
 * What WoCo's server answers about something it may have taken down.
 *
 * The app reads events and profiles straight from Swarm, where nothing can be removed, so it
 * asks this beside its own read. `unknown` = the server cannot read its list just now. No
 * answer at all means show it: a page must not depend on our server being up.
 */

export type ContentVerdict = "open" | "removed" | "unknown";

/** The `code` on every refusal, so a client can tell "taken down" from "not found" or "cancelled". */
export const CONTENT_REMOVED = "CONTENT_REMOVED";
export const ACCOUNT_BLOCKED = "ACCOUNT_BLOCKED";
/**
 * `GET /api/events/:id` alone, for an event that was deleted or taken down. A published event page
 * carries its own copy of the event and keeps the code it was published with: this is the one answer
 * on which every such page stops showing it. Never rename it.
 */
export const EVENT_GONE = "EVENT_GONE";
/** With a 503: the list cannot be read. Try again; never treat it as removed. */
export const CONTENT_UNCHECKED = "CONTENT_UNCHECKED";

export const EVENT_REMOVED_TEXT = "This event has been removed.";
export const SITE_REMOVED_TEXT = "This website has been removed.";
export const CONTENT_UNCHECKED_TEXT = "This can't be shown right now. Try again shortly.";
export const SALES_UNCHECKED_TEXT = "Ticket sales are temporarily unavailable";
export const ACCOUNT_BLOCKED_TEXT =
  "WoCo has limited this account, so it can't publish or sell. Your tickets and your sign-in still work.";
