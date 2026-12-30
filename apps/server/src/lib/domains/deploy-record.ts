/**
 * What a custom domain shows: the build this server's last deploy of the site or event page produced, never a hash
 * the organiser's request named.
 *
 * Until 2026-12-28 `POST /api/domains` stored the `contentHash` from the request body and the domain served it, so a
 * site owner could point their domain at any content the gateway serves, another organiser's pages included, and an
 * event page's domain never followed a re-publish. WoCo names already follow the rule this module applies
 * (sub-ens/name-targets.ts): a deploy, which needs a Stripe-verified organiser, records the build it baked behind the
 * page's feed manifest, and that record is the only thing served.
 */

import { nameTargetFor, type NameTarget } from "../sub-ens/name-targets.js";
import { buildVerdict } from "../takedown/gate.js";

export const DEPLOY_RECORD_MISSING = "DEPLOY_RECORD_MISSING";

export type DomainTarget = { kind: "site"; id: string } | { kind: "event"; id: string };

export type DomainContentDecision =
  | { ok: true; feedManifestHash: string; contentHash: string }
  | { ok: false; status: 409; error: string; code: typeof DEPLOY_RECORD_MISSING };

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Bind only to a page this account deployed here: the record behind `feedManifestHash` must be for this site or
 * event and made by `parentAddress`. Its build is what the domain shows.
 */
export function decideDomainContent(
  feedManifestHash: unknown,
  target: DomainTarget,
  parentAddress: string,
  lookup: (manifest: string) => NameTarget | null = nameTargetFor,
): DomainContentDecision {
  const refuse = (): DomainContentDecision => ({
    ok: false,
    status: 409,
    error:
      target.kind === "site"
        ? "Publish your website first, then connect the domain - it shows what your last publish put live."
        : "Publish your event page first, then connect the domain - it shows what your last publish put live.",
    code: DEPLOY_RECORD_MISSING,
  });
  if (typeof feedManifestHash !== "string") return refuse();
  const manifest = feedManifestHash.replace(/^0x/, "").toLowerCase();
  if (!HEX64.test(manifest)) return refuse();
  const record = lookup(manifest);
  if (!record) return refuse();
  if (record.kind !== target.kind || record.id !== target.id) return refuse();
  if (record.owner !== parentAddress.toLowerCase()) return refuse();
  return { ok: true, feedManifestHash: manifest, contentHash: record.latestRef };
}

/**
 * The build a domain serves now: the latest deploy behind its feed manifest, and only while that record is still for
 * the domain's own site or event and owner. Null = nothing to serve (never deployed here, or the store unreadable).
 */
export function servedBuild(
  entry: { feedManifestHash: string; siteId?: string; eventId?: string; ownerAddress: string },
  lookup: (manifest: string) => NameTarget | null = nameTargetFor,
): string | null {
  if (!entry.feedManifestHash) return null;
  const record = lookup(entry.feedManifestHash);
  if (!record) return null;
  const id = record.kind === "site" ? entry.siteId : entry.eventId;
  if (record.id !== id || record.owner !== entry.ownerAddress.toLowerCase()) return null;
  return record.latestRef;
}

/** WoCo has taken down what the domain shows. The domain stays connected, so putting the page back brings it back. */
export function domainTakenDown(
  entry: { feedManifestHash: string },
  lookup: (manifest: string) => NameTarget | null = nameTargetFor,
): boolean {
  const record = entry.feedManifestHash ? lookup(entry.feedManifestHash) : null;
  return !!record && buildVerdict(record) === "removed";
}
