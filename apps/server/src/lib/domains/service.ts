import { promises as fs } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";
import { servedBuild } from "./deploy-record.js";
import {
  proofRecord, registrableDomain, type DomainCheck, type DomainDnsTarget, type DomainProblem, type DomainRecord,
} from "@woco/shared/site/custom-domain";
import { checkDomain, productionCheckDeps, type CheckDeps } from "./check.js";
import { newProofValue, PROOF_TTL_MS, txtHasValue } from "./proof.js";

const DOMAINS_FILE = join(process.cwd(), ".data", "domains.json");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DomainEntry {
  /** Custom hostname e.g. "events.mycompany.com" */
  hostname: string;
  /** Event ID this domain is linked to (event-site path) */
  eventId?: string;
  /** Site ID this domain is linked to (multi-page builder path) */
  siteId?: string;
  /** Swarm feed manifest hash (from site deploy) */
  feedManifestHash: string;
  /**
   * The build at bind (and after each site deploy), for display only. What the domain SERVES is the deploy
   * record behind `feedManifestHash` (deploy-record.ts `servedBuild`), never this field.
   */
  contentHash: string;
  /** Organiser's Ethereum address (lowercase) */
  ownerAddress: string;
  /** DNS verification status */
  verified: boolean;
  /** When the domain was registered */
  createdAt: string;
  /** When DNS was last verified */
  verifiedAt?: string;
  /** Whether the domain's NS is on Cloudflare (detected at registration) */
  onCloudflare?: boolean;
  /** DNS provider name detected at registration */
  provider?: string;
  /** ISO date when the 7-day free trial expires (non-CF domains only) */
  trialExpiresAt?: string;
  /** Set by poller when grace period expires and no CF DNS + no subscription */
  deactivated?: boolean;
  /** A root domain's www (or the root of a www address): sends visitors to this hostname once that one is live. */
  redirectTo?: string;
  /** Visitors reach the page over HTTPS, checked end to end (check.ts). */
  live?: boolean;
  /** When it first went live. */
  liveAt?: string;
  /** What the last check found wrong (DomainProblem), and where the records lead. */
  problem?: DomainProblem;
  found?: string[];
  checkedAt?: string;
  /** When the owner was emailed that it is live (once). */
  notifiedAt?: string;
}

/** Another account connected the hostname first (a race the connect route's checks lost): a 409, not a 500. */
export class DomainTakenError extends Error {
  constructor() {
    super("This domain is already connected to another WoCo account.");
    this.name = "DomainTakenError";
  }
}

/** Who last held a disconnected domain. Its records may still point here, so another account must prove control. */
interface ReleasedDomain {
  hostname: string;
  ownerAddress: string;
  releasedAt: string;
}

/** The TXT value one account was asked to publish to prove control of a hostname (proof.ts). */
interface ProofChallenge {
  hostname: string;
  ownerAddress: string;
  value: string;
  expiresAt: string;
}

interface DomainsStore {
  v: 1;
  domains: DomainEntry[];
  /** One per hostname, kept until someone connects it again: a record left pointing here can last for years. */
  released?: ReleasedDomain[];
  /** Open claims, dropped when they expire or when anyone connects the hostname. */
  challenges?: ProofChallenge[];
}

// ---------------------------------------------------------------------------
// In-memory cache
// ---------------------------------------------------------------------------

let cache: DomainsStore = { v: 1, domains: [] };
let loading: Promise<DomainsStore> | null = null;

/**
 * Missing = no domains yet. Unreadable = every domain request fails (throws) and nothing is written: the file also
 * says who last held each disconnected name, and an empty store saved over it would let a record left pointing here
 * be claimed without the proof. One load shared by concurrent first callers, so none of them edits a copy that is
 * then thrown away; a failed load is retried on the next request (once the file is restored).
 */
function loadDomains(): Promise<DomainsStore> {
  loading ??= (async () => {
    let raw: string;
    try {
      raw = await fs.readFile(DOMAINS_FILE, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      cache = { v: 1, domains: [] };
      return cache;
    }
    const parsed = JSON.parse(raw) as DomainsStore;
    if (!parsed || !Array.isArray(parsed.domains)) throw new Error("custom-domain registry is unreadable");
    cache = parsed;
    return cache;
  })().catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

async function saveDomains(): Promise<void> {
  // Sync, inside an async signature its callers already await: the store is small
  // and this is the writer that gets 0600 + atomicity for free (#130). Still
  // throws, as the awaited fs.writeFile did — a registration reported as saved
  // but absent after a restart is a custom domain the organiser will not revisit.
  if (!writeJsonAtomic(DOMAINS_FILE, cache, "domains", { pretty: true })) {
    throw new Error("custom-domain registry could not be persisted");
  }
}

// ---------------------------------------------------------------------------
// CNAME target — what users point their domain at
// ---------------------------------------------------------------------------

export const CNAME_TARGET = "sites.woco-net.com";
export const SERVER_IP = "46.225.174.72";
/** Where an organiser's records point: the ONE copy (the app reads it from the API). */
export const DNS_TARGET: DomainDnsTarget = { ipv4: SERVER_IP, cnameTarget: CNAME_TARGET };

// ---------------------------------------------------------------------------
// NS detection
// ---------------------------------------------------------------------------

const NS_PATTERNS: Array<{ test: (ns: string) => boolean; provider: string }> = [
  { test: (n) => n.endsWith(".ns.cloudflare.com"),                           provider: "Cloudflare" },
  { test: (n) => n.includes(".domaincontrol.com"),                           provider: "GoDaddy" },
  { test: (n) => n.includes(".registrar-servers.com"),                       provider: "Namecheap" },
  { test: (n) => n.includes(".googledomains.com") || n.includes(".squarespacedns.com") || n.includes(".nsone.net") || n.includes(".systemdns.com"), provider: "Squarespace" },
  { test: (n) => n.includes(".ui-dns."),                                     provider: "IONOS" },
  { test: (n) => /ns-\d+-[abc]\.awsdns/.test(n),                            provider: "AWS Route 53" },
  { test: (n) => /^ns[1-4]\.name\.com$/.test(n),                            provider: "Name.com" },
  { test: (n) => /^ns[1-2]\.hover\.com$/.test(n),                           provider: "Hover" },
  { test: (n) => n.endsWith(".ns.porkbun.com"),                              provider: "Porkbun" },
  { test: (n) => n.endsWith(".ovh.net") || n.endsWith(".anycast.me") || n.endsWith(".ovh.ca"), provider: "OVHcloud" },
  { test: (n) => /^ns-\d+-[abc]\.gandi\.net$/.test(n),                      provider: "Gandi" },
  { test: (n) => n === "ns.123-reg.co.uk" || n.includes("123-reg"),         provider: "123-reg" },
  { test: (n) => /^ns0[12]\.one\.com$/.test(n),                             provider: "One.com" },
  { test: (n) => /^ns[1-4]\.strato\.de$/.test(n),                          provider: "Strato" },
  { test: (n) => n.includes(".fasthosts.co.uk") || n.includes(".ukfast.net"), provider: "Fasthosts" },
  { test: (n) => n.includes(".ultradns."),                                   provider: "Network Solutions" },
  { test: (n) => /^ns[1-3]\.dreamhost\.com$/.test(n),                      provider: "DreamHost" },
  { test: (n) => /^ns[1-2]\.bluehost\.com$/.test(n),                       provider: "Bluehost" },
  { test: (n) => /^ns[1-2]\.hostgator\.com$/.test(n),                      provider: "HostGator" },
  { test: (n) => n.includes(".heartinternet.uk"),                            provider: "Heart Internet" },
  { test: (n) => n === "hydrogen.ns.hetzner.com" || n === "helium.ns.hetzner.de" || n.includes(".ns.hetzner."), provider: "Hetzner DNS" },
];

/** The registered domain (shared heuristic, `@woco/shared/site/custom-domain`). */
export const rootDomain = registrableDomain;

export async function detectProvider(hostname: string): Promise<{
  onCloudflare: boolean;
  provider: string;
}> {
  try {
    const root = rootDomain(hostname);
    const nsRecords = await checkDeps.reader.ns(root);
    const normalized = nsRecords.map((n) => n.toLowerCase().replace(/\.$/, ""));
    for (const { test, provider } of NS_PATTERNS) {
      if (normalized.some(test)) {
        return { onCloudflare: provider === "Cloudflare", provider };
      }
    }
  } catch {
    // DNS lookup failed (NXDOMAIN, timeout, etc.) — treat as unknown
  }
  return { onCloudflare: false, provider: "Unknown" };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function registerDomain(
  hostname: string,
  target: { eventId: string } | { siteId: string },
  feedManifestHash: string,
  contentHash: string,
  ownerAddress: string,
  opts: { redirectTo?: string } = {},
): Promise<DomainEntry & { onCloudflare: boolean; provider: string }> {
  const store = await loadDomains();
  const normalized = hostname.toLowerCase().trim();

  const { onCloudflare, provider } = await detectProvider(normalized);

  const owner = ownerAddress.toLowerCase();
  const existing = store.domains.find((d) => d.hostname === normalized);
  if (existing && existing.ownerAddress !== owner) throw new DomainTakenError();

  // Whoever holds it now is who a later claim must prove against. Open claims are spent only when the name
  // changes hands (a record left in the zone must not move it again later); the holder connecting it again, or
  // moving it to another page, leaves another account's claim in progress alone.
  const lastHolder = existing?.ownerAddress ?? store.released?.find((r) => r.hostname === normalized)?.ownerAddress;
  if (store.released) store.released = store.released.filter((r) => r.hostname !== normalized);
  if (lastHolder !== owner && store.challenges) store.challenges = store.challenges.filter((c) => c.hostname !== normalized);

  if (existing) {
    // Its records and certificate belong to the hostname, not the page: whether it
    // is verified or live carries over a move to another page.
    if (opts.redirectTo) existing.redirectTo = opts.redirectTo;
    else delete existing.redirectTo;
    // Update existing entry. Clear the OTHER target id: an entry carrying both
    // is re-pointed silently by `updateDomainsForSite`, which matches on
    // `siteId` alone — so a hostname its owner deliberately moved from a site to
    // an event would get dragged back to the site's content hash on that site's
    // next deploy. One target, always.
    if ("eventId" in target) {
      existing.eventId = target.eventId;
      delete existing.siteId;
    }
    if ("siteId" in target) {
      existing.siteId = target.siteId;
      delete existing.eventId;
    }
    existing.feedManifestHash = feedManifestHash;
    existing.contentHash = contentHash;
    existing.onCloudflare = onCloudflare;
    existing.provider = provider;
    await saveDomains();
    return { ...existing, onCloudflare, provider };
  }

  const entry: DomainEntry = {
    hostname: normalized,
    feedManifestHash,
    contentHash,
    ownerAddress: ownerAddress.toLowerCase(),
    verified: false,
    createdAt: new Date().toISOString(),
    onCloudflare,
    provider,
    ...("eventId" in target ? { eventId: target.eventId } : { siteId: target.siteId }),
    ...(opts.redirectTo ? { redirectTo: opts.redirectTo } : {}),
  };

  store.domains.push(entry);
  await saveDomains();
  return { ...entry, onCloudflare, provider };
}

// ---------------------------------------------------------------------------
// Checks (DNS + end to end), the owner's email when it goes live
// ---------------------------------------------------------------------------

/** One check per hostname per window, however many open builders ask: each can cost a DNS round and a TLS handshake. */
export const CHECK_COOLDOWN_MS = 10_000;
const lastCheck = new Map<string, { at: number; result: DomainCheck }>();
const inFlight = new Map<string, Promise<DomainCheck | null>>();

let checkDeps: CheckDeps = productionCheckDeps(DNS_TARGET);
/** Tests only. */
export function __setCheckDepsForTest(deps: CheckDeps): void {
  checkDeps = deps;
  lastCheck.clear();
  inFlight.clear();
}

type LiveNotifier = (entry: DomainEntry) => Promise<void>;
let liveNotifier: LiveNotifier | null = null;
/** Wired at boot (live-notice.ts): told once per domain, when it first goes live. Never awaited by a check. */
export function setDomainLiveNotifier(fn: LiveNotifier | null): void {
  liveNotifier = fn;
}

function statusOf(entry: DomainEntry): DomainCheck {
  return {
    hostname: entry.hostname,
    verified: entry.verified,
    live: entry.live === true,
    ...(entry.problem ? { problem: entry.problem } : {}),
    ...(entry.found ? { found: entry.found } : {}),
    ...(entry.checkedAt ? { checkedAt: entry.checkedAt } : {}),
  };
}

/** The stored status, without checking. */
export async function domainStatus(hostname: string): Promise<DomainCheck | null> {
  const entry = await getDomainByHostname(hostname);
  return entry ? statusOf(entry) : null;
}

/**
 * Check a registered domain now and record what was found. Null = not registered. Within the cooldown the last
 * answer is returned; `force` (the poller) skips it.
 */
export function runDomainCheck(hostname: string, opts: { force?: boolean } = {}): Promise<DomainCheck | null> {
  const normalized = hostname.toLowerCase().trim();
  const recent = lastCheck.get(normalized);
  if (!opts.force && recent && Date.now() - recent.at < CHECK_COOLDOWN_MS) return Promise.resolve(recent.result);
  const running = inFlight.get(normalized);
  if (running) return running;
  const run = (async () => {
    const entry = await getDomainByHostname(normalized);
    if (!entry) return null;
    const result = await checkDomain(entry, DNS_TARGET, checkDeps);
    // Disconnected (or moved to another account) while the check ran: its answer, and any "live" email, belong to
    // nobody now.
    if (!(await loadDomains()).domains.includes(entry)) return null;
    // A DNS read that timed out is not an answer: keep what we last knew.
    if (result.unreadable) {
      const kept = { ...statusOf(entry), unreadable: true };
      lastCheck.set(normalized, { at: Date.now(), result: kept });
      return kept;
    }
    const wentLive = result.live && !entry.live;
    entry.verified = result.verified;
    if (result.verified && !entry.verifiedAt) entry.verifiedAt = result.checkedAt;
    entry.live = result.live;
    if (wentLive && !entry.liveAt) entry.liveAt = result.checkedAt;
    if (result.problem) entry.problem = result.problem;
    else delete entry.problem;
    if (result.found) entry.found = result.found;
    else delete entry.found;
    entry.checkedAt = result.checkedAt;
    await saveDomains();
    lastCheck.set(normalized, { at: Date.now(), result });
    if (result.live && !entry.notifiedAt && !entry.redirectTo && liveNotifier) {
      // Claimed before sending: two checks at once send one email.
      entry.notifiedAt = result.checkedAt;
      await saveDomains();
      const notify = liveNotifier;
      void notify({ ...entry }).catch((e) =>
        console.warn("[domains] live notice not sent:", e instanceof Error ? e.name : "unknown"));
    }
    return result;
  })().finally(() => inFlight.delete(normalized));
  inFlight.set(normalized, run);
  return run;
}

export async function getDomainByHostname(
  hostname: string,
): Promise<DomainEntry | null> {
  const store = await loadDomains();
  return (
    store.domains.find((d) => d.hostname === hostname.toLowerCase().trim()) ??
    null
  );
}

export async function getDomainsForEvent(
  eventId: string,
): Promise<DomainEntry[]> {
  const store = await loadDomains();
  return store.domains.filter((d) => d.eventId === eventId);
}

export async function getDomainsForSite(
  siteId: string,
): Promise<DomainEntry[]> {
  const store = await loadDomains();
  return store.domains.filter((d) => d.siteId === siteId);
}

export async function getDomainsForOwner(
  ownerAddress: string,
): Promise<DomainEntry[]> {
  const store = await loadDomains();
  return store.domains.filter(
    (d) => d.ownerAddress === ownerAddress.toLowerCase(),
  );
}

/** Every domain the poller checks: live ones too, so one whose owner points it away stops reading live. */
export async function getAllActiveDomains(): Promise<DomainEntry[]> {
  const store = await loadDomains();
  return store.domains.filter((d) => !d.deactivated);
}

/** The www (or root) connected with `hostname`, sending visitors to it. */
export async function getPartnersOf(hostname: string): Promise<DomainEntry[]> {
  const store = await loadDomains();
  const h = hostname.toLowerCase().trim();
  return store.domains.filter((d) => d.redirectTo === h);
}

/**
 * Called after a deploy has RECORDED its build (name-targets.ts): the page's domains move to its feed manifest,
 * which a passkey removal changes (a new signer is a new feed). Moved before the record exists, a domain would
 * have nothing to serve.
 */
async function updateDomainsFor(
  matches: (d: DomainEntry) => boolean,
  contentHash: string,
  feedManifestHash: string,
): Promise<void> {
  const store = await loadDomains();
  let changed = false;
  for (const d of store.domains) {
    if (matches(d)) {
      d.contentHash = contentHash;
      d.feedManifestHash = feedManifestHash;
      changed = true;
    }
  }
  if (changed) await saveDomains();
}

export function updateDomainsForSite(siteId: string, contentHash: string, feedManifestHash: string): Promise<void> {
  return updateDomainsFor((d) => d.siteId === siteId, contentHash, feedManifestHash);
}

export function updateDomainsForEvent(eventId: string, contentHash: string, feedManifestHash: string): Promise<void> {
  return updateDomainsFor((d) => d.eventId === eventId, contentHash, feedManifestHash);
}

export async function removeDomain(
  hostname: string,
  ownerAddress: string,
): Promise<boolean> {
  const store = await loadDomains();
  const normalized = hostname.toLowerCase().trim();
  const owner = ownerAddress.toLowerCase();
  const idx = store.domains.findIndex((d) => d.hostname === normalized && d.ownerAddress === owner);
  if (idx === -1) return false;
  // Its www (or root) goes with it: left behind, it would send visitors to a domain that shows nothing.
  const goes = (d: DomainEntry) => d.hostname === normalized || (d.redirectTo === normalized && d.ownerAddress === owner);
  const gone = store.domains.filter(goes);
  store.domains = store.domains.filter((d) => !goes(d));
  const at = new Date().toISOString();
  const names = new Set(gone.map((d) => d.hostname));
  store.released = [
    ...(store.released ?? []).filter((r) => !names.has(r.hostname)),
    ...gone.map((d) => ({ hostname: d.hostname, ownerAddress: d.ownerAddress, releasedAt: at })),
  ];
  await saveDomains();
  for (const h of names) lastCheck.delete(h);
  return true;
}

/**
 * Whether `ownerAddress` may connect `hostname` as it is ("free"), or must first prove control of its DNS ("proof",
 * proof.ts): another account holds it, or held it last (its records may still point here), or - for a name nobody
 * held - holds or held another name under the same domain (a wildcard or a record set up ahead may point here).
 */
export async function claimNeed(hostname: string, ownerAddress: string): Promise<"free" | "proof"> {
  const store = await loadDomains();
  const owner = ownerAddress.toLowerCase();
  const holder = store.domains.find((d) => d.hostname === hostname)?.ownerAddress
    ?? store.released?.find((r) => r.hostname === hostname)?.ownerAddress;
  if (holder !== undefined) return holder === owner ? "free" : "proof";
  const root = registrableDomain(hostname);
  const neighbours = [...store.domains, ...(store.released ?? [])].filter((d) => registrableDomain(d.hostname) === root);
  return neighbours.some((d) => d.ownerAddress !== owner) ? "proof" : "free";
}

const domainLocks = new Map<string, Promise<void>>();

/**
 * Who may hold a name is decided across its whole registrable domain (claimNeed), and a connect checks then writes
 * across DNS reads (the proof's TXT, the provider's NS). So every connect and disconnect under one registrable domain
 * runs alone, in arrival order: a verdict read at the start still holds when its write lands. Not re-entrant: the
 * service functions inside never take it themselves.
 */
export async function withDomainLock<T>(hostname: string, fn: () => Promise<T>): Promise<T> {
  const key = registrableDomain(hostname.toLowerCase().trim());
  const prev = domainLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => mine);
  domainLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (domainLocks.get(key) === tail) domainLocks.delete(key);
  }
}

export const MAX_OPEN_CLAIMS = 20;

/** Why a proof is asked for, for the message: the name is held, was held, or another account uses its domain. */
export async function proofReason(hostname: string): Promise<"held" | "released" | "neighbour"> {
  const store = await loadDomains();
  if (store.domains.some((d) => d.hostname === hostname)) return "held";
  if (store.released?.some((r) => r.hostname === hostname)) return "released";
  return "neighbour";
}

/** The record this account adds to prove control of `hostname`: the same one until it expires or it changes hands. */
export async function proofRecordFor(hostname: string, ownerAddress: string, now = Date.now()): Promise<DomainRecord> {
  const store = await loadDomains();
  const owner = ownerAddress.toLowerCase();
  const open = (store.challenges ?? []).filter((c) => Date.parse(c.expiresAt) > now);
  let claim = open.find((c) => c.hostname === hostname && c.ownerAddress === owner);
  if (!claim) {
    claim = { hostname, ownerAddress: owner, value: newProofValue(), expiresAt: new Date(now + PROOF_TTL_MS).toISOString() };
    open.push(claim);
  }
  // A bounded store: an account's oldest open claims make room past MAX_OPEN_CLAIMS (an organiser proves a few
  // names at a time, never dozens).
  const mine = open.filter((c) => c.ownerAddress === owner).sort((x, y) => x.expiresAt.localeCompare(y.expiresAt));
  const drop = new Set(mine.slice(0, Math.max(0, mine.length - MAX_OPEN_CLAIMS)));
  store.challenges = open.filter((c) => !drop.has(c));
  await saveDomains();
  return proofRecord(hostname, claim.value);
}

/** True when the domain's DNS carries the value this account was given, and it has not expired. */
export async function hasDomainProof(hostname: string, ownerAddress: string, now = Date.now()): Promise<boolean> {
  const store = await loadDomains();
  const owner = ownerAddress.toLowerCase();
  const claim = store.challenges?.find((c) => c.hostname === hostname && c.ownerAddress === owner);
  if (!claim || Date.parse(claim.expiresAt) <= now) return false;
  return txtHasValue(hostname, claim.value, checkDeps.reader);
}

/**
 * A proven claim: the other account's hold on `hostname` ends, with its partners (removeDomain). So when the other
 * account had the www as its address and the root redirecting to it, a proof of the www alone also disconnects that
 * root: it would redirect to a name the account no longer holds. The root is NOT moved to the prover (a proof flows
 * down only); its last holder can reconnect it freely.
 */
export async function releaseFromOtherAccount(hostname: string, ownerAddress: string): Promise<void> {
  const entry = await getDomainByHostname(hostname);
  if (entry && entry.ownerAddress !== ownerAddress.toLowerCase()) await removeDomain(hostname, entry.ownerAddress);
}

/**
 * Look up domain → content hash. Used by the Cloudflare Worker proxy.
 * Returns null if domain not registered, not verified, or deactivated.
 */
export async function resolveDomain(
  hostname: string,
): Promise<{ contentHash: string; feedManifestHash: string } | null> {
  const entry = await getDomainByHostname(hostname);
  if (!entry || !entry.verified || entry.deactivated) return null;
  const build = servedBuild(entry);
  if (!build) return null;
  return {
    contentHash: build,
    feedManifestHash: entry.feedManifestHash,
  };
}
