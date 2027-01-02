/**
 * Hash-based router with surface awareness (attendee vs creator).
 *
 * Route map (canonical → component-route alias kept for back-compat):
 *
 *   NEUTRAL surface
 *     /                            splitter (landing — funnels to organiser vs attendee)
 *     /legal, /legal/:doc          legal (privacy, terms, organiser-terms, dpa, cookies)
 *     /about                       about (how WoCo works — the technical companion)
 *     /privacy-notice/:eventId     privacy-notice (the ORGANISER's notice for an event - every checkout links here)
 *     /report, /report/:kind/:id    report (report an event, a website or a profile; or complain about WoCo)
 *     /ref/:token                  invite (an invite link: stores the invite, shows who sent it)
 *
 *   ATTENDEE surface
 *     /home                        member-home (a signed-in member's home)
 *     /contacts                    contacts (who a member invited and follows)
 *     /discover                    discover (events feed — was at /)
 *     /event/:id                   event
 *     /tickets   (and /my-tickets) profile, passport tab
 *     /verify                      verify
 *     /keep                        keep (private ticket receipts; the email link's secret is stripped first)
 *     /signup                      signup (email-CTA landing; ?gt= gate token)
 *     /profile, /profile/:addr     profile
 *     /account   (and /passkeys)   account (Account & security: sign-in, passkeys, devices, sessions;
 *                                  ?add-device = Profile's shortcut to the scanner)
 *     /shops/:id/tap               shop-tap (tap-to-pay activation)
 *     /shop/:shopId/order/:code    shop-order (Stripe return — success/cancel)
 *     /coaster/:subject            coaster (log a lap — reached by QR/link, not nav)
 *
 *   CREATOR surface
 *     /creator                          creator-home  (organiser dashboard)
 *     /creator/events                   dashboard-index
 *     /creator/events/new   (and /create) create
 *     /creator/events/:id               dashboard
 *     /creator/events/:id/embed         embed-setup
 *     /creator/sites        (and /build)  build (/creator/sites/new?…= opens a design written in a link, /creator/sites/sent/… one somebody sent)
 *     /creator/audience                 audience (?announce=:id after publishing; /creator/audience/email?…= opens an email written in a link)
 *     /creator/shops                    my-shops
 *     /creator/shops/:shopId            shop-editor
 *     /creator/shops/:shopId/pos        shop-pos
 *     /creator/payouts                  payouts
 *     /creator/privacy-notice           privacy-notice-editor
 *     /creator/profile/:addr            profile (creator surface)
 *     /creator/account                  account (creator surface; ?add-device as on /account)
 *     /dashboard, /dashboard/:id        dashboard-index / dashboard (legacy)
 *     /event/:id/dashboard              dashboard (legacy)
 *     /event/:id/embed                  embed-setup (legacy)
 *     /site-builder                     site-builder (the event form; ?draft=:id opens one started on this device)
 *     /stripe/return, /stripe/refresh   stripe-return / stripe-refresh
 */

import { FEATURES } from "@woco/shared";
import { RECOVERY_CODE_RAIL, RECOVERY_RAIL } from "../auth/backup-prompt.js";
import { restoreEscapedRoute } from "../browser/in-app-route.js";
import { installWeb3AuthRedirectCapture } from "../auth/web3auth-redirect.js";
import { holdKeepLink, stripKeepLink } from "../holding/keep-capture.js";

export type Surface = "neutral" | "attendee" | "creator";

let _route = $state("splitter");
let _params = $state<Record<string, string>>({});
let _surface = $state<Surface>("neutral");

function parseHash(): string {
  const hash = typeof window !== "undefined" ? window.location.hash : "";
  return hash.replace(/^#/, "") || "/";
}

interface Match {
  route: string;
  params: Record<string, string>;
  surface: Surface;
}

function matchRoute(pathWithQuery: string): Match {
  const qIdx = pathWithQuery.indexOf("?");
  const path = qIdx === -1 ? pathWithQuery : pathWithQuery.slice(0, qIdx);
  const query = qIdx === -1 ? "" : pathWithQuery.slice(qIdx + 1);

  // ── Neutral splitter (root landing) ──────────────────────────────────────
  if (path === "/" || path === "") return { route: "splitter", params: {}, surface: "neutral" };

  // ── Invite link — a screen of its own. `update()` has already stored the
  //    invite; the page reads the token back from the link for display ───────
  const refRoute = path.match(/^\/ref\/([^/?#]+)$/);
  if (refRoute) {
    let token = "";
    try {
      token = decodeURIComponent(refRoute[1]);
    } catch {
      // A malformed escape is a broken link: the page renders without an inviter.
    }
    return { route: "invite", params: { token }, surface: "neutral" };
  }

  // ── Legal documents (neutral: reachable pre-login, from emails, and from a
  //    checkout the buyer has not signed into) ──────────────────────────────
  const legalMatch = path.match(/^\/legal(?:\/([a-z-]+))?$/);
  if (legalMatch) {
    return { route: "legal", params: { doc: legalMatch[1] ?? "index" }, surface: "neutral" };
  }

  // ── Reporting (neutral: opened from an organiser's own website by someone with no account) ──
  const reportMatch = path.match(/^\/report(?:\/([a-z]+)\/([^/?#]+))?$/);
  if (reportMatch) {
    let id = "";
    try {
      id = decodeURIComponent(reportMatch[2] ?? "");
    } catch {
      // A malformed escape is a broken link: the page asks what the report is about instead.
    }
    return { route: "report", params: { kind: reportMatch[1] ?? "other", id }, surface: "neutral" };
  }

  if (path === "/about") return { route: "about", params: {}, surface: "neutral" };

  // ── The organiser's privacy notice for an event (neutral: opened in a new tab
  //    from a checkout the buyer has not signed into, the embed's included) ────
  const noticeMatch = path.match(/^\/privacy-notice\/([^/?#]+)$/);
  if (noticeMatch) {
    let id = "";
    try {
      id = decodeURIComponent(noticeMatch[1]);
    } catch {
      // A malformed escape is a broken link: the page says no confirmed notice was found.
    }
    return { route: "privacy-notice", params: { id }, surface: "neutral" };
  }

  // ── Creator surface (explicit /creator/* prefix) ─────────────────────────
  if (path === "/creator") return { route: "creator-home", params: {}, surface: "creator" };
  if (path === "/creator/events") return { route: "dashboard-index", params: {}, surface: "creator" };
  if (path === "/creator/events/new") {
    // With fields, an event prepared in a link. Kept in the address bar as it came: a reload
    // finds its draft again, and a chat app's own "Open in browser" carries it along.
    if (query.includes("=")) return { route: "site-builder", params: { link: query }, surface: "creator" };
    return { route: "create", params: {}, surface: "creator" };
  }
  if (path === "/creator/sites") return { route: "build", params: {}, surface: "creator" };
  // With fields, a website designed in a link; kept in the address bar like an event's.
  if (path === "/creator/sites/new") return { route: "build", params: query.includes("=") ? { link: query } : {}, surface: "creator" };
  // A finished website somebody sent: the secret that opens it, and the key of one sent to us for help.
  const sentMatch = path.match(/^\/creator\/sites\/sent\/([0-9a-f]{1,80}(?:-[0-9a-f]{32})?)$/);
  if (sentMatch) return { route: "build", params: { sent: sentMatch[1] }, surface: "creator" };
  if (path === "/creator/objects") return { route: "creator-objects", params: {}, surface: "creator" };
  if (path === "/creator/payouts") return { route: "payouts", params: {}, surface: "creator" };
  if (path === "/creator/privacy-notice") return { route: "privacy-notice-editor", params: {}, surface: "creator" };
  if (path === "/creator/audience") {
    // ?announce={eventId} — the post-publish prompt lands here with the
    // composer open and that event preselected.
    const announce = new URLSearchParams(query).get("announce");
    return { route: "audience", params: announce ? { announce } : {}, surface: "creator" };
  }
  // With fields, an email written in a link; kept in the address bar like an event's.
  if (path === "/creator/audience/email") return { route: "audience", params: query.includes("=") ? { link: query } : {}, surface: "creator" };
  if (path === "/creator/profile") return { route: "profile", params: {}, surface: "creator" };
  // Account & security from the organiser side stays on it (owner test 12-07: /account flipped the toggle).
  if (path === "/creator/account") {
    const addDevice = new URLSearchParams(query).has("add-device");
    return { route: "account", params: addDevice ? { addDevice: "1" } : {}, surface: "creator" };
  }

  // Shop rail is flagged off for launch (#124). Unresolved rather than
  // redirected: falling through to the splitter fallback below is what an
  // unknown path already does, so a bookmarked shop URL behaves like any other
  // dead link. `/creator/shops` moved down here to sit with the other two — no
  // route between its old position and this one matches that exact string.
  if (FEATURES.shopAllowed) {
    if (path === "/creator/shops") return { route: "my-shops", params: {}, surface: "creator" };

    const shopPosMatch = path.match(/^\/creator\/shops\/([^/]+)\/pos$/);
    if (shopPosMatch) return { route: "shop-pos", params: { shopId: shopPosMatch[1] }, surface: "creator" };

    const shopEditorMatch = path.match(/^\/creator\/shops\/([^/]+)$/);
    if (shopEditorMatch) return { route: "shop-editor", params: { shopId: shopEditorMatch[1] }, surface: "creator" };
  }

  const creatorSiteEventsMatch = path.match(/^\/creator\/sites\/([^/]+)\/events$/);
  if (creatorSiteEventsMatch) return { route: "site-events", params: { siteId: creatorSiteEventsMatch[1] }, surface: "creator" };

  const creatorEventEmbed = path.match(/^\/creator\/events\/(.+)\/embed$/);
  if (creatorEventEmbed) return { route: "embed-setup", params: { id: creatorEventEmbed[1] }, surface: "creator" };

  const creatorEventManage = path.match(/^\/creator\/events\/(.+)$/);
  if (creatorEventManage) return { route: "dashboard", params: { id: creatorEventManage[1] }, surface: "creator" };

  const creatorProfileMatch = path.match(/^\/creator\/profile\/(0x[a-fA-F0-9]{40})$/);
  if (creatorProfileMatch) return { route: "profile", params: { address: creatorProfileMatch[1] }, surface: "creator" };

  // ── Attendee surface ────────────────────────────────────────────────────
  if (path === "/home") return { route: "member-home", params: {}, surface: "attendee" };
  if (path === "/contacts") return { route: "contacts", params: {}, surface: "attendee" };
  if (path === "/discover") return { route: "discover", params: {}, surface: "attendee" };
  // Tickets live in the Profile passport; these paths open it on that tab.
  if (path === "/tickets" || path === "/my-tickets") return { route: "profile", params: { tab: "passport" }, surface: "attendee" };
  if (path === "/verify") return { route: "verify", params: {}, surface: "attendee" };
  if (path === "/signup") {
    const gt = new URLSearchParams(query).get("gt");
    return { route: "signup", params: gt ? { gt } : {}, surface: "attendee" };
  }
  // Recovery's two pages are the Kernel's (5b3 D12): off it, these are unknown paths.
  if (path === "/protect" && RECOVERY_RAIL) return { route: "protect", params: {}, surface: "attendee" };
  // /passkeys was "Your passkeys" before Account & security; emails and screens may still link it.
  // ?add-device - Profile's "Add a device": a flag, never a code. The page takes it once.
  if (path === "/account" || path === "/passkeys") {
    const addDevice = new URLSearchParams(query).has("add-device");
    return { route: "account", params: addDevice ? { addDevice: "1" } : {}, surface: "attendee" };
  }
  if (path === "/link") return { route: "link", params: {}, surface: "attendee" };
  // A private ticket receipt (spec-receipt-note 5.2). Its link's secret never reaches
  // here: `update()` strips it first. Off, the path is an unknown one.
  if (path === "/keep" && FEATURES.holdingReceiptsAllowed) return { route: "keep", params: {}, surface: "attendee" };
  if (path === "/recover" && RECOVERY_RAIL) return { route: "recover", params: {}, surface: "attendee" };
  if (path === "/recovery-code" && RECOVERY_CODE_RAIL) return { route: "recovery-code", params: {}, surface: "attendee" };
  if (path === "/profile") return { route: "profile", params: {}, surface: "attendee" };
  const soonMatch = path.match(/^\/soon\/(.+)$/);
  if (soonMatch) return { route: "soon", params: { feature: soonMatch[1] }, surface: "attendee" };

  // Reached from a QR code or a shared link, never from nav: a one-coaster
  // pilot inside an events app does not spend permanent nav real estate.
  // Parameterised rather than hard-coded to the pilot coaster so a second
  // subject needs no redeploy; the page itself refuses any subject the shipped
  // catalogue does not name.
  const coasterMatch = FEATURES.coasterCreditsAllowed ? path.match(/^\/coaster\/(0x[0-9a-fA-F]{64})$/) : null;
  if (coasterMatch) {
    return { route: "coaster", params: { subject: coasterMatch[1].toLowerCase() }, surface: "attendee" };
  }

  // Attendee half of the shop rail — same flag, same fall-through (#124).
  if (FEATURES.shopAllowed) {
    const shopTapMatch = path.match(/^\/shops\/([^/]+)\/tap$/);
    if (shopTapMatch) return { route: "shop-tap", params: { shopId: shopTapMatch[1] }, surface: "attendee" };

    const shopOrderMatch = path.match(/^\/shop\/([^/]+)\/order\/([^/]+)$/);
    if (shopOrderMatch) return { route: "shop-order", params: { shopId: shopOrderMatch[1], code: shopOrderMatch[2] }, surface: "attendee" };
  }

  const profileMatch = path.match(/^\/profile\/(0x[a-fA-F0-9]{40})$/);
  if (profileMatch) return { route: "profile", params: { address: profileMatch[1] }, surface: "attendee" };

  // ── Legacy creator routes (kept for back-compat; render in creator shell) ─
  if (path === "/create") return { route: "create", params: {}, surface: "creator" };
  if (path === "/dashboard") return { route: "dashboard-index", params: {}, surface: "creator" };
  if (path === "/build") return { route: "build", params: {}, surface: "creator" };
  if (path === "/site-builder") {
    const params: Record<string, string> = {};
    if (query.split("&").includes("advanced=1")) params.advanced = "1";
    // An event started on this device (event-drafts.ts).
    const draft = new URLSearchParams(query).get("draft");
    if (draft) params.draft = draft;
    return { route: "site-builder", params, surface: "creator" };
  }
  if (path === "/stripe/return") return { route: "stripe-return", params: {}, surface: "creator" };
  if (path === "/stripe/refresh") return { route: "stripe-refresh", params: {}, surface: "creator" };

  const legacyDashboardMatch = path.match(/^\/event\/(.+)\/dashboard$/);
  if (legacyDashboardMatch) return { route: "dashboard", params: { id: legacyDashboardMatch[1] }, surface: "creator" };

  const legacyEmbedMatch = path.match(/^\/event\/(.+)\/embed$/);
  if (legacyEmbedMatch) return { route: "embed-setup", params: { id: legacyEmbedMatch[1] }, surface: "creator" };

  const eventPurchasedMatch = path.match(/^\/event\/(.+)\/purchased$/);
  if (eventPurchasedMatch) return { route: "event-purchased", params: { id: eventPurchasedMatch[1] }, surface: "attendee" };

  // A seated ticket type's seat map, over its event page (docs/SEATING.md): the same
  // route, so the event stays mounted and loaded; Back closes the map.
  const eventSeatsMatch = path.match(/^\/event\/(.+)\/seats\/([^/]+)$/);
  if (eventSeatsMatch) return { route: "event", params: { id: eventSeatsMatch[1], seats: eventSeatsMatch[2] }, surface: "attendee" };

  // Event detail page is attendee-facing (public) — even for creators viewing their own.
  const eventMatch = path.match(/^\/event\/(.+)$/);
  if (eventMatch) return { route: "event", params: { id: eventMatch[1] }, surface: "attendee" };

  return { route: "splitter", params: {}, surface: "neutral" };
}

function update() {
  // FIRST, before anything reads the hash: a Keep link's secret leaves the address bar
  // (no new history entry) and waits in memory for the Keep page. Stripped even while
  // receipts are off, so a secret never sits in the bar; held only while they are on.
  if (typeof window !== "undefined") {
    const keep = stripKeepLink(window.location, (url) => window.history.replaceState(window.history.state, "", new URL(url, window.location.href).href));
    if (keep && FEATURES.holdingReceiptsAllowed) holdKeepLink(keep);
  }
  // Referral capture: #/ref/{referrer} persists the referrer, then renders the
  // invite page (see matchRoute). The referrer is an address OR a WoCo sub-ENS
  // name, so an organiser can share `#/ref/theirvenue` instead of forty hex
  // characters.
  //
  // The lazy import points at the dependency-free capture module rather than
  // the API client, so an address link costs a few lines instead of the client
  // + auth graph; the resolver is only pulled when a link actually carries a
  // name.
  const refMatch = parseHash().match(/^\/ref\/([^/?#]+)$/);
  if (refMatch) {
    void import("../campaign/referral-capture.js").then(async (m) => {
      const token = m.classifyRefToken(decodeURIComponent(refMatch[1]));
      // One call for either kind: it replaces the whole previous capture, so a
      // second invite can never inherit the first one's name or address.
      m.beginCapture(token);
      if (token.kind !== "name") return;
      // The name is stored BEFORE it resolves. Resolution is a network read and
      // may fail; the visitor is owed the acknowledgement either way, and the
      // post path re-resolves later so a registrar blip does not cost the
      // referrer their credit.
      const { resolveSubEnsAddress } = await import("../api/sub-ens.js");
      const res = await resolveSubEnsAddress(token.label).catch(() => null);
      if (res?.status === "found") {
        m.storeCapturedRef(res.address);
      } else if (res?.status === "none") {
        // "none" is the registrar answering that the name is not registered —
        // authoritative, so forget the capture here rather than leaving a dead
        // name pending and telling the visitor someone will get the credit.
        // "error" is nobody answering and must never be read as absence (#177),
        // so that case alone leaves the name for the post path to retry.
        m.clearCapturedRef();
      }
    });
  }
  const matched = matchRoute(parseHash());
  _route = matched.route;
  _params = matched.params;
  _surface = matched.surface;
}

if (typeof window !== "undefined") {
  // A Web3Auth redirect sign-in coming back (iPhone/iPad): its result leaves the
  // URL before anything reads it, and the route it started from takes its place.
  installWeb3AuthRedirectCapture(window);
  // A page reopened from a social app's browser on Android carries its route in
  // the query (an intent URL cannot hold a fragment) - put it back first (#812).
  restoreEscapedRoute(window.location, (url) =>
    window.history.replaceState(window.history.state, "", new URL(url, window.location.href).href),
  );
  window.addEventListener("hashchange", update);
  update();
}

/** Account & security on the surface the person is on, so the top-right toggle stays where it was. */
export function accountPath(opts: { addDevice?: boolean } = {}): string {
  return `${_surface === "creator" ? "/creator/account" : "/account"}${opts.addDevice ? "?add-device" : ""}`;
}

export function navigate(path: string) {
  window.location.hash = path;
}

/** Swap the current route in place, with no new history entry: a one-shot flag
 *  taken from the hash must not come back on Back or a reload. `replaceState`
 *  fires no hashchange, so the router is told here. Absolute, as `routeHref`. */
export function replaceRoute(path: string) {
  window.history.replaceState(window.history.state, "", new URL(`#${path}`, window.location.href).href);
  update();
}

/** An in-app link on THIS page's host. A bare `href="#/…"` resolves against the
 *  deploy's `<base href>` and walks the user onto the gateway, where a passkey is
 *  a different account (#605). */
export function routeHref(path: string): string {
  return new URL(`#${path}`, window.location.href).href;
}

export const router = {
  get route() { return _route; },
  get params() { return _params; },
  get surface() { return _surface; },
  navigate,
};
