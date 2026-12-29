import { JsonRpcProvider, Contract } from "ethers";
import { ACCOUNT_CHAIN_ID, type PaymentChainId } from "@woco/shared";
import { ticketLedger2Deployment, ticketLedgerAddressOf } from "@woco/shared/ticket/ledger2";
import {
  LEDGER_VERSIONS,
  isLedgerVersion,
  isSignedLedger,
  isTicketLedger,
  type LedgerVersion,
  type SignedLedgerVersion,
} from "@woco/shared/ticket/ledger-traits";
import { getRpcUrl } from "../payment/constants.js";

/** RPC URLs for chains used by WoCoEvent but outside PaymentChainId (e.g. L2 testnets). */
const EXTRA_RPC_URLS: Record<number, string> = {
  84532: "https://sepolia.base.org", // Base Sepolia
};
// NOTE: Arbitrum One (42161) + Arbitrum Sepolia (421614) live in shared PaymentChainId
// and resolve through getRpcUrl() — no extra entry needed here.

export function getChainRpcUrl(chainId: number): string {
  return (
    process.env[`RPC_URL_${chainId}`] ??
    EXTRA_RPC_URLS[chainId] ??
    getRpcUrl(chainId as PaymentChainId)
  );
}

// ── Contract version dispatch ─────────────────────────────────────────────────
// V1 (WoCoEvent) and V2 (WoCoEventV2 — USDC-escrow) coexist on Arbitrum Sepolia.
// Default is V1 everywhere — V2 is opt-in via `WOCO_EVENT_VERSION_{chainId}=v2`
// so the production runtime stays unchanged until explicitly flipped.

// The versions, and what each does, are shared with the browser: `ledger-traits.ts`. Ask its
// table what a contract does; name a version only to pick an ABI, in a `switch` that ends in
// `unhandledVersion`.
export type EventContractVersion = LedgerVersion;

/** The WoCoTicketLedger versions: same reads, same registration, same cap. */
export const isLedgerFamily: (v: EventContractVersion) => v is "ledger" | SignedLedgerVersion = isTicketLedger;

/**
 * A MISCONFIGURATION, not a transient failure.
 *
 * Distinct class because callers that legitimately fail open on transient RPC
 * errors must NOT fail open on this one: `stripe/create-checkout` swallows
 * readiness errors so a flaky node cannot block sales, which would otherwise
 * mean a typo'd WOCO_EVENT_VERSION_* charges every buyer and refunds them at
 * fulfilment.
 */
export class EventContractConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventContractConfigError";
  }
}

/**
 * Exhaustiveness guard for version dispatch.
 *
 * Every `switch` on EventContractVersion below ends in a `default` that calls
 * this. The `never` parameter means adding a version to the union turns each
 * unhandled site into a COMPILE error rather than a silent fallthrough.
 *
 * This is not decoration. Before the ledger landed, dispatch was written as
 * `if (version === "v2") { … } else { …v1 path… }`, so a third version would
 * have degraded silently to V1 at every one of those sites — including
 * `walkChainRegistrations`, whose silent no-op reads as "registration absent"
 * and makes the #318 intent resolver re-register a landed event.
 */
export function unhandledVersion(v: never, context: string): never {
  throw new Error(`${context}: unhandled event-contract version ${JSON.stringify(v)}`);
}

const ABI_V1 = [
  "function organiserNonce(address) view returns (uint256)",
  "function events(bytes32) view returns (uint256 totalSupply, uint256 nextSlot, address organiser, bytes32 manifestRef)",
  "function getSlotData(bytes32 eventId, uint256 slot) view returns (address owner, bytes32 orderRef)",
];

/** Deployed WoCoEvent V1 addresses by chainId. Override via WOCO_EVENT_ADDRESS_{chainId} env. */
const DEPLOYED_V1: Record<number, string> = {
  84532: "0x00824e220571D09d1C3D9B68A8F4c5423D166780",  // Base Sepolia (redeployed 2026-05-12 — adds batchClaimFor + per-batch orderRef storage)
  421614: "0x172031E6a8428617B05F2002e0e278bb8fb3Ed8A", // Arbitrum Sepolia (Arbitrum buildathon, deployed 2026-05-26)
};

/** Deployed WoCoEventV2 (USDC-escrow) addresses. Override via WOCO_EVENT_ADDRESS_V2_{chainId}. */
const DEPLOYED_V2: Record<number, string> = {
  421614: "0x351070Aff6dECa449506a6eA6dC6cB84D13cAedf", // Arbitrum Sepolia (deployed 2026-05-26)
};

/**
 * Deployed WoCoTicketLedger addresses. Override via
 * WOCO_EVENT_ADDRESS_LEDGER_{chainId}.
 *
 * EMPTY until the ledger is deployed — so setting
 * `WOCO_EVENT_VERSION_{chainId}=ledger` before then makes
 * `getWoCoEventAddress` return undefined and every caller throws
 * "No WoCoEvent contract deployed", which is the correct loud failure.
 */
const DEPLOYED_LEDGER: Record<number, string> = {};

/**
 * The address of a signed ledger (version 2 or 3) on `chainId` whatever version env selects
 * there, lowercase, or null when there is none. The SHARED table, because an account's
 * browser signs and moves keys on that address itself (`@woco/shared/ticket/ledger2`); the
 * env override is only for a chain the table has no row for: boot refuses one that names
 * another ledger (`assertEventContractConfig`).
 */
function signedLedgerAddress(version: SignedLedgerVersion, chainId: number): string | null {
  const a = process.env[addressEnvName(version, chainId)]?.trim() || ticketLedgerAddressOf(version, chainId);
  return a ? a.toLowerCase() : null;
}

/**
 * The ledger v2 address on `chainId`: an event registered on it keeps its OWN organiser key
 * after a later cutover, and its account still moves that key. Never version 3's, where the
 * key belongs to the account and there is no per-event move to sponsor.
 */
export function ledger2Address(chainId: number): string | null {
  return signedLedgerAddress("ledger2", chainId);
}

/**
 * The ledger on `chainId` whose terms an organiser's key signs, or null when there is none:
 * the one env selects for new events, else the one the browser's shared table names, else an
 * override. One per chain, so a signature is only ever relayed to the ledger it was made for.
 */
export function signedLedger(chainId: number): (EventContractTarget & { version: SignedLedgerVersion }) | null {
  const selected = getEventContractVersion(chainId);
  const order: SignedLedgerVersion[] = [];
  if (isSignedLedger(selected)) order.push(selected);
  const shared = ticketLedger2Deployment(chainId)?.version;
  if (shared) order.push(shared);
  order.push("ledger2", "ledger3");
  for (const version of order) {
    const address = signedLedgerAddress(version, chainId);
    if (address) return { chainId, address, version };
  }
  return null;
}

/**
 * Chain the server uses for event registration: `WOCO_EVENT_CHAIN_ID`, REQUIRED.
 *
 * It used to default to Base Sepolia (84532), a chain nothing watches any more,
 * so a dropped env line registered events where nobody would look, on another
 * contract with another sponsor balance and no alarm (#607). The version policy
 * below allows a default for an absent value; the chain cannot have one, since
 * every other events setting is read per chain. `assertEventContractConfig`
 * calls this at boot, so the process refuses to start without it.
 */
export function getActiveChainId(): number {
  const raw = (process.env.WOCO_EVENT_CHAIN_ID ?? "").trim();
  if (raw === "") throw new EventContractConfigError("WOCO_EVENT_CHAIN_ID is not set - the events chain has no default");
  const id = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(id)) {
    throw new EventContractConfigError(`WOCO_EVENT_CHAIN_ID="${raw}" is not a chain id`);
  }
  return id;
}

/**
 * Active contract version for a chain. UNSET defaults to "v1".
 *
 * An unrecognised NON-EMPTY value THROWS rather than falling back. It used to
 * fall back to "v1" silently, which meant a typo in
 * `WOCO_EVENT_VERSION_{chainId}` routed all traffic to the V1 contract with no
 * signal — the operator would see a working server pointed at the wrong
 * ledger. A misconfiguration must be loud; an absent config may have a default.
 */
export function getEventContractVersion(chainId: number): EventContractVersion {
  const v = process.env[`WOCO_EVENT_VERSION_${chainId}`];
  if (v === undefined || v === "") return "v1";
  if (isLedgerVersion(v)) return v;
  throw new EventContractConfigError(
    `WOCO_EVENT_VERSION_${chainId}="${v}" is not a known contract version ` +
    `(expected one of ${LEDGER_VERSIONS.map((k) => `"${k}"`).join(", ")})`,
  );
}

/** The env name that holds a version's address on a chain. */
function addressEnvName(version: EventContractVersion, chainId: number): string {
  switch (version) {
    case "ledger3": return `WOCO_EVENT_ADDRESS_LEDGER3_${chainId}`;
    case "ledger2": return `WOCO_EVENT_ADDRESS_LEDGER2_${chainId}`;
    case "ledger":  return `WOCO_EVENT_ADDRESS_LEDGER_${chainId}`;
    case "v2":      return `WOCO_EVENT_ADDRESS_V2_${chainId}`;
    case "v1":      return `WOCO_EVENT_ADDRESS_${chainId}`;
    default:        return unhandledVersion(version, "addressEnvName");
  }
}

export function getWoCoEventAddress(chainId: number): string | undefined {
  const version = getEventContractVersion(chainId);
  switch (version) {
    case "ledger2":
    case "ledger3":
      return signedLedgerAddress(version, chainId) ?? undefined;
    case "ledger":
      return process.env[`WOCO_EVENT_ADDRESS_LEDGER_${chainId}`] ?? DEPLOYED_LEDGER[chainId];
    case "v2":
      return process.env[`WOCO_EVENT_ADDRESS_V2_${chainId}`] ?? DEPLOYED_V2[chainId];
    case "v1":
      return process.env[`WOCO_EVENT_ADDRESS_${chainId}`] ?? DEPLOYED_V1[chainId];
    default:
      return unhandledVersion(version, "getWoCoEventAddress");
  }
}

export interface DeployedContract {
  address: string;
  version: EventContractVersion;
}

/** Convenience: address + version in one lookup. Undefined if no contract on chain. */
export function getDeployedContract(chainId: number): DeployedContract | undefined {
  const version = getEventContractVersion(chainId);
  const address = getWoCoEventAddress(chainId);
  if (!address) return undefined;
  return { address, version };
}

/**
 * One events contract, fully named: its chain, its address and the ABI that
 * speaks to it (#563).
 *
 * WHY THE VERSION TRAVELS WITH THE ADDRESS. Env picks the version for a chain,
 * and env moves at a cutover. A registration made on V2 must still be read and
 * minted through V2's ABI after `WOCO_EVENT_VERSION_*` says "ledger", so the
 * version is a property of where the registration LIVES, not of today's config.
 */
export interface EventContractTarget {
  chainId: number;
  /** Lowercased. */
  address: string;
  version: EventContractVersion;
}

/** Stable identity for a target — memo keys, cache keys, session metadata. */
export function contractKey(t: EventContractTarget): string {
  return `${t.chainId}:${t.address.toLowerCase()}`;
}

/** The env-selected contract: where NEW registrations go. */
export function getDefaultEventContract(chainId: number = getActiveChainId()): EventContractTarget | undefined {
  const c = getDeployedContract(chainId);
  return c ? { chainId, address: c.address.toLowerCase(), version: c.version } : undefined;
}

/**
 * Where a registration recorded before #563 lives — its record carries no
 * contract, so this rule has to answer for it.
 *
 * Today's env contract, EXCEPT when env selects the ledger. No ledger has ever
 * had an address in this codebase (DEPLOYED_LEDGER is empty), and every
 * registration from #563 on is recorded with its contract, so an unrecorded
 * one cannot be a ledger registration. Under a ledger env it is therefore a
 * registration on the chain's V2 contract. Following env instead would read
 * every pre-cutover ticket on the ledger, where its id does not exist: the door
 * would reject it, delete-safety would count it as zero, and each sale would
 * charge and then refund.
 *
 * Undefined when there is no such contract (the ledger on a chain V2 never
 * ran on) — callers refuse rather than guess.
 *
 * The same holds under every later ledger: an unrecorded registration is on none of
 * them, so it must not follow env to a NEW one either (#983 step 5).
 */
export function legacyEventContract(chainId: number = getActiveChainId()): EventContractTarget | undefined {
  if (!isLedgerFamily(getEventContractVersion(chainId))) return getDefaultEventContract(chainId);
  const address = process.env[`WOCO_EVENT_ADDRESS_V2_${chainId}`] ?? DEPLOYED_V2[chainId];
  return address ? { chainId, address: address.toLowerCase(), version: "v2" } : undefined;
}

const _providers = new Map<number, JsonRpcProvider>();

function getProvider(chainId: number): JsonRpcProvider {
  let p = _providers.get(chainId);
  if (!p) {
    const url = getChainRpcUrl(chainId);
    p = new JsonRpcProvider(url);
    // ethers v6 defaults pollingInterval to 4000ms, so tx.wait(1) can't resolve
    // faster than ~4s even on an L2 that mines sub-second. Poll tighter — the
    // dominant cost in the on-chain register/claim step was this, not the chain.
    p.pollingInterval = 500;
    _providers.set(chainId, p);
  }
  return p;
}

function getV1Contract(chainId: number, address: string): Contract {
  return new Contract(address, ABI_V1, getProvider(chainId));
}

export interface OnChainEvent {
  totalSupply: bigint;
  nextSlot: bigint;
  organiser: string; // lowercased
  manifestRef: string; // 0x-prefixed bytes32
}

export interface SlotData {
  owner: string;    // address (lowercased)
  orderRef: string; // 0x-prefixed bytes32
}

/**
 * The registration counter that seeds `eventId` derivation, keyed by the
 * address that SUBMITS `registerEvent` (in production the sponsor wallet).
 *
 * Kept named "organiser" because `GET /api/events/organiser-nonce/:address` is
 * a public route the frontend calls; the ledger renamed the on-chain getter to
 * `registrantNonce`, which is the honest name for what it counts.
 */
export async function getOrganiserNonce(address: string, chainId: number): Promise<bigint> {
  const c = getDeployedContract(chainId);
  if (!c) throw new Error(`No WoCoEvent contract deployed on chain ${chainId}`);
  switch (c.version) {
    case "ledger":
    case "ledger2":
    case "ledger3": {
      const { getRegistrantNonceLedger } = await import("./event-contract-ledger.js");
      return getRegistrantNonceLedger(address, c.address, chainId);
    }
    case "v2": {
      const { getOrganiserNonceV2 } = await import("./event-contract-v2.js");
      return getOrganiserNonceV2(address, c.address, chainId);
    }
    case "v1":
      return getV1Contract(chainId, c.address).organiserNonce(address) as Promise<bigint>;
    default:
      return unhandledVersion(c.version, "getOrganiserNonce");
  }
}

function defaultTargetOrThrow(chainId: number): EventContractTarget {
  const t = getDefaultEventContract(chainId);
  if (!t) throw new Error(`No WoCoEvent contract deployed on chain ${chainId}`);
  return t;
}

/** `getSlotDataAt` on the env-selected contract. */
export async function getSlotData(
  onChainEventId: string,
  slot: number,
  chainId: number,
): Promise<SlotData> {
  return getSlotDataAt(defaultTargetOrThrow(chainId), onChainEventId, slot);
}

export async function getSlotDataAt(
  c: EventContractTarget,
  onChainEventId: string,
  slot: number,
): Promise<SlotData> {
  switch (c.version) {
    // The same getSlotData in every version; a replaced slot's owner is the new key.
    case "ledger":
    case "ledger2":
    case "ledger3": {
      const { getSlotDataLedger } = await import("./event-contract-ledger.js");
      return getSlotDataLedger(onChainEventId, slot, c.address, c.chainId);
    }
    case "v2": {
      const { getSlotDataV2 } = await import("./event-contract-v2.js");
      return getSlotDataV2(onChainEventId, slot, c.address, c.chainId);
    }
    case "v1": {
      const result = await getV1Contract(c.chainId, c.address).getSlotData(onChainEventId, slot);
      return {
        owner: (result.owner as string).toLowerCase(),
        orderRef: result.orderRef as string,
      };
    }
    default:
      return unhandledVersion(c.version, "getSlotData");
  }
}

/**
 * The chain's registered sales end for a series (epoch seconds), or null when
 * there is no on-chain record of it. V1 predates `eventEndTs` entirely, so a
 * V1 deployment reads as "no on-chain end" rather than a fabricated one.
 * Transport failures throw — a caller treating them as "no constraint" would
 * re-open the #294 hole under an RPC blip.
 */
export async function getOnChainEventEnd(
  onChainEventId: string,
  chainId: number,
): Promise<number | null> {
  return getOnChainEventEndAt(defaultTargetOrThrow(chainId), onChainEventId);
}

export async function getOnChainEventEndAt(
  c: EventContractTarget,
  onChainEventId: string,
): Promise<number | null> {
  switch (c.version) {
    case "ledger":
    case "ledger2":
    case "ledger3": {
      const { getOnChainEventEndLedger } = await import("./event-contract-ledger.js");
      return getOnChainEventEndLedger(onChainEventId, c.address, c.chainId);
    }
    case "v2": {
      const { getOnChainEventEndV2 } = await import("./event-contract-v2.js");
      return getOnChainEventEndV2(onChainEventId, c.address, c.chainId);
    }
    case "v1":
      // V1 predates `eventEndTs` entirely — "no on-chain end", not a fabricated one.
      return null;
    default:
      return unhandledVersion(c.version, "getOnChainEventEnd");
  }
}

/**
 * The chain's clock, epoch ms: its latest block's timestamp, which is what
 * `eventEndTs` is compared with onchain. Arbitrum's can run a day behind the
 * wall clock or an hour ahead of it. Throws when the RPC cannot answer.
 */
export async function chainTimeMs(chainId: number): Promise<number> {
  const block = await getProvider(chainId).getBlock("latest");
  if (!block) throw new Error("no latest block from the events RPC");
  return block.timestamp * 1000;
}

/** `getOnChainEventAt` on the env-selected contract. */
export async function getOnChainEvent(
  onChainEventId: string,
  chainId: number,
): Promise<OnChainEvent | null> {
  return getOnChainEventAt(defaultTargetOrThrow(chainId), onChainEventId);
}

export async function getOnChainEventAt(
  c: EventContractTarget,
  onChainEventId: string,
): Promise<OnChainEvent | null> {
  switch (c.version) {
    // Moves and replacements re-point a slot in place, so `getEvent` means the same in
    // every version: `nextSlot` is both the slot range and seats sold.
    case "ledger":
    case "ledger2":
    case "ledger3": {
      const { getOnChainEventLedger } = await import("./event-contract-ledger.js");
      return getOnChainEventLedger(onChainEventId, c.address, c.chainId);
    }
    case "v2": {
      const { getOnChainEventV2 } = await import("./event-contract-v2.js");
      return getOnChainEventV2(onChainEventId, c.address, c.chainId);
    }
    case "v1": {
      const result = await getV1Contract(c.chainId, c.address).events(onChainEventId);
      if (result.totalSupply === 0n) return null;
      return {
        totalSupply: result.totalSupply,
        nextSlot: result.nextSlot,
        organiser: (result.organiser as string).toLowerCase(),
        manifestRef: result.manifestRef as string,
      };
    }
    default:
      return unhandledVersion(c.version, "getOnChainEvent");
  }
}

/**
 * Boot-time configuration check. Throws on a bad `WOCO_EVENT_VERSION_*`.
 *
 * MUST be called outside any catch during startup. The version parser throws by
 * design, but every runtime caller that reads it sits behind a handler that
 * either fails open (the checkout readiness gate) or logs and continues (the
 * boot readiness probe) — both correct for a flaky RPC, both wrong for a typo.
 * Without this, a misconfigured deploy runs, serves, and charges.
 */
export function assertEventContractConfig(): void {
  const chainId = getActiveChainId();
  // Browsers sign and move organiser keys on the shared address: a server registering on
  // another would leave every key move it sponsors pointing at the wrong ledger. Both
  // versions' overrides are checked, selected or not: `ledger2Address` and `signedLedger`
  // read one env does not select, and either version's address under the other's name would
  // send it calls its contract does not have.
  const shared = ticketLedger2Deployment(chainId);
  for (const v of ["ledger2", "ledger3"] as const) {
    const name = addressEnvName(v, chainId);
    const override = process.env[name]?.trim().toLowerCase();
    if (!shared || !override) continue;
    if (v === shared.version ? override !== shared.address : override === shared.address) {
      throw new EventContractConfigError(
        `${name} (${override}) disagrees with the shared table, which has ${shared.version} at ${shared.address} on chain ${chainId}. ` +
        `Remove the override, or change LEDGER2_DEPLOYMENTS in @woco/shared/ticket/ledger2.`,
      );
    }
  }
  const version = getEventContractVersion(chainId); // throws on an unknown value
  // An event's organiser on these is the account, which lives on the accounts' chain only
  // (`ACCOUNT_CHAIN_ID`, derived from the build's stack): elsewhere no account could move
  // its organiser key, and the browser - finding no ledger on its chain - would count every
  // move done (Fable sign-off 2026-11-02). So a build cannot boot on another stack's env.
  if (isSignedLedger(version) && chainId !== ACCOUNT_CHAIN_ID) {
    throw new EventContractConfigError(
      `WOCO_EVENT_VERSION_${chainId}=${version}, but accounts live on chain ${ACCOUNT_CHAIN_ID}: ` +
      `${version} runs only there. Use version "ledger" on chain ${chainId}.`,
    );
  }
  const address = getWoCoEventAddress(chainId);
  if (!address) {
    throw new EventContractConfigError(
      `No WoCoEvent contract address for chain ${chainId} at version "${version}". ` +
      `Set ${addressEnvName(version, chainId)}, ` +
      `or point WOCO_EVENT_VERSION_${chainId} at a deployed version.`,
    );
  }
  console.log(`[chain] event contract config OK — chain ${chainId} version "${version}" at ${address}`);
}
