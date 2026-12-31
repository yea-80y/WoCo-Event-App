import { Hono } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuth, requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { getEventForOwner } from "../lib/event/service.js";
import { decideSiteBind } from "../lib/domains/site-ownership.js";
import { decideDomainContent } from "../lib/domains/deploy-record.js";
import { refuseUnlessVerifiedOrganiser } from "../lib/stripe/verification.js";
import {
  registerDomain,
  runDomainCheck,
  getDomainByHostname,
  getPartnersOf,
  getDomainsForEvent,
  getDomainsForSite,
  getDomainsForOwner,
  removeDomain,
  resolveDomain,
  claimNeed,
  hasDomainProof,
  proofReason,
  proofRecordFor,
  withDomainLock,
  DomainTakenError,
  releaseFromOtherAccount,
  CNAME_TARGET,
  DNS_TARGET,
  type DomainEntry,
} from "../lib/domains/service.js";
import { normaliseHostname, planDomain, type DomainCheck } from "@woco/shared/site/custom-domain";

const domains = new Hono<AppEnv>();

/** The site-ownership read (a Swarm read); tests swap it, the decision itself has its own tests. */
let siteBind = decideSiteBind;
export function __setSiteBindForTest(fn: typeof decideSiteBind): void {
  siteBind = fn;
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

    const normalized = typeof hostname === "string" ? normaliseHostname(hostname) : null;
    if (!normalized) {
      return c.json({ ok: false, error: "That isn't a domain you can connect - try one like tickets.yourvenue.com." }, 400);
    }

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
      const decision = await siteBind(siteId, parentAddress);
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

    const plan = planDomain(normalized, DNS_TARGET);
    const owner = parentAddress.toLowerCase();
    // One connect or disconnect at a time under this registrable domain (service.ts withDomainLock): every verdict
    // below still holds when its write lands, however long the DNS reads in between take.
    return await withDomainLock(plan.primary, async () => {
      // The partner's verdict as it stands BEFORE this request moves anything: a proof of the www that ends another
      // account's hold must not then make the root read as free (a proof flows down, never up).
      const partnerNeed = plan.partner ? await claimNeed(plan.partner, owner) : null;

      // Another account holds this domain or held it last, so its records may already point here: whoever connects it
      // proves they control its DNS first (proof.ts), or a record left behind shows their page.
      let proven = false;
      if ((await claimNeed(plan.primary, owner)) === "proof") {
        if (!(await hasDomainProof(plan.primary, owner))) {
          const why = await proofReason(plan.primary);
          return c.json({
            ok: false,
            error: why === "held"
              ? "This domain is connected to another WoCo account. If it's yours, add the record below to prove it."
              : why === "released"
                ? "This domain was connected to another WoCo account before. If it's yours, add the record below to prove it."
                : "Another WoCo account uses a name on this domain. If the domain is yours, add the record below to prove it.",
            code: "DOMAIN_PROOF_REQUIRED",
            data: { proof: await proofRecordFor(plan.primary, owner) },
          }, 409);
        }
        await releaseFromOtherAccount(plan.primary, owner);
        proven = true;
      }

      const entry = await registerDomain(
        plan.primary,
        target,
        content.feedManifestHash,
        content.contentHash,
        parentAddress,
      );

      // A root domain and its www go together, one sending visitors to the other. Never taken from
      // another of this account's pages, and from another account (holding it, or last to) only with
      // this request's proof of the ROOT: its DNS zone holds its www. A proof flows down, never up -
      // a www's record does not show who controls the root.
      let partner: DomainEntry | null = null;
      if (plan.partner) {
        const existing = await getDomainByHostname(plan.partner);
        const samePage = existing && ("siteId" in target ? existing.siteId === target.siteId : existing.eventId === target.eventId);
        const provenBelow = proven && plan.partner.endsWith(`.${plan.primary}`);
        const free = existing && existing.ownerAddress === owner
          ? existing.redirectTo !== undefined || !!samePage
          : provenBelow || (!existing && partnerNeed === "free");
        if (free) {
          try {
            if (existing && existing.ownerAddress !== owner) await releaseFromOtherAccount(plan.partner, owner);
            partner = await registerDomain(plan.partner, target, content.feedManifestHash, content.contentHash, parentAddress, {
              redirectTo: plan.primary,
            });
          } catch (err) {
            // The address itself is connected: say so, without its partner, rather than report the whole connect failed.
            console.warn("[domains] partner not connected:", err instanceof Error ? err.name : "unknown");
          }
        }
      }

      return c.json({
        ok: true,
        data: {
          ...entry,
          cnameTarget: CNAME_TARGET,
          dns: DNS_TARGET,
          partner,
        },
      });
    });
  } catch (err) {
    if (err instanceof DomainTakenError) return c.json({ ok: false, error: err.message, code: "DOMAIN_TAKEN" }, 409);
    const msg = err instanceof Error ? err.message : "Registration failed";
    return c.json({ ok: false, error: msg }, 500);
  }
});

/** For an app build from before the shared domain card (2026-12-28), which reads `error` when `verified` is false. */
function legacyMessage(check: DomainCheck): string | undefined {
  if (check.verified) return undefined;
  if (check.unreadable) return "We couldn't check DNS just now - try again in a minute.";
  if (check.problem === "points-elsewhere") return `${check.hostname} still points somewhere else (${check.found?.join(", ")}).`;
  if (check.problem === "extra-address") return `${check.hostname} has another address too (${check.found?.join(", ")}) - delete it.`;
  if (check.problem === "ipv6-elsewhere") return `${check.hostname} has an IPv6 (AAAA) record (${check.found?.join(", ")}) - delete it.`;
  return "We can't see the record yet - changes usually show within 15 minutes, sometimes a few hours.";
}

/**
 * POST /api/domains/verify — check DNS for a registered domain
 * Body: { hostname }
 */
domains.post("/verify", requireAuth, async (c) => {
  const parentAddress = c.get("parentAddress");
  const body = c.get("body") as Record<string, unknown>;
  const hostname = typeof body.hostname === "string" ? body.hostname.toLowerCase().trim() : "";

  if (!hostname) {
    return c.json({ ok: false, error: "hostname is required" }, 400);
  }
  // The owner's own domains only: each check is a DNS round and a TLS handshake.
  const entry = await getDomainByHostname(hostname);
  if (!entry || entry.ownerAddress !== parentAddress.toLowerCase()) {
    return c.json({ ok: false, error: "This domain isn't connected to your account." }, 404);
  }

  const result = await runDomainCheck(hostname);
  if (!result) return c.json({ ok: false, error: "This domain isn't connected to your account." }, 404);
  const partners = (await Promise.all((await getPartnersOf(hostname)).map((p) => runDomainCheck(p.hostname))))
    .filter((p): p is DomainCheck => p !== null);
  const error = legacyMessage(result);
  return c.json({ ok: true, data: { ...result, ...(error ? { error } : {}), partners } });
});

/**
 * POST /api/domains/mine — list all domains for the authenticated user
 */
domains.post("/mine", requireAuthEvenIfBlocked, async (c) => {
  const parentAddress = c.get("parentAddress");
  const entries = await getDomainsForOwner(parentAddress);
  return c.json({ ok: true, data: entries.map((e) => ({ ...e, dns: DNS_TARGET })) });
});

/**
 * GET /api/domains/event/:eventId — list domains for a specific event (public)
 */
domains.get("/event/:eventId", async (c) => {
  const eventId = c.req.param("eventId");
  const entries = await getDomainsForEvent(eventId);
  return c.json({ ok: true, data: entries.map((e) => ({ ...e, dns: DNS_TARGET })) });
});

/**
 * GET /api/domains/site/:siteId — list domains for a specific site (public)
 */
domains.get("/site/:siteId", async (c) => {
  const siteId = c.req.param("siteId");
  const entries = await getDomainsForSite(siteId);
  return c.json({ ok: true, data: entries.map((e) => ({ ...e, dns: DNS_TARGET })) });
});

/** GET /api/domains/dns-target — where an organiser's records point (public; the card shows them before connecting). */
domains.get("/dns-target", (c) => c.json({ ok: true, data: DNS_TARGET }));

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
domains.post("/remove", requireAuthEvenIfBlocked, async (c) => {
  const parentAddress = c.get("parentAddress");
  const body = c.get("body") as Record<string, unknown>;
  const hostname = body.hostname;

  if (typeof hostname !== "string" || !hostname) {
    return c.json({ ok: false, error: "hostname is required" }, 400);
  }

  const removed = await withDomainLock(hostname, () => removeDomain(hostname, parentAddress));
  if (!removed) {
    return c.json({ ok: false, error: "Domain not found or not owned by you" }, 404);
  }
  return c.json({ ok: true });
});

export { domains };
