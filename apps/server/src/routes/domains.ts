import { Hono } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuth } from "../middleware/auth.js";
import { getEventForOwner } from "../lib/event/service.js";
import { decideSiteBind } from "../lib/domains/site-ownership.js";
import { decideDomainContent } from "../lib/domains/deploy-record.js";
import { refuseUnlessVerifiedOrganiser } from "../lib/stripe/verification.js";
import {
  registerDomain,
  verifyDomain,
  getDomainsForEvent,
  getDomainsForSite,
  getDomainsForOwner,
  removeDomain,
  resolveDomain,
  CNAME_TARGET,
} from "../lib/domains/service.js";

const domains = new Hono<AppEnv>();

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function validateHostname(hostname: string): string | null {
  const h = hostname.toLowerCase().trim();
  if (!HOSTNAME_RE.test(h)) return "Invalid hostname format";
  return null;
}

/**
 * POST /api/domains — register a custom domain for an event site or multi-page site
 * Body: { hostname, feedManifestHash, eventId? } | { hostname, feedManifestHash, siteId? }
 * Auth required, and a Stripe-verified organiser. BOTH branches verify the caller
 * owns the target (#216) — the siteId branch used to assert ownership rather than
 * check it. The feed manifest must carry this server's deploy record for that page
 * by this caller: its build is what the domain shows (lib/domains/deploy-record.ts).
 */
domains.post("/", requireAuth, async (c) => {
  const parentAddress = c.get("parentAddress");
  const body = c.get("body") as Record<string, unknown>;

  try {
    const hostname = body.hostname as string;
    // A `contentHash` in the body is ignored: the domain shows what the last deploy
    // recorded (lib/domains/deploy-record.ts), never a hash the request names.
    const feedManifestHash = body.feedManifestHash;
    const eventId = typeof body.eventId === "string" && body.eventId ? body.eventId : undefined;
    const siteId = typeof body.siteId === "string" && body.siteId ? body.siteId : undefined;

    if (!hostname) {
      return c.json({ ok: false, error: "hostname is required" }, 400);
    }
    if (!eventId && !siteId) {
      return c.json({ ok: false, error: "eventId or siteId is required" }, 400);
    }

    const hostnameErr = validateHostname(hostname);
    if (hostnameErr) return c.json({ ok: false, error: hostnameErr }, 400);

    // Same rule as websites (owner 2026-12-15): a domain is part of the website.
    const refusal = await refuseUnlessVerifiedOrganiser(
      parentAddress,
      "Custom domains are for Stripe-verified organisers. Complete identity verification in Dashboard → Payments, then try again.",
    );
    if (refusal) return c.json(refusal, 403);

    // Local and cheap, so before the ownership read: only a page this account
    // deployed here can be shown at a domain.
    const content = decideDomainContent(
      feedManifestHash,
      siteId ? { kind: "site", id: siteId } : { kind: "event", id: eventId! },
      parentAddress,
    );
    if (!content.ok) return c.json({ ok: false, error: content.error, code: content.code }, content.status);

    let target: { eventId: string } | { siteId: string };

    if (siteId) {
      // Site path: verify the caller owns the site. Without this, a hostname the
      // caller legitimately controls could be pointed at anyone's siteId (#216).
      const decision = await decideSiteBind(siteId, parentAddress);
      if (!decision.ok) {
        return c.json({ ok: false, error: decision.error, ...(decision.code ? { code: decision.code } : {}) }, decision.status);
      }
      target = { siteId };
    } else {
      // Event path: verify event exists and caller is creator
      const event = await getEventForOwner(eventId!, parentAddress);
      if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
      if (event.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
        return c.json({ ok: false, error: "Only the event organiser can register domains" }, 403);
      }
      target = { eventId: eventId! };
    }

    const entry = await registerDomain(
      hostname,
      target,
      content.feedManifestHash,
      content.contentHash,
      parentAddress,
    );

    return c.json({
      ok: true,
      data: {
        ...entry,
        cnameTarget: CNAME_TARGET,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Registration failed";
    return c.json({ ok: false, error: msg }, 500);
  }
});

/**
 * POST /api/domains/verify — check DNS for a registered domain
 * Body: { hostname }
 */
domains.post("/verify", requireAuth, async (c) => {
  const body = c.get("body") as Record<string, unknown>;
  const hostname = body.hostname as string;

  if (!hostname) {
    return c.json({ ok: false, error: "hostname is required" }, 400);
  }

  const result = await verifyDomain(hostname);
  return c.json({ ok: true, data: result });
});

/**
 * POST /api/domains/mine — list all domains for the authenticated user
 */
domains.post("/mine", requireAuth, async (c) => {
  const parentAddress = c.get("parentAddress");
  const entries = await getDomainsForOwner(parentAddress);
  return c.json({ ok: true, data: entries });
});

/**
 * GET /api/domains/event/:eventId — list domains for a specific event (public)
 */
domains.get("/event/:eventId", async (c) => {
  const eventId = c.req.param("eventId");
  const entries = await getDomainsForEvent(eventId);
  return c.json({ ok: true, data: entries });
});

/**
 * GET /api/domains/site/:siteId — list domains for a specific site (public)
 */
domains.get("/site/:siteId", async (c) => {
  const siteId = c.req.param("siteId");
  const entries = await getDomainsForSite(siteId);
  return c.json({ ok: true, data: entries });
});

/**
 * GET /api/domains/can-issue-cert?domain=hostname
 * Called by Caddy on_demand_tls ask — returns 200 if domain is registered, 400 if not.
 * Caddy only issues a cert if this returns 200.
 */
domains.get("/can-issue-cert", async (c) => {
  const domain = c.req.query("domain");
  if (!domain) return c.json({}, 400);
  const { getDomainByHostname } = await import("../lib/domains/service.js");
  const entry = await getDomainByHostname(domain);
  if (!entry || entry.deactivated) return c.json({}, 400);
  return c.json({}, 200);
});

/**
 * GET /api/domains/resolve/:hostname — resolve domain to Swarm content hash (public)
 */
domains.get("/resolve/:hostname", async (c) => {
  const hostname = c.req.param("hostname");
  const result = await resolveDomain(hostname);
  if (!result) {
    return c.json({ ok: false, error: "Domain not found or not verified" }, 404);
  }
  return c.json({ ok: true, data: result });
});

/**
 * POST /api/domains/remove — remove a custom domain
 * Body: { hostname }
 */
domains.post("/remove", requireAuth, async (c) => {
  const parentAddress = c.get("parentAddress");
  const body = c.get("body") as Record<string, unknown>;
  const hostname = body.hostname as string;

  if (!hostname) {
    return c.json({ ok: false, error: "hostname is required" }, 400);
  }

  const removed = await removeDomain(hostname, parentAddress);
  if (!removed) {
    return c.json({ ok: false, error: "Domain not found or not owned by you" }, 404);
  }
  return c.json({ ok: true });
});

export { domains };
