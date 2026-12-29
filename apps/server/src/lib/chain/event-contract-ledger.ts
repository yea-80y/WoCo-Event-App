import { FetchRequest, JsonRpcProvider, Contract, Interface, Transaction, Wallet, id, isError } from "ethers";
import { getChainRpcUrl } from "./event-contract.js";
import { isNonceError, sendSponsorTx } from "./sponsor-nonce.js";
import { broadcastMint, MINT_RESOLVE_POLL_MS, MintNotSentError, MintUnresolvedError, resolveMint, seatsBySlot, sendAgain, settleMint, type MintLog, type MintResolveIo, type SeatSlot, type SeenAt } from "./mint-resolve.js";
import { chainFault, checkNodeForProofs, isAfter, newestBlock, numbersPassed, proveMint, readAt, rpcOf, slotsHeldAt, watchForTwice, type MintProof, type Rpc } from "./mint-proof.js";
import { noteSponsorSent } from "./sponsor-account.js";
import type { OnChainEvent, SlotData } from "./event-contract.js";

/**
 * WoCoTicketLedger ABI — the allocation ledger with payments removed.
 *
 * Successor to WoCoEventV2 (WoCo-Contracts `5b1d67c`). What changed, and why
 * this is a separate module rather than an edit to event-contract-v2.ts: V2 is
 * still deployed on Arb Sepolia and production points at it until the env flips,
 * so both surfaces must be readable at once.
 *
 *   registerEvent  — now (organiser, supply, manifestRef, eventEndTs). The
 *                    price/payout/dropGate args are gone with the payment code,
 *                    and `organiser` is NEW: it used to be `msg.sender`, which
 *                    in production is the SPONSOR WALLET, so the real organiser
 *                    only ever existed in `payoutRecipient` — a payments field
 *                    that left with the rest.
 *   getEvent       — 4 fields, was 8.
 *   getEventStatus — (eventEndTs, cancelled), was 6 fields.
 *   getSlotData    — (owner, claimer, orderRef); the escrowed/refunded flags
 *                    were payments state.
 *   registrantNonce — renamed from `organiserNonce`; it counts registrations by
 *                    msg.sender and became a misnomer once organiser stopped
 *                    being msg.sender.
 *
 * UNCHANGED, deliberately: `claimFor`, `batchClaimFor` and the `SlotClaimed`
 * event are byte-identical to V2, so the claim ABI and receipt parsing are the
 * same shape. Keep them that way — the fulfilment path is the hottest code here.
 */
const LEDGER_READ_ABI = [
  "function registrantNonce(address) view returns (uint256)",
  "function getEvent(bytes32) view returns (uint64 totalSupply, uint64 nextSlot, address organiser, bytes32 manifestRef)",
  "function getEventStatus(bytes32) view returns (uint64 eventEndTs, bool cancelled)",
  "function getSlotData(bytes32 eventId, uint256 slot) view returns (address holder, address claimer, bytes32 orderRef)",
  "function authorisedSponsors(address) view returns (bool)",
  "function remaining(bytes32) view returns (uint256)",
  // The per-sponsor hourly cap (WoCo-Contracts #30, audit 959 M-1).
  "function sponsorMintAllowance(address) view returns (uint32 perHour, uint32 mintable, uint64 windowResetsAt)",
  // Declared so ethers decodes the revert — getOnChainEventLedger keys on its name.
  "error EventNotFound()",
];

/**
 * The claim surface: selectors and SlotClaimed topics identical to V2's.
 *
 * Every error the two mint functions can revert with is declared. Declaring is
 * not decoding: on the SEND path ethers reports a custom-error revert as
 * "unknown custom error" with the raw data attached, whatever the ABI says, so
 * `explainMintFailure` parses that data itself. `MintCapExceeded` is the one
 * the server acts on (`mintCapRefusal`); the rest make a refund's reason
 * readable.
 */
const LEDGER_CLAIM_ABI = [
  "function claimFor(bytes32 eventId, address owner, bytes32 orderRef) returns (uint256 slot)",
  "function batchClaimFor(bytes32 eventId, address[] owners, bytes32 orderRef) returns (uint256 firstSlot)",
  "event SlotClaimed(bytes32 indexed eventId, uint256 indexed slot, address indexed owner, address claimer, bytes32 orderRef)",
  "error NotAuthorised()",
  "error EventNotFound()",
  "error AlreadyCancelled()",
  "error SalesClosed()",
  "error InsufficientSupply()",
  "error BatchEmpty()",
  "error BatchTooLarge()",
  "error ZeroAddress()",
  "error TransferToLedger()",
  "error MintCapExceeded(address sponsor, uint64 windowResetsAt)",
];

/**
 * Not read by the server, declared so that whichever consumer reads them first
 * decodes the CURRENT layouts. `SlotTransferred` in particular kept its topic0
 * when `slot` moved from an indexed topic to data (audit 959 I-4), so a decoder
 * built against the old layout would read `from` as a slot number, silently.
 */
const LEDGER_LIFECYCLE_ABI = [
  "event SlotTransferred(bytes32 indexed eventId, uint256 slot, address indexed from, address indexed to)",
  "event EventCancelled(bytes32 indexed eventId, address indexed by, bool forced)",
];

const LEDGER_REGISTER_ABI = [
  "function registerEvent(address organiser, uint64 supply, bytes32 manifestRef, uint64 eventEndTs) returns (bytes32 eventId)",
  "event Registered(bytes32 indexed eventId, address indexed organiser, address indexed registrant, uint64 supply, bytes32 manifestRef, uint64 eventEndTs)",
];

export const LEDGER_ABI = [
  ...LEDGER_READ_ABI,
  ...LEDGER_CLAIM_ABI,
  ...LEDGER_REGISTER_ABI,
  ...LEDGER_LIFECYCLE_ABI,
] as const;

/**
 * What WoCoTicketLedger version 2 (`"ledger2"`) adds. Everything above is
 * unchanged in it — same selectors, same `getEvent`/`getSlotData` meaning — so
 * the version-1 functions here read and register on both.
 *
 * Card sales mint through `batchClaimBearer`: their burner keys are discarded,
 * and only a bearer slot can later be pointed at a fresh key by `reissue`.
 * Minting them through `batchClaimFor` would make every ticket unreplaceable
 * from birth.
 */
const LEDGER2_READ_ABI = [
  "function getOrganiserKey(bytes32) view returns (address)",
  "function isSeated(bytes32) view returns (bool)",
  "function getSlotFlags(bytes32 eventId, uint256 slot) view returns (bool bearer, bool held)",
  "function bearerMintsDisabled() view returns (bool)",
];

const LEDGER2_CLAIM_ABI = [
  ...LEDGER_CLAIM_ABI,
  "function batchClaimBearer(bytes32 eventId, address[] owners, bytes32 orderRef) returns (uint256 firstSlot)",
  "function reissue(bytes32 eventId, uint256[] slots, address[] newOwners)",
  "event SlotReissued(bytes32 indexed eventId, uint256 indexed slot, address indexed from, address to)",
  // Allocated seating (docs/SEATING.md): a card sale of seats, bearer like batchClaimBearer.
  "function batchClaimSeatsBearer(bytes32 eventId, address[] owners, uint256[] seats, bytes32 orderRef) returns (uint256 firstSlot)",
  "event SeatAssigned(bytes32 indexed eventId, uint256 indexed slot, uint256 seat)",
  "error SeatTaken()",
  "error InvalidSeat()",
  "error NotSeated()",
  "error SeatedEvent()",
  "error BearerMintsOff()",
  "error LengthMismatch()",
  "error SlotsNotAscending()",
  "error SlotUnclaimed()",
  "error NotBearer()",
  "error NotSlotClaimer()",
  "error SlotHeld()",
  "error TransferToSelf()",
];

/**
 * Version 3's mints: version 2's names with one argument more, the order's receipt fingerprint
 * (`holdingRoot`), so other selectors. Same `SlotClaimed`, same refusals and one new.
 */
const LEDGER3_CLAIM_ABI = [
  ...LEDGER2_CLAIM_ABI.filter((f) => f.startsWith("event ") || f.startsWith("error ")),
  "function claimFor(bytes32 eventId, address to, bytes32 orderRef, bytes32 holdingRoot) returns (uint256 slot)",
  "function batchClaimBearer(bytes32 eventId, address[] owners, bytes32 orderRef, bytes32 holdingRoot) returns (uint256 firstSlot)",
  "function batchClaimSeatsBearer(bytes32 eventId, address[] owners, uint256[] seats, bytes32 orderRef, bytes32 holdingRoot) returns (uint256 firstSlot)",
  "error ZeroHoldingRoot()",
];

const LEDGER2_ADMIN_ABI = [
  "function setSupply(bytes32 eventId, uint64 supply)",
  "function extendSalesEnd(bytes32 eventId, uint64 eventEndTs)",
  "event SupplySet(bytes32 indexed eventId, uint64 previous, uint64 supply)",
  "event SalesEndExtended(bytes32 indexed eventId, uint64 previous, uint64 eventEndTs)",
  "event BearerMintsDisabled(address indexed by)",
  "error NotOrganiser()",
  "error NotOrganiserKey()",
  "error SupplyUnchanged()",
  "error InvalidEventEnd()",
];

/**
 * Version 2 registers with the ORGANISER KEY beside the organiser: the key that signs the
 * event's terms (supply, cutoff, cancel, seat moves) for the organiser from then on, so no
 * sponsor ever holds them. `Registered` is unchanged, so the registration walk reads both
 * versions alike; `OrganiserKeySet` follows it in the same receipt.
 */
const LEDGER2_REGISTER_ABI = [
  "function registerEvent(address organiser, address organiserKey, uint64 supply, bytes32 manifestRef, uint64 eventEndTs) returns (bytes32 eventId)",
  // Same arguments and the same `Registered` log, plus `Seated(eventId)`: `supply` seats.
  "function registerSeatedEvent(address organiser, address organiserKey, uint64 supply, bytes32 manifestRef, uint64 eventEndTs) returns (bytes32 eventId)",
  "event Seated(bytes32 indexed eventId)",
  "event Registered(bytes32 indexed eventId, address indexed organiser, address indexed registrant, uint64 supply, bytes32 manifestRef, uint64 eventEndTs)",
  "event OrganiserKeySet(bytes32 indexed eventId, address indexed previous, address indexed key)",
];

export const LEDGER2_ABI = [
  ...LEDGER_READ_ABI,
  ...LEDGER2_READ_ABI,
  ...LEDGER2_CLAIM_ABI,
  ...LEDGER2_REGISTER_ABI,
  ...LEDGER_LIFECYCLE_ABI,
  ...LEDGER2_ADMIN_ABI,
] as const;

/** Computed, never hardcoded — same error name as V2, so the same selector. */
const EVENT_NOT_FOUND_SELECTOR = id("EventNotFound()").slice(0, 10);

/** `WoCoTicketLedger.UNLIMITED_MINTS` (type(uint32).max): `perHour` meaning "no cap". */
export const LEDGER_UNLIMITED_MINTS = 0xffff_ffff;

const _providers = new Map<number, JsonRpcProvider>();

function getProvider(chainId: number): JsonRpcProvider {
  let p = _providers.get(chainId);
  if (!p) {
    // ethers waits 5 minutes for an answer: longer than an order has left to send in.
    const req = new FetchRequest(getChainRpcUrl(chainId));
    req.timeout = 30_000;
    p = new JsonRpcProvider(req);
    _providers.set(chainId, p);
  }
  return p;
}

function readContract(address: string, chainId: number): Contract {
  return new Contract(address, LEDGER_READ_ABI, getProvider(chainId));
}

/** ledger2 `isSeated(eventId)`. Throws on any read failure. */
export async function isSeatedLedger2(contractAddress: string, chainId: number, eventId: string): Promise<boolean> {
  return new Contract(contractAddress, LEDGER2_READ_ABI, getProvider(chainId)).isSeated(eventId) as Promise<boolean>;
}

export async function getRegistrantNonceLedger(
  address: string,
  contractAddress: string,
  chainId: number,
): Promise<bigint> {
  return readContract(contractAddress, chainId).registrantNonce(address) as Promise<bigint>;
}

export async function isSponsorAuthorisedLedger(
  sponsorAddress: string,
  contractAddress: string,
  chainId: number,
): Promise<boolean> {
  return readContract(contractAddress, chainId).authorisedSponsors(sponsorAddress) as Promise<boolean>;
}

/**
 * A sponsor's hourly mint cap as the ledger answers `sponsorMintAllowance`.
 * Says nothing about authorisation: that is `authorisedSponsors`.
 */
export interface SponsorMintAllowance {
  /** `LEDGER_UNLIMITED_MINTS` = no cap; 0 = the owner has stopped this sponsor. */
  perHour: number;
  /** What it may still mint in the current window. `LEDGER_UNLIMITED_MINTS` when uncapped. */
  mintable: number;
  /** Epoch seconds the window ends; 0 when uncapped. */
  windowResetsAt: number;
}

/**
 * Throws on transport failure, and on an answer that proves the address does
 * not speak this ABI (see `isNotThisAbi`) — the caller tells the two apart.
 */
export async function readSponsorMintAllowanceLedger(
  sponsorAddress: string,
  contractAddress: string,
  chainId: number,
): Promise<SponsorMintAllowance> {
  const r = await readContract(contractAddress, chainId).sponsorMintAllowance(sponsorAddress);
  return {
    perHour: Number(r.perHour),
    mintable: Number(r.mintable),
    windowResetsAt: Number(r.windowResetsAt),
  };
}

/**
 * The call reached a contract that does not implement the function, or an
 * address with no code: the node's own "execution reverted" with no data, or an
 * empty return ethers cannot decode. Neither heals on retry, so for the
 * configured ledger it is a misconfiguration (wrong address, or a ledger from
 * before the cap), never a blip.
 *
 * A data-less CALL_EXCEPTION is NOT enough on its own: ethers turns every
 * JSON-RPC error on `eth_call` into one — a rate limit or an internal error
 * included — so without the node's message a flaky RPC would read as a
 * misconfiguration and fail every checkout closed.
 */
export function isNotThisAbi(err: unknown): boolean {
  if (isError(err, "BAD_DATA")) return true;
  if (!isError(err, "CALL_EXCEPTION")) return false;
  // "0x" is what the node sent as revert data: an answer, and an empty one.
  if (err.data === "0x") return true;
  if (err.data !== null && err.data !== undefined) return false;
  const rpcMessage = (err.info as { error?: { message?: unknown } } | undefined)?.error?.message;
  return typeof rpcMessage === "string" && /revert/i.test(rpcMessage);
}

// Each version's claim errors are a superset of the one before, so one decoder reads them all.
const CLAIM_IFACE = new Interface(LEDGER3_CLAIM_ABI);

/**
 * `MintCapExceeded(sponsor, windowResetsAt)` from a failed mint, or null.
 *
 * Read from `revert` when ethers decoded it (a contract-level estimateGas or
 * staticCall), else from the raw `data` — which is the ONLY form a sponsor
 * send's revert takes (see LEDGER_CLAIM_ABI).
 */
export function decodeMintCapExceeded(err: unknown): { sponsor: string; windowResetsAt: number } | null {
  const e = err as { revert?: { name?: string; args?: ArrayLike<unknown> } | null; data?: unknown } | null;
  if (e?.revert?.name === "MintCapExceeded" && e.revert.args) {
    return {
      sponsor: String(e.revert.args[0]).toLowerCase(),
      windowResetsAt: Number(e.revert.args[1] as bigint),
    };
  }
  if (typeof e?.data === "string" && e.data.length >= 10) {
    try {
      const parsed = CLAIM_IFACE.parseError(e.data);
      if (parsed?.name === "MintCapExceeded") {
        return {
          sponsor: String(parsed.args[0]).toLowerCase(),
          windowResetsAt: Number(parsed.args[1] as bigint),
        };
      }
    } catch {
      // not one of ours
    }
  }
  return null;
}

/**
 * Why the cap refused, in words an operator and a refund reason can carry.
 *
 * `perHour` is read AFTER the revert and is the whole point of this function:
 * when it is 0 the owner has stopped the sponsor and the window reset lifts
 * nothing, so naming a retry time would be a false promise. When it could not
 * be read (`null`) the time is withheld for the same reason, and so it is for a
 * mint of more slots than a whole window allows — `quantity` never fits, and
 * the contract's `windowResetsAt` may even name a window its own call opened.
 * The same three cases the pre-charge gate withholds (`evaluateSponsorMint`).
 */
export function mintCapRefusal(r: { perHour: number | null; windowResetsAt: number; quantity: number }): {
  stopped: boolean | null;
  retryAt: number | null;
  message: string;
} {
  if (r.perHour === 0) {
    return {
      stopped: true,
      retryAt: null,
      message:
        "sponsor mint cap is 0 on the events contract — the owner has stopped this sponsor, " +
        "and no mint succeeds until the cap is raised (setSponsorMintCap)",
    };
  }
  if (r.perHour === null) {
    return {
      stopped: null,
      retryAt: null,
      message:
        "sponsor hourly mint cap reached on the events contract — its cap could not be read, " +
        "so whether it has been stopped is unknown",
    };
  }
  if (r.quantity > r.perHour) {
    return {
      stopped: false,
      retryAt: null,
      message:
        `a mint of ${r.quantity} is larger than the sponsor's whole hourly cap (${r.perHour}/h) on the ` +
        `events contract — it cannot fit any window`,
    };
  }
  return {
    stopped: false,
    retryAt: r.windowResetsAt,
    message:
      `sponsor hourly mint cap (${r.perHour}/h) reached on the events contract — ` +
      `the window resets at ${new Date(r.windowResetsAt * 1000).toISOString()}`,
  };
}

/** The name of a claim-path custom error in `err`'s revert data, or null. */
export function decodeClaimRevert(err: unknown): string | null {
  const data = (err as { data?: unknown } | null)?.data;
  if (typeof data !== "string" || data.length < 10) return null;
  try {
    return CLAIM_IFACE.parseError(data)?.name ?? null;
  } catch {
    return null;
  }
}

/** A mint the ledger refused on the sponsor's hourly cap, already explained. */
export class MintCapExceededError extends Error {
  readonly stopped: boolean | null;
  readonly retryAt: number | null;
  constructor(refusal: ReturnType<typeof mintCapRefusal>) {
    super(refusal.message);
    this.name = "MintCapExceededError";
    this.stopped = refusal.stopped;
    this.retryAt = refusal.retryAt;
  }
}

/**
 * Re-throw a mint failure, explained when it is the cap. The cap read is
 * best-effort: a failure there must not replace the mint's own error.
 */
async function explainMintFailure(
  err: unknown,
  sponsor: string,
  contractAddress: string,
  chainId: number,
  quantity: number,
  neverSent = false,
  /** Epoch ms: how long this mint may still be sent. */
  sendBy = 0,
): Promise<never> {
  const cap = decodeMintCapExceeded(err);
  if (!cap) {
    const refused = decodeClaimRevert(err);
    if (refused) throw new Error(`events contract refused the mint: ${refused}`, { cause: err });
    if (neverSent) throw new MintNotSentError(err);
    throw err;
  }
  let perHour: number | null = null;
  try {
    perHour = (await readSponsorMintAllowanceLedger(sponsor, contractAddress, chainId)).perHour;
  } catch (readErr) {
    console.warn("[sponsor ledger] mint cap hit; allowance read failed:", readErr);
  }
  const refusal = mintCapRefusal({ perHour, windowResetsAt: cap.windowResetsAt, quantity });
  console.error(`[sponsor ledger] mint REFUSED — ${refusal.message}`);
  const capped = new MintCapExceededError(refusal);
  // It lifts while the order may still be sent: wait for that rather than refund. Whether the cap was
  // stopped for good could not be read (`stopped` null)? Then the contract's own time is the best there is.
  const lifts = refusal.stopped === null ? cap.windowResetsAt : refusal.retryAt;
  if (neverSent && lifts !== null && lifts * 1000 < sendBy) throw new MintNotSentError(capped);
  throw capped;
}

/**
 * Core event params. `null` means EXACTLY `EventNotFound()`; every other
 * failure throws — callers (delete-safety in event/service.ts, availability,
 * gate tiers) rely on that, because a transport failure read as "0 claimed"
 * would let a sold-out event be deleted or a closed gate open.
 *
 * Fields are read BY NAME, not by index. The V2 reader destructured
 * positionally (r[3] → organiser, r[7] → manifestRef); when the view shrank
 * from 8 fields to 4 those indices silently pointed at different data with no
 * type error. Do not reintroduce positional reads here.
 */
export async function getOnChainEventLedger(
  onChainEventId: string,
  contractAddress: string,
  chainId: number,
): Promise<OnChainEvent | null> {
  try {
    // ethers v6 reserves `Contract.getEvent` for event-fragment lookup, so go
    // through `getFunction` to reach the view of the same name.
    const fn = readContract(contractAddress, chainId).getFunction("getEvent");
    const r = await fn.staticCall(onChainEventId);
    return {
      totalSupply: BigInt(r.totalSupply),
      nextSlot:    BigInt(r.nextSlot),
      organiser:   (r.organiser as string).toLowerCase(),
      manifestRef: r.manifestRef as string,
    };
  } catch (err) {
    const e = err as { revert?: { name?: string } | null; data?: unknown };
    if (e?.revert?.name === "EventNotFound") return null;
    if (typeof e?.data === "string" && e.data.toLowerCase() === EVENT_NOT_FOUND_SELECTOR) {
      return null;
    }
    throw err;
  }
}

/**
 * Version 2's one-way off switch for bearer mints and reissue. Once it is on,
 * every card sale's `batchClaimBearer` reverts, so the checkout must read it
 * before charging. Throws as the other reads do; the caller classifies an empty
 * answer (`isNotThisAbi`), which is what a version-1 ledger gives.
 */
export async function readBearerMintsDisabledLedger2(contractAddress: string, chainId: number): Promise<boolean> {
  const c = new Contract(contractAddress, LEDGER2_READ_ABI, getProvider(chainId));
  return Boolean(await c.bearerMintsDisabled());
}

/**
 * The contract's registered sales end (`eventEndTs`, epoch seconds) — set at
 * `registerEvent`, and on version 1 IMMUTABLE (no setter), which is why #294
 * exists: the feed's `endDate` can be edited, this cannot. Version 2 lets the
 * registrant move it later (`extendSalesEnd`). `null` means exactly
 * `EventNotFound()`; every other failure throws.
 */
export async function getOnChainEventEndLedger(
  onChainEventId: string,
  contractAddress: string,
  chainId: number,
): Promise<number | null> {
  try {
    const fn = readContract(contractAddress, chainId).getFunction("getEventStatus");
    const r = await fn.staticCall(onChainEventId);
    return Number(r.eventEndTs);
  } catch (err) {
    const e = err as { revert?: { name?: string } | null; data?: unknown };
    if (e?.revert?.name === "EventNotFound") return null;
    if (typeof e?.data === "string" && e.data.toLowerCase() === EVENT_NOT_FOUND_SELECTOR) {
      return null;
    }
    throw err;
  }
}

/**
 * Whether the event has been cancelled on chain. The ledger's `cancelled` flag
 * is one-way and stops all further minting; a future payments contract reads it
 * to open refunds. No V2 equivalent is exposed here because nothing consumed it.
 */
export async function isEventCancelledLedger(
  onChainEventId: string,
  contractAddress: string,
  chainId: number,
): Promise<boolean | null> {
  return (await getEventStatusLedger(onChainEventId, contractAddress, chainId))?.cancelled ?? null;
}

/**
 * `getEventStatus` as read now: the cutoff (epoch seconds) and whether the event is
 * cancelled. On ledger2 both move after registration - the organiser extends the
 * cutoff and cancels by signature, through any relay - so the sale path reads this
 * fresh. `null` means exactly `EventNotFound()`; every other failure throws.
 */
export async function getEventStatusLedger(
  onChainEventId: string,
  contractAddress: string,
  chainId: number,
): Promise<{ eventEndTs: number; cancelled: boolean } | null> {
  try {
    const fn = readContract(contractAddress, chainId).getFunction("getEventStatus");
    const r = await fn.staticCall(onChainEventId);
    return { eventEndTs: Number(r.eventEndTs), cancelled: Boolean(r.cancelled) };
  } catch (err) {
    const e = err as { revert?: { name?: string } | null; data?: unknown };
    if (e?.revert?.name === "EventNotFound") return null;
    if (typeof e?.data === "string" && e.data.toLowerCase() === EVENT_NOT_FOUND_SELECTOR) {
      return null;
    }
    throw err;
  }
}

export async function getSlotDataLedger(
  onChainEventId: string,
  slot: number,
  contractAddress: string,
  chainId: number,
): Promise<SlotData> {
  const r = await readContract(contractAddress, chainId).getSlotData(onChainEventId, slot);
  // `holder == 0` means the slot is unclaimed, and the contract then returns
  // zeroes for all three fields (WoCo-Contracts #25). `holder` stays the test:
  // a claimed slot's orderRef may itself be zero.
  return {
    owner:    (r.holder as string).toLowerCase(),
    orderRef: r.orderRef as string,
  };
}

/**
 * All on-chain slot indices currently owned by `owner` — the TRUSTLESS holdings
 * source for object gating. Reads `SlotClaimed` logs filtered by the indexed
 * `(eventId, owner)` topics. Same event topology as V2.
 */
export async function querySlotsOwnedLedger(
  onChainEventId: string,
  owner: string,
  contractAddress: string,
  chainId: number,
): Promise<number[]> {
  const contract = new Contract(contractAddress, LEDGER_CLAIM_ABI, getProvider(chainId));
  const filter = contract.filters.SlotClaimed(onChainEventId, null, owner);
  const logs = await contract.queryFilter(filter);
  const slots = new Set<number>();
  for (const log of logs) {
    const args = (log as unknown as { args?: { slot?: bigint } }).args;
    if (args?.slot != null) slots.add(Number(args.slot));
  }
  return [...slots].sort((a, b) => a - b);
}

/**
 * The slots `owner` holds now, read from every slot of the event at ONE block, so a ticket moving
 * meanwhile is never counted twice or missed. Empty for an event the ledger does not know.
 */
export async function slotsHeldNowLedger(onChainEventId: string, owner: string, contractAddress: string, chainId: number): Promise<number[]> {
  if (!(await getOnChainEventLedger(onChainEventId, contractAddress, chainId))) return [];
  const rpc = rpcOf(getProvider(chainId));
  const held = await slotsHeldAt(rpc, { chainId, contract: contractAddress, eventId: onChainEventId, owners: [owner] }, await newestBlock(rpc, "latest"));
  return held.get(owner.toLowerCase())!;
}

/**
 * Sponsor-path claim. The ledger reverts `SalesClosed` at or after
 * `eventEndTs`, so a sponsor mint made past the deadline fails on chain and the
 * webhook surfaces the error.
 */
export async function claimForLedger(
  onChainEventId: string,
  burnerAddress: string,
  orderRefBytes32: string,
  contractAddress: string,
  sponsorPk: string,
  chainId: number,
  /** Version 3 only, and required there: the receipt fingerprint. */
  holdingRoot?: string,
): Promise<number> {
  const wallet   = new Wallet(sponsorPk, getProvider(chainId));
  const contract = new Contract(contractAddress, holdingRoot ? LEDGER3_CLAIM_ABI : LEDGER_CLAIM_ABI, wallet);

  console.log(
    `[sponsor ledger] claimFor eventId=${onChainEventId.slice(0, 10)}… ` +
    `burner=${burnerAddress} orderRef=${orderRefBytes32.slice(0, 10)}… chain=${chainId}`,
  );

  let tx;
  try {
    tx = await sendSponsorTx(
      { chainId, address: wallet.address, provider: wallet.provider!, label: "claimFor" },
      (o) => contract.claimFor(onChainEventId, burnerAddress, orderRefBytes32, ...(holdingRoot ? [holdingRoot] : []), o),
    );
  } catch (err) {
    return explainMintFailure(err, wallet.address, contractAddress, chainId, 1);
  }
  const receipt = await tx.wait(1);
  if (!receipt) throw new Error("No receipt from ledger claimFor tx");

  console.log(`[sponsor ledger] claimFor confirmed txHash=${receipt.hash} gasUsed=${receipt.gasUsed}`);

  return parseSlotClaimedSlots(receipt.logs, 1)[0];
}

/** Where an order's mint is written down (stripe/paid-orders.ts). None of it may throw. */
export interface MintJournal {
  /** Signed, and about to be sent. False = not on disk: it is not sent. Again only once every earlier one is proved dead. */
  signed(tx: { hash: string; nonce: number; from: string; fromBlock: number; raw: string }): boolean;
  dead(hash: string, count: number, at: SeenAt): void;
  landed(slots: number[], at?: SeenAt): void;
}

/** Notes only: a fault in one must never turn a mint that landed into a failure, which is refunded. */
function tell(note: () => void): void {
  try {
    note();
  } catch (err) {
    console.error("[sponsor ledger] the order's record could not take a note:", err);
  }
}

export async function batchClaimForLedger(
  onChainEventId: string,
  burners: string[],
  orderRefBytes32: string,
  contractAddress: string,
  sponsorPk: string,
  chainId: number,
  journal?: MintJournal,
  sendBy?: number,
): Promise<number[]> {
  return (await mintBatchLedger("batchClaimFor", onChainEventId, burners, orderRefBytes32, contractAddress, sponsorPk, chainId, undefined, journal, sendBy)).slots;
}

/**
 * The card-sale mint from version 2 on: the same batch, marked bearer, so it can be
 * replaced if its email reached a stranger. Version 1 has no such function.
 */
export async function batchClaimBearerLedger2(
  onChainEventId: string,
  burners: string[],
  orderRefBytes32: string,
  contractAddress: string,
  sponsorPk: string,
  chainId: number,
  journal?: MintJournal,
  sendBy?: number,
  /** Version 3 only, and required there: the receipt fingerprint. */
  holdingRoot?: string,
): Promise<number[]> {
  return (await mintBatchLedger("batchClaimBearer", onChainEventId, burners, orderRefBytes32, contractAddress, sponsorPk, chainId, undefined, journal, sendBy, holdingRoot)).slots;
}

/**
 * The card sale of SEATS from version 2 on (docs/SEATING.md): owner i gets seat `seats[i]`, bearer.
 * Same sign-broadcast-resolve path as every mint. Each slot's seat is the one asked for
 * beside its owner (`seatsBySlot`); the receipt's `SeatAssigned` checks it when in hand.
 */
export async function batchClaimSeatsBearerLedger2(
  onChainEventId: string,
  burners: string[],
  seats: number[],
  orderRefBytes32: string,
  contractAddress: string,
  sponsorPk: string,
  chainId: number,
  journal?: MintJournal,
  sendBy?: number,
  /** Version 3 only, and required there: the receipt fingerprint. */
  holdingRoot?: string,
): Promise<SeatSlot[]> {
  if (seats.length !== burners.length) throw new Error("batchClaimSeatsBearer: seats and owners differ in length");
  const r = await mintBatchLedger("batchClaimSeatsBearer", onChainEventId, burners, orderRefBytes32, contractAddress, sponsorPk, chainId, seats, journal, sendBy, holdingRoot);
  return seatsBySlot(r.slots, seats, r.receiptLogs, contractAddress, onChainEventId);
}

/** Null when nothing was settled by `until` (epoch ms). */
async function proveUntil(prove: () => Promise<MintProof>, until: number): Promise<Exclude<MintProof, { kind: "unknown" }> | null> {
  for (;;) {
    const p = await prove().catch(() => null);
    if (p && p.kind !== "unknown") return p;
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, MINT_RESOLVE_POLL_MS));
  }
}

/** For a caller that names no deadline. */
const SEND_WITHIN_MS = 5 * 60_000;

/**
 * One order, one live transaction: a second is signed only when every earlier one is proved
 * unable to land (`proveMint`), with the same keys. `sendBy` (epoch ms): nothing is sent after it.
 */
async function mintBatchLedger(
  method: "batchClaimFor" | "batchClaimBearer" | "batchClaimSeatsBearer",
  onChainEventId: string,
  burners: string[],
  orderRefBytes32: string,
  contractAddress: string,
  sponsorPk: string,
  chainId: number,
  seats?: number[],
  journal?: MintJournal,
  sendBy: number = Date.now() + SEND_WITHIN_MS,
  holdingRoot?: string,
): Promise<{ slots: number[]; receiptLogs?: readonly MintLog[] }> {
  if (burners.length === 0) throw new Error(`${method}: empty burners`);
  if ((method === "batchClaimSeatsBearer") !== (seats !== undefined)) throw new Error(`${method}: seats only with the seat mint`);

  const provider = getProvider(chainId);
  const wallet   = new Wallet(sponsorPk, provider);
  const abi      = holdingRoot ? LEDGER3_CLAIM_ABI : method === "batchClaimFor" ? LEDGER_CLAIM_ABI : LEDGER2_CLAIM_ABI;
  const contract = new Contract(contractAddress, abi, wallet);

  console.log(
    `[sponsor ledger] ${method} eventId=${onChainEventId.slice(0, 10)}… ` +
    `n=${burners.length} orderRef=${orderRefBytes32.slice(0, 10)}… chain=${chainId}`,
  );

  const rpc = rpcOf(provider);
  const io = liveMintIo(provider);
  const from = wallet.address.toLowerCase();
  const txs: Array<{ hash: string; nonce: number; from: string; fromBlock: number }> = [];
  const isRefusal = (err: unknown) => isNonceError(err) || isError(err, "INSUFFICIENT_FUNDS");
  let minNonce = 0;
  for (;;) {
    // #994: signed here and sent raw, so the hash is known before broadcast and a
    // failure is placed by phase (see lib/chain/mint-resolve.ts).
    let signedTx: (typeof txs)[number] | null = null;
    let raw = "";
    const sent = await broadcastMint({
      queue: (send) => sendSponsorTx({ chainId, address: wallet.address, provider, label: method, minNonce }, send),
      prepare: async (o) => {
        // Estimate first, so a contract refusal is what a failure reports (explainMintFailure).
        const req = await contract.getFunction(method).populateTransaction(
          onChainEventId, burners, ...(seats ? [seats] : []), orderRefBytes32, ...(holdingRoot ? [holdingRoot] : []), o,
        );
        const populated = await wallet.populateTransaction(req);
        const fromBlock = await provider.getBlockNumber();
        const signed = await wallet.signTransaction(populated);
        // The reads above can hang for minutes; the hold these tickets come from ends.
        if (Date.now() >= sendBy) throw new Error("too late to send this mint");
        const hash = Transaction.from(signed).hash!;
        if (journal && !journal.signed({ hash, nonce: o.nonce, from, fromBlock, raw: signed })) throw new Error("this mint could not be written down");
        signedTx = { hash, nonce: o.nonce, from, fromBlock };
        raw = signed;
        return { signed, hash, fromBlock };
      },
      sendRaw: (signed) => provider.send("eth_sendRawTransaction", [signed]),
      isRefusal,
    });
    // Nothing of this try went out, and every earlier one is proved dead.
    if (sent.kind === "not-sent") {
      return explainMintFailure(sent.err, wallet.address, contractAddress, chainId, burners.length, true, sendBy);
    }
    const tx = signedTx as (typeof txs)[number] | null;
    if (!tx) throw new Error(`${method}: sent without a signed transaction`);
    txs.push(tx);
    // Refused too: a later copy of it may be taken, and the restart counts it the same way.
    noteSponsorSent(chainId, from, tx.nonce);
    // Whatever the node said, it was handed one: from here only the chain answers.
    if (sent.kind !== "sent") {
      console.warn(`[sponsor ledger] ${method} send of ${tx.hash} failed after broadcast began - reading the chain: ${chainFault(sent.err)}`);
    }

    const prove = () => proveMint({ chainId, contract: contractAddress, eventId: onChainEventId, owners: burners, txs }, rpc);
    const began = Date.now();
    const said = new Set<string>();
    const again = sendAgain({
      now: io.now,
      send: () => provider.send("eth_sendRawTransaction", [raw]).catch((err: unknown) => {
        const why = chainFault(err);
        if (!said.has(why)) console.warn(`[sponsor ledger] ${method} ${tx.hash} sent again: ${why}`);
        said.add(why);
        throw err;
      }),
      isUsed: isNonceError,
      isRefusal,
    }, { sendBy });
    let outcome;
    try {
      outcome = await settleMint(
        { hash: tx.hash, contract: contractAddress, eventId: onChainEventId, owners: burners, fromBlock: Math.min(...txs.map((x) => x.fromBlock)) },
        io,
        prove,
        { eager: sent.kind === "refused", again },
      );
    } catch (err) {
      if (err instanceof MintUnresolvedError) {
        // Refunded by the caller. If this transaction lands later its slots are
        // burned: the hash and owners here are how to find them.
        console.error(
          `[mint-unresolved] ${method} event=${onChainEventId} contract=${contractAddress} chain=${chainId} ` +
          `hash=${tx.hash} fromBlock=${tx.fromBlock} owners=${burners.join(",")}`,
        );
      }
      throw err;
    }
    if (outcome.kind === "dead") {
      const { next, at } = outcome;
      console.warn(`[sponsor ledger] ${method} ${tx.hash}: nonce ${tx.nonce} is used and none of its keys owns a slot, so it can never mint`);
      for (const x of txs) tell(() => journal?.dead(x.hash, next, at));
      if (Date.now() >= sendBy) throw new Error(`ledger ${method} did not mint: its transaction was displaced, and it is too late for another`);
      minNonce = outcome.next;
      continue;
    }
    if (outcome.kind === "not-minted") {
      // It may have reverted BECAUSE an earlier one landed after all (a reorg after its proof).
      const earlier = txs.length > 1 ? await proveUntil(prove, again.readUntil()) : null;
      if (txs.length > 1 && !earlier) throw new MintUnresolvedError(tx.hash, burners, Date.now() - began);
      if (earlier?.kind !== "minted") throw new Error(`ledger ${method} did not mint: ${outcome.why}`);
      outcome = earlier;
    }

    console.log(`[sponsor ledger] ${method} confirmed txHash=${tx.hash} slots=${outcome.slots[0]}..${outcome.slots[outcome.slots.length - 1]}`);
    const { slots, at } = outcome;
    tell(() => journal?.landed(slots, at));
    if (txs.length > 1) watchForTwice({ chainId, contract: contractAddress, eventId: onChainEventId, owners: burners }, rpc);
    const receiptLogs = (outcome as { receiptLogs?: readonly MintLog[] }).receiptLogs;
    return { slots: outcome.slots, ...(receiptLogs ? { receiptLogs } : {}) };
  }
}

/** What the node did with one `reissue`. None of these says it executed: read the slot's owner. */
export type ReissueSend =
  | { kind: "sent"; hash: string }
  /** Nothing was broadcast. `reason`: the contract's own error name, null for anything else. */
  | { kind: "refused"; reason: string | null; message: string };

/**
 * Point one bearer slot at a fresh key (ledger2 `reissue`), sponsor-signed. Same
 * sign-then-broadcast path as a mint (#994), but the outcome is NOT awaited here: the
 * caller keeps a durable row and reads the owner (`lib/ticket-move`).
 *
 * `onSigned` runs before the broadcast with the hash the transaction will have; a throw
 * there aborts the send, so no transaction exists that the row does not name.
 */
export async function reissueSlotLedger2(
  onChainEventId: string,
  slot: number,
  newOwner: string,
  contractAddress: string,
  sponsorPk: string,
  chainId: number,
  onSigned: (tx: { hash: string; nonce: number; from: string }) => void,
): Promise<ReissueSend> {
  const provider = getProvider(chainId);
  const wallet = new Wallet(sponsorPk, provider);
  const contract = new Contract(contractAddress, LEDGER2_CLAIM_ABI, wallet);
  const sent = await broadcastMint({
    queue: (send) => sendSponsorTx({ chainId, address: wallet.address, provider, label: "reissue", secondGo: true }, send),
    prepare: async (o) => {
      // Estimates gas, so a contract refusal surfaces here with nothing broadcast.
      const req = await contract.getFunction("reissue").populateTransaction(onChainEventId, [slot], [newOwner], o);
      const populated = await wallet.populateTransaction(req);
      const signed = await wallet.signTransaction(populated);
      const hash = Transaction.from(signed).hash!;
      onSigned({ hash, nonce: o.nonce, from: wallet.address.toLowerCase() });
      return { signed, hash, fromBlock: 0 };
    },
    sendRaw: (signed) => provider.send("eth_sendRawTransaction", [signed]),
    isRefusal: (err) => isNonceError(err) || isError(err, "INSUFFICIENT_FUNDS"),
  });
  if (sent.kind === "refused" || sent.kind === "not-sent") {
    const reason = decodeMintCapExceeded(sent.err) ? "MintCapExceeded" : decodeClaimRevert(sent.err);
    return { kind: "refused", reason, message: sent.err instanceof Error ? sent.err.message.slice(0, 300) : String(sent.err).slice(0, 300) };
  }
  if (sent.kind === "ambiguous") {
    console.warn(`[sponsor ledger] reissue send of ${sent.hash} failed after broadcast began - the slot's owner decides: ${chainFault(sent.err)}`);
  }
  return { kind: "sent", hash: sent.hash };
}

/**
 * What became of a sponsor transaction. `gone`: it reverted, or its nonce was spent by
 * another transaction, so it can never execute. `open`: it may still execute.
 */
export async function sponsorTxFate(
  hash: string,
  nonce: number,
  sponsor: string,
  chainId: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<"landed" | "gone" | "open"> {
  const provider = getProvider(chainId);
  const read = async () => {
    const r = await provider.getTransactionReceipt(hash);
    return r ? (r.status === 0 ? ("gone" as const) : ("landed" as const)) : null;
  };
  const first = await read();
  if (first) return first;
  if ((await provider.getTransactionCount(sponsor, "latest")) <= nonce) return "open";
  // A node whose head is ahead of its receipts looks the same for an instant (#318).
  await sleep(2000);
  return (await read()) ?? "gone";
}

/**
 * What became of a mint this server sent before it stopped: one look, no waiting. Its slots
 * are in `owners` order. `not-minted` only at a FINALISED block: the operator refunds on it.
 */
export async function readSentMint(
  a: { txs: ReadonlyArray<{ hash: string; nonce: number; from: string; fromBlock: number }>; eventId: string; contract: string; owners: readonly string[]; chainId: number },
  io: MintResolveIo = liveMintIo(getProvider(a.chainId)),
  rpc: Rpc = rpcOf(getProvider(a.chainId)),
): Promise<{ kind: "minted"; slots: number[] } | { kind: "not-minted" } | { kind: "unknown"; why: string }> {
  const last = a.txs.at(-1);
  if (!last) throw new Error("no transaction to look for");
  const attempt = { hash: last.hash, contract: a.contract, eventId: a.eventId, owners: a.owners, fromBlock: Math.min(...a.txs.map((t) => t.fromBlock)) };
  const seen = await resolveMint(attempt, io, { boundMs: 0 }).catch((err) => {
    if (err instanceof MintUnresolvedError) return null;
    throw err;
  });
  if (seen?.kind === "minted") return { kind: "minted", slots: seen.slots };
  const ask = (tag: "latest" | "finalized"): Promise<MintProof> =>
    proveMint({ chainId: a.chainId, contract: a.contract, eventId: a.eventId, owners: a.owners, txs: a.txs }, rpc, tag);
  const now = await ask("latest");
  if (now.kind === "minted") return { kind: "minted", slots: now.slots };
  if (now.kind !== "dead") return now;
  let settled: MintProof;
  try {
    settled = await ask("finalized");
  } catch (err) {
    return { kind: "unknown", why: `it cannot mint as the chain stands, but the finalised block could not be read (${chainFault(err)}): check a block explorer before refunding` };
  }
  if (settled.kind === "minted") return { kind: "minted", slots: settled.slots };
  if (settled.kind === "dead") return { kind: "not-minted" };
  return { kind: "unknown", why: "it cannot mint as the chain stands, but that is not final yet: look again in half an hour before refunding" };
}

/** The same at a finalised block alone, for a record about to be deleted: `twice` when one payment got two sets. */
export const finalMint = (a: { txs: ReadonlyArray<{ nonce: number; from: string }>; eventId: string; contract: string; owners: readonly string[]; chainId: number }): Promise<MintProof> =>
  proveMint(a, rpcOf(getProvider(a.chainId)), "finalized");

const SLOT_OWNER_ABI = new Interface(["function slotOwner(bytes32 eventId, uint256 slot) view returns (address)"]);

/**
 * Proof that none of `txs` moved the slot, or ever can: every sender is past its transaction's
 * nonce, and at a block after that was first seen the slot is still `owner`'s (`mint-proof.ts`).
 * False also means "not yet": ask again.
 */
export async function reissueNeverLanded(
  a: { onChainEventId: string; slot: number; owner: string; contract: string; chainId: number; txs: ReadonlyArray<{ nonce: number; from: string }> },
  rpc: Rpc = rpcOf(getProvider(a.chainId)),
): Promise<boolean> {
  const at = await newestBlock(rpc, "latest");
  const passed = await numbersPassed(rpc, a.chainId, a.txs, at);
  if (!passed || !isAfter(at, passed.since)) return false;
  const data = SLOT_OWNER_ABI.encodeFunctionData("slotOwner", [a.onChainEventId, a.slot]);
  const [word] = await readAt(rpc, a.chainId, at, [[{ target: a.contract, data }, 32]]);
  const [owner] = SLOT_OWNER_ABI.decodeFunctionResult("slotOwner", word!);
  return (owner as string).toLowerCase() === a.owner;
}

/** How many transactions of this account have run. */
export const accountCount = (chainId: number, address: string): Promise<number> => getProvider(chainId).getTransactionCount(address, "latest");

/** Whether the node behind `chainId` can support these proofs (`/api/health` `mintProof`). */
/** The node this server reads `chainId` from. */
export const ledgerRpc = (chainId: number): Rpc => rpcOf(getProvider(chainId));

export const checkMintProofNode = (chainId: number): Promise<void> => checkNodeForProofs(rpcOf(getProvider(chainId)), chainId);

function liveMintIo(provider: JsonRpcProvider): MintResolveIo {
  return {
    async getReceipt(hash) {
      const r = await provider.getTransactionReceipt(hash);
      return r ? { status: r.status, logs: r.logs } : null;
    },
    getLogs: (filter) => provider.getLogs(filter),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

/**
 * Register an event via the sponsor wallet.
 *
 * `organiser` is stamped explicitly and is NOT the caller: the caller is this
 * sponsor wallet. Pass the real organiser (the feed's creator address) —
 * passing the sponsor here would recreate exactly the V2 defect this parameter
 * exists to fix, and the field is immutable once stamped.
 *
 * The contract reverts `InvalidEventEnd` unless `eventEndTs > block.timestamp`,
 * so callers must floor it above now.
 *
 * `organiserKey`: null registers on version 1 (`registerEvent(organiser, …)`);
 * an address registers on version 2 with that key beside the organiser. The
 * caller has checked the organiser holds it (`lib/event/organiser-key.ts`).
 */
export async function registerEventLedger(
  organiser: string,
  organiserKey: string | null,
  supply: number,
  manifestRef: string,
  eventEndTs: number,
  contractAddress: string,
  sponsorPk: string,
  chainId: number,
  onTxSent?: (tx: { txHash: string; nonce: number; chainId: number }) => void,
  onTxReserved?: (r: { nonce: number; chainId: number }) => void,
  /** `registerSeatedEvent` (ledger2 only: needs `organiserKey`). */
  seated = false,
): Promise<{ onChainEventId: string; txHash: string }> {
  if (seated && !organiserKey) throw new Error("registerEventLedger: a seated event needs ledger2 and its organiser key");
  const wallet   = new Wallet(sponsorPk, getProvider(chainId));
  const contract = new Contract(contractAddress, organiserKey ? LEDGER2_REGISTER_ABI : LEDGER_REGISTER_ABI, wallet);

  console.log(
    `[sponsor ledger] ${seated ? "registerSeatedEvent" : "registerEvent"} organiser=${organiser}${organiserKey ? ` key=${organiserKey}` : ""} ` +
    `supply=${supply} eventEndTs=${eventEndTs} manifestRef=${manifestRef.slice(0, 10)}… chain=${chainId}`,
  );

  const tx = await sendSponsorTx(
    { chainId, address: wallet.address, provider: wallet.provider!, label: "registerEvent", secondGo: true },
    (o) => {
      // Journal the intent BEFORE the node sees the tx — a throw aborts the
      // send (#318). Inside the closure so a nonce re-sync retry re-journals
      // the corrected nonce.
      onTxReserved?.({ nonce: o.nonce, chainId });
      if (seated) return contract.registerSeatedEvent(organiser, organiserKey, supply, manifestRef, eventEndTs, o);
      return organiserKey
        ? contract.registerEvent(organiser, organiserKey, supply, manifestRef, eventEndTs, o)
        : contract.registerEvent(organiser, supply, manifestRef, eventEndTs, o);
    },
  );
  // Durably mark the tx as broadcast BEFORE awaiting it: everything from here to
  // the caller's confirmation write is a window in which a crash or a client
  // retry could otherwise re-send, and registerEvent is not idempotent.
  onTxSent?.({ txHash: tx.hash, nonce: tx.nonce, chainId });
  const receipt = await tx.wait(1);
  if (!receipt) throw new Error("No receipt from ledger registerEvent tx");

  console.log(`[sponsor ledger] registerEvent confirmed txHash=${receipt.hash} gasUsed=${receipt.gasUsed}`);

  const onChainEventId = registeredIdFromLogs(receipt.logs, contractAddress, seated);
  console.log(`[sponsor ledger] Registered onChainEventId=${onChainEventId}${seated ? " (seated)" : ""}`);
  return { onChainEventId, txHash: receipt.hash };
}

const REGISTER_LOGS = new Interface([...LEDGER_REGISTER_ABI, ...LEDGER2_REGISTER_ABI.filter((x) => x.startsWith("event Seated"))]);

/**
 * The id `Registered` names in a registration receipt, counting only logs emitted BY
 * the ledger it was sent to. A seated registration must also carry `Seated` for that
 * id: without it the event is general admission on chain, and recording it as seated
 * would point every seat mint at an event that refuses them.
 */
export function registeredIdFromLogs(
  logs: ReadonlyArray<{ address: string; topics: readonly string[]; data: string }>,
  contractAddress: string,
  seated: boolean,
): string {
  const ours = logs.filter((l) => l.address.toLowerCase() === contractAddress.toLowerCase());
  let id: string | null = null;
  const seatedIds = new Set<string>();
  for (const log of ours) {
    try {
      const parsed = REGISTER_LOGS.parseLog({ topics: log.topics as string[], data: log.data });
      if (parsed?.name === "Registered" && id === null) id = (parsed.args.eventId as string).toLowerCase();
      if (parsed?.name === "Seated") seatedIds.add((parsed.args.eventId as string).toLowerCase());
    } catch {
      // not one of ours
    }
  }
  if (!id) throw new Error("Registered event not found in ledger registerEvent receipt");
  if (seated && !seatedIds.has(id)) throw new Error("Seated event not found in ledger registerSeatedEvent receipt");
  return id;
}

function parseSlotClaimedSlots(
  logs: ReadonlyArray<{ topics: readonly string[]; data: string }>,
  expectedCount: number,
): number[] {
  const iface = new Interface(LEDGER_CLAIM_ABI);
  const out: number[] = [];
  for (const log of logs) {
    try {
      const parsed = iface.parseLog({ topics: log.topics as string[], data: log.data });
      if (parsed?.name === "SlotClaimed") {
        out.push(Number(parsed.args.slot));
        if (out.length === expectedCount) break;
      }
    } catch {
      // skip logs from other contracts
    }
  }
  return out;
}
