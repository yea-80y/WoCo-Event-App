import { Bee, PrivateKey } from "@ethersphere/bee-js";
import { capBeeResponses } from "../lib/swarm/bee-read-cap.js";

// Before any Bee exists: every bee-js response in this process is capped
// (`lib/swarm/bee-read-cap.ts`), the Etherna-targeted Bee included.
capBeeResponses();

export const ETHERNA_ENABLED = process.env.ETHERNA_ENABLED === "true";

// getBee() always reads/writes via the local node — Etherna writes go over raw
// HTTP (lib/etherna/upload.ts, lib/swarm/plain-bytes.ts) and never through here.
export const BEE_URL = process.env.BEE_URL || "http://localhost:3323";
// Internal proxy URL — for admin/whitelist calls. Distinct from BEE_URL (raw bee).
// On Hetzner: http://bee-proxy:3000 (rewritten by deploy sed). Laptop: public gateway.
export const PROXY_URL = process.env.PROXY_URL || "https://gateway.woco-net.com";
export const UPLOAD_SECRET = process.env.UPLOAD_SECRET || "";
export const POSTAGE_BATCH_ID = process.env.POSTAGE_BATCH_ID || "";
export const FEED_PRIVATE_KEY = process.env.FEED_PRIVATE_KEY || "";
/**
 * Signs the social indexer's own published reports (#312) — NOT user data.
 *
 * Deliberately separate from `FEED_PRIVATE_KEY`. The indexer role is
 * permissionless by design (`SWARM_SOCIAL_PLAN`), so ours should be shaped like
 * anyone else's: an address publishing at the standard topic in its own address
 * space, which a client chooses to read. Signing view-plane claims with the key
 * that owns every platform data feed would fuse the two roles and make "run a
 * different indexer against this platform" an incoherent configuration.
 *
 * Absent = the publisher stays off. Nothing else degrades: reports are a
 * durability layer over a tally that is still served on request.
 */
export const SOCIAL_INDEXER_PRIVATE_KEY = process.env.SOCIAL_INDEXER_PRIVATE_KEY || "";

/**
 * Signs referral confirmations and cohort badges (#476).
 *
 * A third key rather than the indexer's, and the argument is the one that kept
 * the indexer off `FEED_PRIVATE_KEY`, one step further in: the indexer signs
 * COUNTS, which anyone can recompute and nobody gains by forging, while these
 * records decide who receives a revenue share. Different blast radius if the
 * key leaks, so a different key.
 *
 * Absent = the confirm route answers 503 and no badge is issued. Records
 * already written are unaffected — each is a signed chunk on Swarm, readable
 * without this server.
 */
export const CAMPAIGN_ISSUER_PRIVATE_KEY = process.env.CAMPAIGN_ISSUER_PRIVATE_KEY || "";

export function normalizePk(pk: string, name = "FEED_PRIVATE_KEY"): `0x${string}` {
  const v = pk.startsWith("0x") ? pk : `0x${pk}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) {
    throw new Error(`${name} must be a 32-byte hex string`);
  }
  return v as `0x${string}`;
}

let _bee: Bee | null = null;
let _signer: PrivateKey | null = null;
let _owner: ReturnType<ReturnType<PrivateKey["publicKey"]>["address"]> | null = null;
let _indexerSigner: PrivateKey | null = null;
let _campaignSigner: PrivateKey | null = null;

export function getBee(): Bee {
  if (!_bee) _bee = new Bee(BEE_URL);
  return _bee;
}

/** Tests only — install a fake Bee (or `null` to go back to the real one). */
export function __setBeeForTests(bee: Bee | null): void {
  _bee = bee;
}

export function getPlatformSigner(): PrivateKey {
  if (!_signer) {
    if (!FEED_PRIVATE_KEY) {
      throw new Error("FEED_PRIVATE_KEY not configured");
    }
    _signer = new PrivateKey(normalizePk(FEED_PRIVATE_KEY));
  }
  return _signer;
}

/** Kept: bee-js takes 20 ms to work it out, and every read of a platform feed asks. */
export function getPlatformOwner() {
  return (_owner ??= getPlatformSigner().publicKey().address());
}

/** True when this deployment is configured to publish evidence reports at all. */
export function socialIndexerConfigured(): boolean {
  return SOCIAL_INDEXER_PRIVATE_KEY !== "";
}

export function getSocialIndexerSigner(): PrivateKey {
  if (!_indexerSigner) {
    if (!SOCIAL_INDEXER_PRIVATE_KEY) {
      throw new Error("SOCIAL_INDEXER_PRIVATE_KEY not configured");
    }
    _indexerSigner = new PrivateKey(normalizePk(SOCIAL_INDEXER_PRIVATE_KEY, "SOCIAL_INDEXER_PRIVATE_KEY"));
  }
  return _indexerSigner;
}

/** Lowercase 20-byte hex, no `0x` — the form every SOC read path here takes. */
export function getSocialIndexerOwnerHex(): string {
  return getSocialIndexerSigner().publicKey().address().toHex().replace(/^0x/, "").toLowerCase();
}

/** True when this deployment can write campaign records at all (#476). */
export function campaignIssuerConfigured(): boolean {
  return CAMPAIGN_ISSUER_PRIVATE_KEY !== "";
}

export function getCampaignIssuerSigner(): PrivateKey {
  if (!_campaignSigner) {
    if (!CAMPAIGN_ISSUER_PRIVATE_KEY) {
      throw new Error("CAMPAIGN_ISSUER_PRIVATE_KEY not configured");
    }
    _campaignSigner = new PrivateKey(normalizePk(CAMPAIGN_ISSUER_PRIVATE_KEY, "CAMPAIGN_ISSUER_PRIVATE_KEY"));
  }
  return _campaignSigner;
}

/** Lowercase 20-byte hex, no `0x` — the form every SOC read path here takes. */
export function getCampaignIssuerOwnerHex(): string {
  return getCampaignIssuerSigner().publicKey().address().toHex().replace(/^0x/, "").toLowerCase();
}

export function requirePostageBatch(): string {
  if (!POSTAGE_BATCH_ID) {
    throw new Error("POSTAGE_BATCH_ID not configured");
  }
  return POSTAGE_BATCH_ID;
}
