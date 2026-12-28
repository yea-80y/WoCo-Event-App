/**
 * Reading an organiser's DNS: are the records right, and if not, what is wrong, in words they can act on.
 *
 * Only a diagnosis: a domain counts as live when the end-to-end check passes (serving-check.ts), which also covers
 * set-ups DNS alone cannot see, like Cloudflare's proxy.
 */

import dns from "node:dns/promises";
import { registrableDomain, type DomainDnsTarget, type DomainProblem } from "@woco/shared/site/custom-domain";

export interface DnsReader {
  cname(hostname: string): Promise<string[]>;
  a(hostname: string): Promise<string[]>;
  aaaa(hostname: string): Promise<string[]>;
  /** Each TXT record as one string (its chunks joined). */
  txt(hostname: string): Promise<string[]>;
  /** The zone's nameservers (which provider runs its DNS). */
  ns(hostname: string): Promise<string[]>;
}

/** No record of that type, or no such name: an answer. Anything else (a timeout, a refusal) is not. */
const NO_ANSWER = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

async function orEmpty(read: () => Promise<string[]>): Promise<string[]> {
  try {
    return await read();
  } catch (err) {
    if (NO_ANSWER.has((err as { code?: string }).code ?? "")) return [];
    throw err;
  }
}

type Resolver = Pick<typeof dns, "resolveCname" | "resolve4" | "resolve6" | "resolveTxt" | "resolveNs">;

/** "No such record" reads as none; any other failure (a timeout, a refused query) throws, so it is never an answer. */
export function dnsReaderFrom(r: Resolver): DnsReader {
  return {
    cname: (h) => orEmpty(() => r.resolveCname(h)),
    a: (h) => orEmpty(() => r.resolve4(h)),
    aaaa: (h) => orEmpty(() => r.resolve6(h)),
    // A TXT record longer than 255 bytes arrives in chunks.
    txt: (h) => orEmpty(async () => (await r.resolveTxt(h)).map((chunks) => chunks.join(""))),
    ns: (h) => orEmpty(() => r.resolveNs(h)),
  };
}

export const systemDns: DnsReader = dnsReaderFrom(dns);

export type DnsDiagnosis =
  | { ok: true }
  | { ok: false; problem: Exclude<DomainProblem, "securing">; found?: string[] }
  | { ok: false; unreadable: true };

const clean = (names: string[]) => [...new Set(names.map((n) => n.toLowerCase().replace(/\.$/, "")))];

export async function diagnoseDns(hostname: string, target: DomainDnsTarget, reader: DnsReader = systemDns): Promise<DnsDiagnosis> {
  try {
    const isRoot = registrableDomain(hostname) === hostname;
    const cname = clean(await reader.cname(hostname));
    if (cname.includes(target.cnameTarget)) return { ok: true };
    // A subdomain's CNAME is the whole answer; a root domain's (flattened at some providers) is read through its A.
    if (cname.length && !isRoot) return { ok: false, problem: "points-elsewhere", found: cname };
    const a = clean(await reader.a(hostname));
    const aaaa = clean(await reader.aaaa(hostname));
    if (!cname.length && !a.length && !aaaa.length) return { ok: false, problem: "no-record" };
    if (a.includes(target.ipv4)) {
      const others = a.filter((ip) => ip !== target.ipv4);
      if (others.length) return { ok: false, problem: "extra-address", found: others };
      if (aaaa.length) return { ok: false, problem: "ipv6-elsewhere", found: aaaa };
      return { ok: true };
    }
    return { ok: false, problem: "points-elsewhere", found: a.length ? a : aaaa.length ? aaaa : cname };
  } catch {
    return { ok: false, unreadable: true };
  }
}
