import type { Context, MiddlewareHandler } from "hono";
import { getDomainByHostname, type DomainEntry } from "../lib/domains/service.js";
import { domainTakenDown, servedBuild } from "../lib/domains/deploy-record.js";
import { PROBE_PATH, answerProbe } from "../lib/domains/serving-check.js";
import { PROXY_URL } from "../config/swarm.js";

const WOCO_HOSTS = new Set([
  "events-api.woco-net.com",
  "gateway.woco-net.com",
  "localhost",
  "127.0.0.1",
]);

/** Our TLS front answers certificate challenges itself; never redirect them. */
const ACME_PATH = "/.well-known/acme-challenge/";

/**
 * A 301 for search engines, but cached for an hour, not for good: a browser keeps an uncached 301
 * indefinitely, so an organiser who swaps which of a root and its www is the address would leave
 * returning visitors in a loop only clearing their cache fixes.
 */
function permanentRedirect(c: Context, location: string) {
  c.header("Cache-Control", "max-age=3600");
  return c.redirect(location, 301);
}

export const customDomainProxy: MiddlewareHandler = async (c, next) => {
  const host = (c.req.header("host") ?? "").split(":")[0].toLowerCase();

  if (!host || WOCO_HOSTS.has(host) || host.endsWith(".woco-net.com")) {
    return next();
  }

  let entry: DomainEntry | null;
  try {
    entry = await getDomainByHostname(host);
  } catch {
    // The registry is unreadable (service.ts): no host can be told apart from a custom domain, so none is served.
    c.header("Retry-After", "60");
    return c.text("Temporarily unavailable", 503);
  }
  if (!entry || entry.deactivated) return next();

  const url = new URL(c.req.url);

  // The end-to-end check's request (serving-check.ts): only a token this process issued passes.
  if (url.pathname.startsWith(PROBE_PATH)) {
    const ok = answerProbe(host, url.pathname.slice(PROBE_PATH.length));
    c.header("Cache-Control", "no-store");
    return ok ? c.json({ ok: true, hostname: host }) : c.text("Not found", 404);
  }

  const challenge = url.pathname.startsWith(ACME_PATH);

  // A www (or root) partner sends visitors to the address its owner chose, once that one
  // works; until then it shows the same page itself.
  let page: DomainEntry = entry;
  if (entry.redirectTo) {
    const primary = await getDomainByHostname(entry.redirectTo);
    if (!primary || primary.ownerAddress !== entry.ownerAddress || primary.deactivated) {
      return c.text("This website is not available right now.", 503);
    }
    // A primary that itself redirects (a root and its www connected both ways round by two requests at once)
    // would loop: show the page instead.
    if (primary.live && !primary.redirectTo && !challenge) {
      return permanentRedirect(c, `https://${primary.hostname}${url.pathname}${url.search}`);
    }
    page = primary;
  }

  // Once live (its certificate works), plain HTTP moves to HTTPS. Our TLS front sets the
  // header from the connection and drops a client's copy; absent = no redirect. Behind
  // Cloudflare's "Flexible" mode every request reaches us over plain HTTP although the
  // visitor is on HTTPS: CF-Visitor says how the visitor reached Cloudflare, so trust it to
  // skip the redirect (a client sending it can only skip its own redirect).
  const visitorOnHttps = (c.req.header("cf-visitor") ?? "").includes('"scheme":"https"');
  if (entry.live && c.req.header("x-forwarded-proto") === "http" && !visitorOnHttps && !challenge) {
    return permanentRedirect(c, `https://${host}${url.pathname}${url.search}`);
  }

  // A page is the file `whats-on`; `whats-on/` would read its scripts from a folder that is not there.
  if (/^\/[\w-]+\/$/.test(url.pathname)) return permanentRedirect(c, `https://${host}${url.pathname.slice(0, -1)}${url.search}`);

  // The last deploy's build, never a hash stored from a request (lib/domains/deploy-record.ts).
  if (domainTakenDown(page)) return c.text("This page has been removed.", 410);
  const build = servedBuild(page);
  if (!build) return c.text("This website is not available right now.", 503);

  const target = `${PROXY_URL}/bzz/${build}${url.pathname}${url.search}`;

  try {
    const resp = await fetch(target, {
      headers: { Accept: c.req.header("accept") ?? "*/*" },
    });
    const headers = new Headers(resp.headers);
    headers.delete("content-encoding"); // Hono re-encodes; avoid double-gzip
    return new Response(resp.body, { status: resp.status, headers });
  } catch {
    return c.text("Failed to fetch site content", 502);
  }
};
