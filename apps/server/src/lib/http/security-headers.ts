/**
 * Response-header hardening for the API origin (#146).
 *
 * Hand-rolled instead of hono's secureHeaders on purpose: its defaults include
 * `Cross-Origin-Resource-Policy: same-origin`, and /embed/woco-embed.js is loaded
 * as a <script> from organiser pages — a cross-origin no-cors embed that CORP
 * blocks regardless of CORS headers. One wrong default there kills every
 * script-embed on the platform, so this file sets exactly two headers and
 * nothing that can strand a cross-origin consumer.
 *
 * Scope matters as much as content: customDomainProxy streams organiser SITE
 * assets through this origin, and `nosniff` turns a mistyped stylesheet
 * content-type into a dead stylesheet — so mount this on /api/* and /embed/*
 * only, never "*".
 */
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { publicCallRpcs } from "@woco/shared/chain/public-rpc";
import { LEDGER_CHAIN_ID } from "@woco/shared/ticket/ledger2";

/**
 * `Cache-Control: no-store` on every API response that does not set its own.
 * Nothing told a browser not to keep a copy on disk, and `/orders` carries every
 * sealed order: an erased one could outlive its erasure in the HTTP cache, as it
 * once did in the app's own cache (#546). Routes meant to be cached (public
 * counts, site events) set their own header and keep it. /api only: the embed
 * script and organiser-site assets must stay cacheable.
 */
export function apiNoStoreByDefault(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  };
}

export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("Referrer-Policy", "no-referrer");
  };
}

/**
 * The embed frame page's one inline script, extracted so its CSP hash below can
 * never drift from what the page actually serves. Must stay free of request
 * interpolation — a hashed script that varies per request stops matching.
 */
export const FRAME_INLINE_SCRIPT = `
    var widget = document.querySelector('woco-tickets');

    // Forward woco-checkout events (fired just before the Stripe redirect)
    // to the parent page
    widget.addEventListener('woco-checkout', function(e) {
      window.parent.postMessage({ type: 'woco-checkout', detail: e.detail }, '*');
    });

    // Auto-resize: notify parent of height changes
    function notifyResize() {
      var h = widget.getBoundingClientRect().height || document.body.scrollHeight;
      window.parent.postMessage({ type: 'woco-resize', height: Math.ceil(h) }, '*');
    }
    new ResizeObserver(notifyResize).observe(widget);
    setTimeout(notifyResize, 300);
  `;

const frameScriptHash = createHash("sha256").update(FRAME_INLINE_SCRIPT, "utf8").digest("base64");

/**
 * CSP for /embed/frame/:eventId. The page is MEANT to be framed by anyone
 * (frame-ancestors *) — that is its whole job, and it replaces the invalid
 * `X-Frame-Options: ALLOWALL` the route used to send. Everything else starts
 * from 'none'. style-src stays 'unsafe-inline' because the widget writes
 * theme-dependent <style> into its shadow root, which the document's policy
 * still governs. Every origin names what dies without it:
 *   connect-src 'self'                 the event, holds and checkout (the widget's api-url is events-api)
 *   connect-src gateway.woco-net.com   the organiser's order key (#642): without it no order form
 *                                      renders and an event with one cannot be bought here (#1082)
 *   img-src gateway.woco-net.com       the event image
 */
export const FRAME_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  `script-src 'self' 'sha256-${frameScriptHash}'`,
  "style-src 'unsafe-inline'",
  "img-src 'self' https://gateway.woco-net.com data: blob:",
  "connect-src 'self' https://gateway.woco-net.com",
  // The seat map the widget opens for a seated ticket type (SEATMAP_FRAME_CSP).
  "frame-src 'self'",
  "frame-ancestors *",
].join("; ");

/**
 * CSP for /embed/seatmap/:eventId/:seriesId, the seat map frame (docs/SEATING.md).
 * Every origin names what dies without it:
 *   connect-src gateway.woco-net.com  the series manifest and the seating plan (Etherna sends no CORS)
 *   connect-src <ledger chain's RPCs> the ledger: sold seats, sale state, the plan's on-chain commitment -
 *                                     each public endpoint of the ledger's chain, in the order the
 *                                     frame falls through them (embed `seatframe/ledger-source.ts`)
 *   connect-src 'self'                the event, and seats in someone's hold
 *   worker-src 'self'                 a plan above 20,000 seats parses in a Worker
 * Styles are injected by the bundle (Svelte), hence 'unsafe-inline' as on FRAME_CSP.
 * Framed by any page, as the widget is.
 */
export function seatFrameRpcOrigins(chainId: number = LEDGER_CHAIN_ID): string[] {
  const urls = publicCallRpcs(chainId);
  if (!urls.length) throw new Error(`no public RPC for chain ${chainId}: the seat frame could not read its ledger`);
  return [...new Set(urls.map((u) => new URL(u).origin))];
}

export const SEATMAP_FRAME_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  `connect-src 'self' https://gateway.woco-net.com ${seatFrameRpcOrigins().join(" ")}`,
  "worker-src 'self'",
  "frame-ancestors *",
].join("; ");
