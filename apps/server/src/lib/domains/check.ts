/**
 * One check of a custom domain: what its records say, and whether visitors really reach the page.
 *
 * Live = the end-to-end check passes (serving-check.ts), asked only while the records lead here: a certificate
 * outlives a DNS change, so a pass alone would keep a domain "live" after its owner pointed it away. The one
 * exception is Cloudflare, whose proxy answers DNS with its own addresses: there a pass is the only evidence.
 */

import type { DomainCheck, DomainDnsTarget } from "@woco/shared/site/custom-domain";
import { diagnoseDns, systemDns, type DnsReader } from "./dns-check.js";
import { probeServing } from "./serving-check.js";

export interface CheckDeps {
  reader: DnsReader;
  probe: (hostname: string) => Promise<boolean>;
  now: () => Date;
}

export function productionCheckDeps(target: DomainDnsTarget): CheckDeps {
  return { reader: systemDns, probe: (h) => probeServing(h, target.ipv4), now: () => new Date() };
}

export async function checkDomain(
  entry: { hostname: string; provider?: string },
  target: DomainDnsTarget,
  deps: CheckDeps,
): Promise<DomainCheck> {
  const { hostname } = entry;
  const checkedAt = deps.now().toISOString();
  const dns = await diagnoseDns(hostname, target, deps.reader);
  const behindProxy = !dns.ok && "problem" in dns && dns.problem === "points-elsewhere" && entry.provider === "Cloudflare";
  if ((dns.ok || behindProxy) && (await deps.probe(hostname))) return { hostname, verified: true, live: true, checkedAt };
  if (dns.ok) return { hostname, verified: true, live: false, problem: "securing", checkedAt };
  if ("unreadable" in dns) return { hostname, verified: false, live: false, unreadable: true, checkedAt };
  return { hostname, verified: false, live: false, problem: dns.problem, ...(dns.found ? { found: dns.found } : {}), checkedAt };
}
