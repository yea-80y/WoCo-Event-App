/**
 * What each version of the events contract does, in ONE table: every question the server or a
 * browser asks about a version is a field here, so a version that has not answered them all does
 * not compile, and none is ever answered by a comparison with a version's name.
 * `packages/shared/test/no-ledger-version-literals.test.ts` refuses such a comparison anywhere
 * in the tree.
 *
 * WHY NOT `=== "ledger2"`. Each such line is right for the version it names and silently wrong for
 * the next one: read as "not ledger2", ledger v3 would keep a cutoff that has moved, never see a
 * cancellation, and show an organiser no orders. A `switch` that ends in `unhandledVersion` is fine:
 * a new version there is a compile error.
 *
 * Versions: "v1" / "v2" (WoCoEvent, WoCoEventV2: testnet only), "ledger" (WoCoTicketLedger 1),
 * "ledger2" (version 2, live on Arbitrum One), "ledger3" (version 3, live on Base since
 * 2026-12-07, WoCo-Contracts 39271ff; nothing sells on it before the move to Base).
 */

export type LedgerVersion = "v1" | "v2" | "ledger" | "ledger2" | "ledger3";

/** Versions whose terms the organiser's key signs (`ledger2-terms.ts`). */
export type SignedLedgerVersion = "ledger2" | "ledger3";

/** How an organiser's signature is checked by a version that takes one. */
export interface LedgerSigning {
  /** The EIP-712 domain's `version`. */
  domainVersion: string;
  /** `MAX_TERMS_SIGNATURE_TTL`: the longest window one signature may name. */
  maxWindowSecs: number;
}

export interface LedgerTraits {
  /** A WoCoTicketLedger: its reads, its registration walk and its per-sponsor hourly cap. */
  ledger: boolean;
  /** Allocated seating (docs/SEATING.md). */
  seats: boolean;
  /**
   * The key that signs an event's terms: none; one named per event at registration and moved event
   * by event; or one per ACCOUNT that every event naming it follows once it is set, whatever key
   * its registration named.
   */
  organiserKey: "none" | "per-event" | "per-account";
  /** Null when no terms are signed. */
  signing: LedgerSigning | null;
  /**
   * The cutoff can move and the event be cancelled by signature, through any relay: the sale path
   * reads both fresh, and a remembered end is good for a minute.
   */
  termsMove: boolean;
  /**
   * The organiser may still cancel once the cutoff has passed. Where not, only the dispute
   * authority can; the server's own cancellation record, which money follows, has no such limit.
   */
  organiserCancelsAfterEnd: boolean;
  /**
   * The end a registration may name: raised to an hour from now when it is earlier (the older
   * rule), or refused unless it is ahead of the chain's clock by at most
   * `MAX_REGISTRATION_END_SECS`. An end can move later, never earlier, so a wrong one is permanent.
   */
  registrationEnd: "raised" | "refused";
  /** Card tickets are minted bearer, and the owner has a one-way switch that stops them. */
  bearerMints: boolean;
  /** Who can point a sold ticket at a new key. */
  replacedBy: "nobody" | "sponsor" | "organiser";
  /** Every mint takes the order's receipt fingerprint (`holdingRoot`), never zero. */
  mintTakesFingerprint: boolean;
  /**
   * A card ticket's one-off key can be made again until the ticket is delivered
   * (`apps/server/src/lib/ledger3-mint/keys.ts`). Where our sponsor can replace a sold ticket there is
   * no need, and the key exists in memory only.
   */
  keysRemade: boolean;
  /**
   * No sale without an end known to be ahead: when it cannot be read, one read earlier has to be well
   * ahead, else the buyer is asked to try again. Where not, a failed read lets the sale go on.
   */
  saleNeedsKnownEnd: boolean;
  /**
   * This build can sell on it: mint, and finish an order the process stopped in the middle of.
   * False = every sale is refused before the charge, whatever the server is configured to register on.
   */
  mintBuilt: boolean;
  /**
   * Receipts are issued beside the mint. Not on a version that takes the fingerprint: there the
   * receipt's leaves have to be in the mint itself, which no build does yet.
   */
  receiptsBesideMint: boolean;
}

const NO_LEDGER = {
  ledger: false,
  seats: false,
  organiserKey: "none",
  signing: null,
  termsMove: false,
  organiserCancelsAfterEnd: true,
  registrationEnd: "raised",
  bearerMints: false,
  replacedBy: "nobody",
  mintTakesFingerprint: false,
  keysRemade: false,
  saleNeedsKnownEnd: false,
  mintBuilt: true,
  receiptsBesideMint: false,
} as const satisfies LedgerTraits;

export const LEDGER_TRAITS = {
  v1: NO_LEDGER,
  v2: NO_LEDGER,
  ledger: { ...NO_LEDGER, ledger: true },
  ledger2: {
    ledger: true,
    seats: true,
    organiserKey: "per-event",
    signing: { domainVersion: "2", maxWindowSecs: 48 * 60 * 60 },
    termsMove: true,
    organiserCancelsAfterEnd: true,
    registrationEnd: "raised",
    bearerMints: true,
    replacedBy: "sponsor",
    mintTakesFingerprint: false,
    keysRemade: false,
    saleNeedsKnownEnd: false,
    mintBuilt: true,
    receiptsBesideMint: true,
  },
  ledger3: {
    ledger: true,
    seats: true,
    organiserKey: "per-account",
    signing: { domainVersion: "3", maxWindowSecs: 6 * 60 * 60 },
    termsMove: true,
    organiserCancelsAfterEnd: false,
    registrationEnd: "refused",
    bearerMints: true,
    replacedBy: "organiser",
    mintTakesFingerprint: true,
    keysRemade: true,
    saleNeedsKnownEnd: true,
    mintBuilt: false,
    receiptsBesideMint: false,
  },
} as const satisfies Record<LedgerVersion, LedgerTraits>;

export const LEDGER_VERSIONS = Object.keys(LEDGER_TRAITS) as readonly LedgerVersion[];

/** Whether `v` (a stored record's, a server reply's, an env value) names a version this build knows. */
export function isLedgerVersion(v: unknown): v is LedgerVersion {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(LEDGER_TRAITS, v);
}

export function ledgerTraits(v: LedgerVersion): LedgerTraits {
  return LEDGER_TRAITS[v];
}

/** A WoCoTicketLedger of any version. False for a version this build does not know. */
export function isTicketLedger(v: unknown): v is "ledger" | SignedLedgerVersion {
  return isLedgerVersion(v) && LEDGER_TRAITS[v].ledger;
}

/** A ledger whose terms the organiser's key signs. False for a version this build does not know. */
export function isSignedLedger(v: unknown): v is SignedLedgerVersion {
  return isLedgerVersion(v) && LEDGER_TRAITS[v].signing !== null;
}

/** The signing rules of a version that has them. */
export function ledgerSigning(v: SignedLedgerVersion): LedgerSigning {
  return LEDGER_TRAITS[v].signing;
}

/** The furthest ahead a `registrationEnd: "refused"` version may be registered to end: the ledger's own `MAX_SALES_EXTENSION`. */
export const MAX_REGISTRATION_END_SECS = 730 * 24 * 60 * 60;
