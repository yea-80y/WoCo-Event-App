/**
 * Custom domains: which records an organiser adds, and what the check found.
 *
 * One plan for the website builder, the event-page builder and the server, so the records shown are the records
 * checked. The values (our address and the name a subdomain points at) come from the server, never from a copy in
 * the app: the address moves when the server does.
 *
 * The shape is the industry standard (checked 2026-12-28 against Shopify's own help): a root domain takes one A
 * record to a fixed address, a subdomain takes a CNAME, and a root domain and its www go together, one sending
 * visitors to the other.
 */

/** Where records point: our address for a root domain, a name of ours for a subdomain. */
export interface DomainDnsTarget {
  ipv4: string;
  cnameTarget: string;
}

/** One record to add at the organiser's DNS provider. `name` is relative to the domain ("@" = the domain itself). */
export interface DomainRecord {
  hostname: string;
  type: "A" | "CNAME" | "TXT";
  name: string;
  value: string;
}

export interface DomainPlan {
  /** The address visitors see. */
  primary: string;
  /** The root domain's www (or the root, for a www address): connected too, sending visitors to `primary`. */
  partner: string | null;
  /** The primary's record first. */
  records: DomainRecord[];
}

/**
 * What a check found wrong, in the order an organiser fixes it:
 * - `no-record`: nothing at that name yet (or not visible yet).
 * - `points-elsewhere`: a record is there but leads somewhere else (`found` = where).
 * - `extra-address`: our address is there, and so is another (`found` = the others): some visitors would miss.
 * - `ipv6-elsewhere`: an IPv6 (AAAA) address is there (`found`): IPv6 visitors would reach it, not us.
 * - `securing`: the records are right, and the secure connection is not working yet.
 */
export type DomainProblem = "no-record" | "points-elsewhere" | "extra-address" | "ipv6-elsewhere" | "securing";

export interface DomainCheck {
  hostname: string;
  /** The records point here (or the domain already works). */
  verified: boolean;
  /** Visitors reach the page over HTTPS: checked end to end by the server. */
  live: boolean;
  problem?: DomainProblem;
  found?: string[];
  /** The check could not read DNS just now (a timeout, not an answer). */
  unreadable?: boolean;
  checkedAt?: string;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Second-level labels under which a country domain is registered (mybar.co.uk). */
const COUNTRY_SECOND_LEVELS = new Set(["co", "org", "net", "gov", "ac", "me", "ltd", "plc", "sch", "com", "edu", "mil"]);

/**
 * The domain an organiser registered: mybar.com for events.mybar.com, mybar.co.uk for www.mybar.co.uk.
 * A heuristic, not the public suffix list: right for the domains organisers buy, wrong for hosting platforms' own
 * subdomains (which cannot take our records anyway).
 */
export function registrableDomain(hostname: string): string {
  const parts = hostname.split(".");
  if (parts.length <= 2) return hostname;
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  if (tld.length === 2 && COUNTRY_SECOND_LEVELS.has(sld)) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}

/** Domains that are ours or not domains anyone can point: never connectable. */
export function isReservedHostname(hostname: string): boolean {
  return (
    hostname === "woco-net.com" ||
    hostname.endsWith(".woco-net.com") ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".eth") ||
    hostname.endsWith(".eth.limo") ||
    hostname.endsWith(".eth.link") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  );
}

/**
 * What an organiser typed, as a hostname: "https://www.MyBar.com/events" -> "www.mybar.com". Null = not a domain
 * (no dot, an IP address, a wildcard, a label too long, one of ours).
 */
export function normaliseHostname(input: string): string | null {
  let h = input.trim().toLowerCase();
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  h = h.split(/[/?#]/, 1)[0];
  h = h.replace(/:\d+$/, "").replace(/\.$/, "");
  if (!h || h.length > 253) return null;
  const labels = h.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((l) => LABEL.test(l))) return null;
  // A dotted number is an address, not a domain; a top-level label is never all digits.
  if (/^\d+$/.test(labels[labels.length - 1])) return null;
  if (isReservedHostname(h)) return null;
  return h;
}

/** The records for `hostname`, and the partner it is connected with. `hostname` must be normalised. */
export function planDomain(hostname: string, target: DomainDnsTarget): DomainPlan {
  const root = registrableDomain(hostname);
  const rootRecord: DomainRecord = { hostname: root, type: "A", name: "@", value: target.ipv4 };
  const wwwRecord: DomainRecord = { hostname: `www.${root}`, type: "CNAME", name: "www", value: target.cnameTarget };
  if (hostname === root) return { primary: hostname, partner: wwwRecord.hostname, records: [rootRecord, wwwRecord] };
  if (hostname === wwwRecord.hostname) return { primary: hostname, partner: root, records: [wwwRecord, rootRecord] };
  return {
    primary: hostname,
    partner: null,
    records: [{ hostname, type: "CNAME", name: hostname.slice(0, -(root.length + 1)), value: target.cnameTarget }],
  };
}

/**
 * The TXT record that proves control of a domain's DNS, asked for only when another WoCo account holds the name,
 * last held it, or uses another name under the same domain (a record left pointing here would otherwise show
 * whoever connects it next). The value is random, one per claim, kept by the server for that account and spent once
 * the name changes hands, so a record left in a zone never moves the domain again later.
 */
export const DOMAIN_PROOF_LABEL = "_woco-verify";

export function proofRecord(hostname: string, value: string): DomainRecord {
  const root = registrableDomain(hostname);
  const name = hostname === root ? DOMAIN_PROOF_LABEL : `${DOMAIN_PROOF_LABEL}.${hostname.slice(0, -(root.length + 1))}`;
  return { hostname: `${DOMAIN_PROOF_LABEL}.${hostname}`, type: "TXT", name, value };
}
