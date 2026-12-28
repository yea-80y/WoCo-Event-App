import type { MiddlewareHandler } from "hono";
import { getDomainByHostname, type DomainEntry } from "../lib/domains/service.js";
import { servedBuild } from "../lib/domains/deploy-record.js";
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

export const customDomainProxy: MiddlewareHandler = async (c, next) => {
  const host = (c.req.header("host") ?? "").split(":")[0].toLowerCase();

  if (!host || WOCO_HOSTS.has(host) || host.endsWith(".woco-net.com")) {
    return next();
  }

  const entry = await getDomainByHostname(host);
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
    if (primary.live && !challenge) return c.redirect(`https://${primary.hostname}${url.pathname}${url.search}`, 301);
    page = primary;
  }

  // Once live (its certificate works), plain HTTP moves to HTTPS. Our TLS front sets the
  // header from the connection and drops a client's copy; absent = no redirect.
  if (entry.live && c.req.header("x-forwarded-proto") === "http" && !challenge) {
    return c.redirect(`https://${host}${url.pathname}${url.search}`, 301);
  }

  // The last deploy's build, never a hash stored from a request (lib/domains/deploy-record.ts).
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
