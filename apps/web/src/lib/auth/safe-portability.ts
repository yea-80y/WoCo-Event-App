/**
 * The Safe accounts' portability envelope (Base + Safe move, 5b3): the format and its reasons are in
 * `@woco/shared/safe/portability`. This module writes it (for a passkey carried to an account), reads
 * it on a device that has never seen that passkey, and decides the self-heal.
 *
 * The Kernel's envelope (`recovery-portability.ts`) is left as it is; a Safe build never reads or
 * writes it. Both derive their keys from the passkey the same way (`derivePortabilityKeys`).
 *
 * WHAT A READ IS WORTH: a candidate. The account it names is believed only once the chain lists this
 * passkey's key as an owner of it, and the caller stores nothing from it before that (Fable 5b3 Q6).
 * The seal gives confidentiality; the chain gives authenticity.
 */

import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import {
  SAFE_PORTABILITY_BUNDLE_VERSION,
  SAFE_PORTABILITY_SECRET_KEYS,
  SAFE_PORTABILITY_TOPIC,
  SAFE_PORTABILITY_WRAPPER_VERSION,
} from "@woco/shared/safe/portability";
import type { RecoveryEnvelope } from "@woco/shared";
import { derivePortabilityKeys, type PortabilitySecrets } from "./recovery-portability.js";
import { openRecoveryBundle, sealRecoveryBundle } from "./recovery-escrow.js";
import { UnknownRecoveryEnvelopeVersionError } from "./recovery-aad.js";
import { readContentFeedResult, writeContentFeed, type SocTransport } from "../swarm/content-feed.js";
import { FEED_ROUTES } from "../swarm/gateways.js";

const ACCOUNT_RE = /^0x[0-9a-f]{40}$/;
const ZERO_ACCOUNT = `0x${"0".repeat(40)}`;
const SEED_RE = /^0x[0-9a-f]{64}$/;
const ROLE = "safe-portability" as const;

export interface OpenedSafePortability {
  /** Lowercase. */
  account: string;
  identitySeed: string;
  chainId: number;
}

/**
 * As the Kernel's `PortabilityRead`, and for the same reasons: `absent` sends an added passkey to
 * "not set up", so it means only "the read established there is no chunk"; `unreadable` is an answer
 * nobody may act on (a fault, or a NEWER format a back-fill must not downgrade); `unusable` is present
 * but wrong for this build (older, corrupt, another chain, no real account) - the self-heal may
 * rewrite it, and a sign-in says "couldn't fetch".
 */
export type SafePortabilityRead =
  | { status: "found"; value: OpenedSafePortability }
  | { status: "absent" }
  | { status: "unreadable"; reason: string }
  | { status: "unusable"; reason: string };

interface SafePortabilityWrapper {
  v: number;
  envelope: RecoveryEnvelope;
}

function checkAccount(account: string): string {
  const a = account.toLowerCase();
  if (!ACCOUNT_RE.test(a) || a === ZERO_ACCOUNT) throw new Error("safe portability: not an account address");
  return a;
}

function checkSeed(seed: string): string {
  if (!SEED_RE.test(seed)) throw new Error("safe portability: not an identity seed");
  return seed;
}

/** Seal `{ account, identitySeed, chainId }` to the passkey and write it. Throws on any failure. */
export async function writeSafePortability(args: {
  portability: PortabilitySecrets;
  account: string;
  identitySeed: string;
  /**
   * The passkey was made in THIS flow, so nothing was ever written under it: version 0, with no latest-version probe
   * (seconds of a thorough search for a chunk that cannot exist). The add on this device sets it, inside the few
   * seconds its op is sponsored for (5b4b-2 PR 3b). A second try after a first that landed is deduped at the same
   * address and keeps the first: the same secrets. Never for a passkey made earlier - the back-fill probes.
   */
  firstWrite?: true;
  /** Test seam - production posts through our relay. */
  transport?: SocTransport;
}): Promise<void> {
  const account = checkAccount(args.account);
  const identitySeed = checkSeed(args.identitySeed);
  const keys = await derivePortabilityKeys(args.portability);
  const envelope = await sealRecoveryBundle({
    bundle: {
      version: SAFE_PORTABILITY_BUNDLE_VERSION,
      // `chainId` travels as a string: a bundle's secrets are strings. The reader parses it back exactly.
      secrets: { account, identitySeed, chainId: String(SAFE_ACCOUNT_CHAIN_ID) },
    },
    kernelAddress: keys.socOwnerAddress,
    role: ROLE,
    guardianPublicKeysHex: [keys.hpke.publicKeyHex],
  });
  const data: SafePortabilityWrapper = { v: SAFE_PORTABILITY_WRAPPER_VERSION, envelope };
  await writeContentFeed({
    signerPrivKey: keys.socOwnerPrivKey,
    topic: SAFE_PORTABILITY_TOPIC,
    data,
    route: FEED_ROUTES.recoveryPortability,
    transport: args.transport,
    ...(args.firstWrite ? { knownVersion: 0 } : {}),
  });
}

/** Read and open the passkey's Safe envelope. Never checks the chain: the caller must. */
export async function readSafePortability(args: {
  portability: PortabilitySecrets;
  /** Test seam - production always takes the real content-feed read. */
  readFeed?: typeof readContentFeedResult;
}): Promise<SafePortabilityRead> {
  const keys = await derivePortabilityKeys(args.portability);
  const read = await (args.readFeed ?? readContentFeedResult)<SafePortabilityWrapper>(keys.socOwnerAddress, SAFE_PORTABILITY_TOPIC, {
    // THOROUGH: absent refuses an added passkey with "not set up" - a gateway's refusal is not proof.
    // `skipLegacy`: this topic has never had a pre-versioning chunk.
    thorough: true,
    route: FEED_ROUTES.recoveryPortability,
    skipLegacy: true,
  });
  if (read.status === "absent") return { status: "absent" };
  if (read.status === "unavailable") return { status: "unreadable", reason: read.reason ?? "envelope chunk unreadable" };
  const w = read.value as Partial<SafePortabilityWrapper> | null;
  if (typeof w?.v === "number" && w.v > SAFE_PORTABILITY_WRAPPER_VERSION) {
    return { status: "unreadable", reason: `envelope version ${w.v} is newer than this client` };
  }
  if (w?.v !== SAFE_PORTABILITY_WRAPPER_VERSION || !w.envelope || typeof w.envelope !== "object") {
    return { status: "unusable", reason: `envelope version ${String(w?.v)} is not ${SAFE_PORTABILITY_WRAPPER_VERSION}` };
  }

  let secrets: Record<string, unknown>;
  try {
    const bundle = await openRecoveryBundle({
      envelope: w.envelope,
      kernelAddress: keys.socOwnerAddress,
      role: ROLE,
      guardianKeypair: keys.hpke,
    });
    if (bundle.version > SAFE_PORTABILITY_BUNDLE_VERSION) {
      return { status: "unreadable", reason: `bundle version ${bundle.version} is newer than this client` };
    }
    if (bundle.version !== SAFE_PORTABILITY_BUNDLE_VERSION) {
      return { status: "unusable", reason: `bundle version ${bundle.version} is not ${SAFE_PORTABILITY_BUNDLE_VERSION}` };
    }
    secrets = bundle.secrets as Record<string, unknown>;
  } catch (e) {
    if (e instanceof UnknownRecoveryEnvelopeVersionError) return { status: "unreadable", reason: e.message };
    return { status: "unusable", reason: `envelope did not open: ${(e as Error).message}` };
  }

  // Exactly the three secrets, each well formed, and this chain's. Anything else is unusable, never absent.
  if (Object.keys(secrets).sort().join(",") !== SAFE_PORTABILITY_SECRET_KEYS.join(",")) {
    return { status: "unusable", reason: "envelope secrets are not { account, identitySeed, chainId }" };
  }
  const { account, identitySeed, chainId } = secrets;
  if (chainId !== String(SAFE_ACCOUNT_CHAIN_ID)) return { status: "unusable", reason: "envelope names another chain" };
  if (typeof account !== "string" || !ACCOUNT_RE.test(account) || account === ZERO_ACCOUNT) {
    return { status: "unusable", reason: "envelope names no account" };
  }
  if (typeof identitySeed !== "string" || !SEED_RE.test(identitySeed)) return { status: "unusable", reason: "envelope holds no seed" };
  return { status: "found", value: { account, identitySeed, chainId: SAFE_ACCOUNT_CHAIN_ID } };
}

export interface SafePortabilityBackfill {
  /** `refused`: the envelope names another account or seed than this device holds - never overwritten. */
  action: "wrote" | "skipped" | "deferred" | "refused";
  reason: string;
}

/**
 * What the self-heal may do with what it read. Pure. The Kernel's rule (`decideBackfill`), for the
 * same reason: an envelope that disagrees with this device is proof one side diverged, and writing
 * over it would hand every future device this one's divergent account or seed.
 */
export function decideSafeBackfill(
  read: SafePortabilityRead,
  mine: { account: string; identitySeed: string },
): SafePortabilityBackfill | { action: "write"; reason: string } {
  if (read.status === "unreadable") return { action: "deferred", reason: read.reason };
  if (read.status === "found") {
    const sameAccount = read.value.account === mine.account.toLowerCase();
    const sameSeed = read.value.identitySeed === mine.identitySeed;
    if (sameAccount && sameSeed) return { action: "skipped", reason: "envelope already current" };
    return { action: "refused", reason: `envelope names a different ${sameAccount ? "identity seed" : "account"} than this device holds` };
  }
  return { action: "write", reason: read.status };
}

/**
 * Bring the envelope in line with what this device holds, writing only when it differs. The caller
 * runs it only for a passkey the chain listed as an owner of `account` (never on an unread answer).
 */
export async function backfillSafePortability(args: {
  portability: PortabilitySecrets;
  account: string;
  identitySeed: string;
  transport?: SocTransport;
  readFeed?: typeof readContentFeedResult;
}): Promise<SafePortabilityBackfill> {
  const read = await readSafePortability({ portability: args.portability, readFeed: args.readFeed });
  const decision = decideSafeBackfill(read, args);
  if (decision.action !== "write") return decision;
  await writeSafePortability({ portability: args.portability, account: args.account, identitySeed: args.identitySeed, transport: args.transport });
  return { action: "wrote", reason: decision.reason };
}
