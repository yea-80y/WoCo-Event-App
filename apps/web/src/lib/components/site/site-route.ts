import { knownEvent } from "./event-at-address.js";
import { eventCodeAtAddress, eventFile, eventsPageSlug, hasPageAddresses, isSiteAddress, pageFile, pageUrl, siteLink, slugAtAddress } from "./site-links.js";

/** What a published site shows at an address, and where its links and Back lead. Apart from MultiSiteApp so that it is tested. */
export type Route =
  | { type: "page"; slug: string }
  | { type: "event"; eventId: string; seats?: string }
  | { type: "find-event"; code: string }
  | { type: "privacy"; eventId?: string }
  | { type: "shop-order"; shopId: string; code: string };

/** The route after the `#`. */
export function hashRoute(): Route {
  const h = (window.location.hash.replace(/^#/, "") || "/").split("?")[0]!;
  const eventM = h.match(/^\/events\/([^/]+)$/);
  if (eventM) return { type: "event", eventId: eventM[1]! };
  // A seated ticket type's seat map, over its event page (docs/SEATING.md).
  const seatsM = h.match(/^\/events\/([^/]+)\/seats\/([^/]+)$/);
  if (seatsM) return { type: "event", eventId: seatsM[1]!, seats: seatsM[2]! };
  // The organiser's privacy notice: site-wide, or for one event (its footer link).
  if (h === "/privacy-notice") return { type: "privacy" };
  const noticeM = h.match(/^\/privacy-notice\/([^/]+)$/);
  if (noticeM) {
    try { return { type: "privacy", eventId: decodeURIComponent(noticeM[1]!) }; }
    catch { return { type: "privacy" }; }
  }
  const orderM = h.match(/^\/shop\/([^/]+)\/order\/([^/]+)$/);
  if (orderM) return { type: "shop-order", shopId: orderM[1]!, code: orderM[2]! };
  return { type: "page", slug: h || "/" };
}

function moveTo(url: string): void {
  if (url !== window.location.href) history.replaceState(history.state, "", new URL(url, window.location.href).href);
}

/** The route the address names. A page reached by another address (`#/about`, `/about/`) gets its own. */
export function readRoute(siteId: string): Route {
  if (!hasPageAddresses()) return hashRoute();
  let slug: string | null;
  let anchor = window.location.hash;
  // What is after the # wins: old links, a seat map, the privacy notice and the way back from Stripe.
  if (anchor.startsWith("#/")) {
    const r = hashRoute();
    // An event's old link gets its address; one that carries more (a seat map, the way back from Stripe) stays.
    if (r.type === "event" && anchor === `#/events/${r.eventId}`) {
      const file = eventFile(r.eventId);
      if (file !== null) moveTo(pageUrl(file) + window.location.search);
    }
    if (r.type !== "page") return r;
    slug = r.slug;
    anchor = "";
  } else {
    const code = eventCodeAtAddress();
    if (code) {
      const eventId = knownEvent(code, siteId);
      return eventId ? { type: "event", eventId } : { type: "find-event", code };
    }
    slug = slugAtAddress();
  }
  const file = slug === null ? null : pageFile(slug);
  if (file !== null) moveTo(pageUrl(file) + window.location.search + anchor);
  return { type: "page", slug: slug ?? "/" };
}

/** Go to one of this site's own addresses. The entry is marked, so Back on an event knows there is a page of ours behind it. */
export function openAddress(to: string, siteId: string): Route {
  if (to !== window.location.href) history.pushState({ wocoFrom: "site" }, "", new URL(to, window.location.href).href);
  return readRoute(siteId);
}

/**
 * Back from an event: to where the visitor was on this site (null: the browser goes there), or to
 * its events when they came from elsewhere.
 */
export function leaveEvent(siteId: string): Route | null {
  if (hasPageAddresses() && history.state?.wocoFrom !== "site") return openAddress(siteLink("#" + eventsPageSlug()), siteId);
  history.back();
  return null;
}

/** The address a click asks for when this site draws it itself; null leaves the click to the browser. */
export function clickedAddress(e: MouseEvent): string | null {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null;
  const a = (e.target as Element | null)?.closest?.("a");
  return a && !a.target && typeof a.href === "string" && isSiteAddress(a.href) ? a.href : null;
}

/** An event looked up by its code was found: shown only if the visitor is still waiting for that one. */
export const eventFound = (open: Route, code: string, eventId: string): Route =>
  open.type === "find-event" && open.code === code ? { type: "event", eventId } : open;
