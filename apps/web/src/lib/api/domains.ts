import type { DomainCheck, DomainDnsTarget, DomainProblem, DomainRecord } from "@woco/shared/site/custom-domain";
import { authPost, get } from "./client.js";

export interface DomainEntry {
  hostname: string;
  eventId?: string;
  siteId?: string;
  feedManifestHash: string;
  contentHash: string;
  ownerAddress: string;
  verified: boolean;
  createdAt: string;
  verifiedAt?: string;
  cnameTarget?: string;
  onCloudflare?: boolean;
  provider?: string;
  trialExpiresAt?: string;
  deactivated?: boolean;
  /** A root domain's www (or a www's root), sending visitors to this hostname. */
  redirectTo?: string;
  live?: boolean;
  liveAt?: string;
  problem?: DomainProblem;
  found?: string[];
  checkedAt?: string;
  /** Where records point, from the server (never a copy in the app). */
  dns?: DomainDnsTarget;
}

export type DomainPage = { kind: "site"; id: string } | { kind: "event"; id: string };

export interface ConnectedDomain extends DomainEntry {
  dns: DomainDnsTarget;
  /** The www (or root) connected with it, or null when that name is someone else's or another page's. */
  partner: DomainEntry | null;
}

/** Another account holds the domain or held it last: the TXT record that proves this account controls its DNS. */
export class DomainProofRequired extends Error {
  constructor(message: string, readonly proof: DomainRecord) {
    super(message);
    this.name = "DomainProofRequired";
  }
}

/** Connect `hostname` to the page whose last publish is behind `feedManifestHash` (the server checks that publish). */
export async function connectDomain(hostname: string, page: DomainPage, feedManifestHash: string): Promise<ConnectedDomain> {
  const resp = await authPost<ConnectedDomain | { proof: DomainRecord }>("/api/domains", {
    hostname,
    ...(page.kind === "site" ? { siteId: page.id } : { eventId: page.id }),
    feedManifestHash,
  });
  if (resp.code === "DOMAIN_PROOF_REQUIRED" && resp.data && "proof" in resp.data) {
    throw new DomainProofRequired(resp.error || "Prove this domain is yours, then connect again.", resp.data.proof);
  }
  if (!resp.ok || !resp.data || !("hostname" in resp.data)) throw new Error(resp.error || "We couldn't connect that domain - try again.");
  return resp.data;
}

/** Check a domain now (and its www). The server answers each hostname at most every 10 seconds. */
export async function checkDomainNow(hostname: string): Promise<DomainCheck & { partners: DomainCheck[] }> {
  const resp = await authPost<DomainCheck & { partners?: DomainCheck[] }>("/api/domains/verify", { hostname });
  if (!resp.data) throw new Error(resp.error || "We couldn't check just now.");
  return { ...resp.data, partners: resp.data.partners ?? [] };
}

/**
 * Throws on failure rather than returning `[]`. An empty array is a real
 * answer ("you have no domains") and a failed read is not — collapsing the two
 * meant a rejected session or an offline phone showed as an organiser having
 * no connected domains (#291). Callers that genuinely do not care can catch.
 */
export async function getMyDomains(): Promise<DomainEntry[]> {
  const resp = await authPost<DomainEntry[]>("/api/domains/mine", {});
  if (!resp.ok || !resp.data) throw new Error(resp.error || "Could not load your domains");
  return resp.data;
}

/** The page's domains. Throws when the list cannot be read: an empty list is an answer, a failed read is not. */
export async function getPageDomains(page: DomainPage): Promise<DomainEntry[]> {
  const resp = await get<DomainEntry[]>(`/api/domains/${page.kind}/${encodeURIComponent(page.id)}`);
  if (!resp.ok || !resp.data) throw new Error(resp.error || "Could not load this page's domains");
  return resp.data;
}

export async function getDnsTarget(): Promise<DomainDnsTarget> {
  const resp = await get<DomainDnsTarget>("/api/domains/dns-target");
  if (!resp.data) throw new Error(resp.error || "Could not load the domain settings");
  return resp.data;
}

export async function removeDomain(hostname: string): Promise<void> {
  const resp = await authPost<void>("/api/domains/remove", { hostname });
  if (!resp.ok) throw new Error(resp.error || "Failed to remove domain");
}
