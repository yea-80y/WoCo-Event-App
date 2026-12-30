import type { SealedBoxV2 } from "../crypto/sealed-box-shape.js";

/**
 * Marketing audience types.
 *
 * Trust model: the full contact list only ever exists in plaintext inside the
 * organiser's browser. It is sealed (ECIES) to the organiser's own X25519 key
 * before upload; the server persists only HMAC email hashes + metadata.
 * Plaintext emails transit the server transiently at import/check/send time
 * and are hashed-and-discarded — never stored.
 */

/**
 * Hard ceiling on a stored audience, enforced by POST /api/marketing/list.
 * Shared so the import wizard can warn BEFORE the organiser commits, rather
 * than surfacing a raw 400 after they have ticked the consent warranty.
 */
export const MARKETING_MAX_LIST_EMAILS = 20_000;

/**
 * The one definition of "we will attempt to deliver to this address".
 *
 * It lived in three places — the CSV import wizard, the marketing routes and
 * the broadcast chunk endpoint — as three byte-identical literals, which is a
 * divergence waiting to happen: the moment one is loosened, a row the importer
 * accepts becomes a row the send path rejects, and the organiser is told
 * neither which address nor which rule (#136). Sharing it makes them agree by
 * construction rather than by coincidence.
 *
 * Deliberately loose. It is a "can we put this in an SMTP envelope" test, not
 * RFC 5322 — the address either delivers or bounces, and the bounce is what
 * actually decides. What it must keep excluding is WHITESPACE, which
 * `drain-worker.ts` relies on to keep provider stop-reasons unforgeable.
 *
 * No `g` flag: a shared regex with one would carry `lastIndex` between callers.
 *
 * Cheap on any text, because a caller can send 20,000 of them at once. The length
 * comes first, here rather than at each caller (254 is the longest address SMTP can
 * carry). `[^\s@][^\s@.]*\.` then names WHICH dot, the first that can be one: with
 * `[^\s@]+\.` every dot was tried in turn, each time to the end of the text.
 */
export const MAILABLE_EMAIL_RE = /^(?=\S{1,254}$)[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/;

/**
 * One contact in an organiser's audience.
 *
 * Every field beyond `email` is optional and carried VERBATIM from the source
 * export — no normalisation, because the source formats are unknowable (DD/MM vs
 * MM/DD, "£12.00" vs "12", free-text tags). Normalising would destroy data the
 * organiser may need to read back.
 *
 * Kept deliberately narrow: this is personal data the organiser controls and
 * WoCo processes, so the schema covers what an event promoter actually segments
 * on and stops there rather than absorbing whole source exports.
 */
export interface MarketingContact {
  email: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  /**
   * Street address, carried verbatim. TWO lines and no parser: unlike a person's
   * name, a postal address has no reliable grammar to split on ("Flat 2, 14 High
   * St" vs "14 High St, Flat 2" vs "The Old Bakery, High St"), and a wrong guess
   * lands on an envelope. A source file with one combined "Address" column maps
   * wholly to `address1`.
   */
  address1?: string;
  address2?: string;
  postcode?: string;
  city?: string;
  country?: string;
  /** Verbatim from the source CSV — NOT normalised, because DD/MM vs MM/DD is unknowable */
  dob?: string;
  /** Free-text segment labels from the source export */
  tags?: string;
  lastEventName?: string;
  lastEventDate?: string;
  ticketsBought?: string;
  totalSpend?: string;
  /**
   * Order-form answers the organiser chose to keep on their list ("Keep on
   * mailing list" in the question builder), by the question's label. Names,
   * postcode, town and phone go to their own fields above instead; a health
   * question never reaches here.
   */
  answers?: Record<string, string>;
  /** Provenance, e.g. "csv:contacts.csv" */
  source?: string;
  /** ISO timestamp when added to the list */
  addedAt: string;
}

/**
 * The plaintext payload that gets sealed to the organiser's X25519 key.
 *
 * Sealed with `sealJsonCompressed` (gzip → ECIES) and read with `openJsonAuto`,
 * which also opens the uncompressed blobs written before compression existed.
 * Uncompressed, a full 20k list overflows the server's sealed-blob cap.
 */
/**
 * One contact the organiser deleted. Not the address itself: `h` is SHA-256 over
 * the organiser's address and the lowercased email, so it is not a plain email
 * hash that would match across organisers. `at` is when they deleted it (ISO).
 */
export interface MarketingListTombstone {
  h: string;
  at: string;
}

export interface MarketingListPayload {
  version: 1;
  contacts: MarketingContact[];
  /**
   * Contacts the organiser deleted. The automatic add of opted-in ticket buyers
   * never brings one back, except on an "Email me" ticked AFTER the deletion (a
   * soft opt-in is not enough); adding the address again on purpose (a CSV
   * import) clears it. Sealed with the list and never sent to the server. Never
   * pruned automatically. Absent - every list saved before 2026-10-14 - = none.
   */
  removed?: MarketingListTombstone[];
}

export interface MarketingListMeta {
  count: number;
  updatedAt: string;
  /** Swarm reference of the sealed blob (hex, no 0x) — self-sovereign read path */
  swarmRef: string;
  /**
   * Addresses the write ACCEPTED and indexed but that no send can deliver to —
   * a sample, capped server-side, alongside the full count.
   *
   * Advisory, and absent when there are none. A non-web caller that hands the
   * server addresses it knows are undeliverable deserves to be told so; staying
   * quiet would make the server complicit in a list that silently under-sends.
   * The web client does not read these — it holds the plaintext list and marks
   * them itself — but the field belongs in the shared type rather than existing
   * as undeclared API surface.
   *
   * Absence is deliberately ambiguous between "none" and "older server". Fine
   * for something advisory; do NOT build a guarantee on it.
   */
  unmailable?: string[];
  unmailableCount?: number;
}

/**
 * Why a list on record could not be found: its batch is off chain (`expired`, it
 * cannot come back), still on chain (`live`, it may be unreachable for now), or
 * the server cannot tell (no batch recorded, or the check itself failed).
 */
export type ListStorageVerdict = "expired" | "live" | "unknown";

/**
 * `sealedList: null` = the list is on record but every source answered "not
 * found". Never read that as an empty list and write over it: a 404 is also what
 * an unreachable chunk looks like. Only the organiser's own "start a new list"
 * replaces it.
 */
export type MarketingListResponse =
  | { meta: MarketingListMeta; sealedList: SealedBoxV2 }
  | { meta: MarketingListMeta; sealedList: null; storage: ListStorageVerdict };

/** Import-wizard validation result for a batch of candidate emails. */
export interface MarketingCheckResult {
  /** Normalized (lowercase) emails suppressed for this organiser — will never receive */
  suppressed: string[];
  /** Normalized emails already present in the stored list */
  alreadyInList: string[];
  /**
   * Normalized emails holding a CONSENT record for this organiser — they ticked
   * the opt-in themselves and the Art. 7(1) evidence exists server-side. Absent
   * from an older server, which is why {@link contactConsentState} treats a
   * missing entry as `imported` rather than as a refusal.
   */
  consented?: string[];
  /**
   * When each address in `consented` ticked the opt-in (the record's ISO
   * timestamp), and only those. A contact the organiser deleted is added back
   * automatically only on a consent recorded after the deletion.
   */
  consentedAt?: Record<string, string>;
  /**
   * Normalized emails holding a SOFT OPT-IN record for this organiser — they
   * bought a ticket, were shown "Don't email me" and left it unticked. The
   * wording and date are recorded; mail them only about the organiser's own
   * similar events. Disjoint from `consented`.
   */
  softOptIn?: string[];
  /**
   * For an address in `consented` or `softOptIn`: the event its record was made
   * at and the ids of that event's questions it keeps. The buyer sync copies
   * those answers and no others; an address without an entry keeps only its email.
   */
  keptFields?: Record<string, { eventId: string; fieldIds: string[] }>;
  /**
   * Normalized emails this organiser has already reached through the platform
   * without a bounce (or who opted in at their checkout). They go straight
   * away; everyone else on a first send goes in paced batches (#619). Absent
   * from an older server, which the composer reads as "all new".
   */
  proven?: string[];
}

/**
 * How strong the permission behind one contact is.
 *
 * Four states, not two. `imported` is the one that matters and the one a binary
 * subscribed/unsubscribed model hides: those contacts are mailable, but only on
 * the strength of the warranty the organiser gave at import — there is no
 * per-person evidence. Klaviyo shows the same middle state and tells the sender
 * to exercise caution; the organiser cannot exercise anything they cannot see.
 * `soft-opt-in` (2026-10-14) is a buyer who was offered "Don't email me" at
 * checkout and left it alone: evidence exists, but it covers the organiser's own
 * similar events only, not "opted in".
 */
export type ContactConsentState = "opted-in" | "soft-opt-in" | "imported" | "unsubscribed";

/**
 * Suppression wins over everything: an unsubscribe outranks any earlier grant.
 * Then the stronger basis: consent over soft opt-in.
 */
export function contactConsentState(
  email: string,
  suppressed: ReadonlySet<string>,
  consented: ReadonlySet<string>,
  softOptIn: ReadonlySet<string>,
): ContactConsentState {
  const key = email.trim().toLowerCase();
  if (suppressed.has(key)) return "unsubscribed";
  if (consented.has(key)) return "opted-in";
  return softOptIn.has(key) ? "soft-opt-in" : "imported";
}

export interface MarketingBroadcastResult {
  sent: number;
  suppressed: number;
  failed: number;
  /** Remaining sends in the organiser's rolling 24h cap */
  capRemaining: number;
  errors?: string[];
}

// ---------------------------------------------------------------------------
// Organiser sending domains (send marketing from the organiser's own domain)
// ---------------------------------------------------------------------------

/** Mirrors Resend's DomainStatus */
export type SendingDomainStatus =
  | "pending"
  | "verified"
  | "failed"
  | "temporary_failure"
  | "not_started";

/** One DNS record the organiser must add (from Resend's domain records) */
export interface SendingDomainRecord {
  record: string;
  name: string;
  value: string;
  type: string;
  ttl?: string;
  status?: string;
  priority?: number;
}

export interface SendingDomainInfo {
  domain: string;
  fromLocalPart: string;
  status: SendingDomainStatus;
  records: SendingDomainRecord[];
  /**
   * Resolved from-address preview: the verified organiser domain, else the
   * platform marketing address, else `null` — which means marketing sends are
   * currently refused rather than quietly redirected to the transactional
   * ticket address (#96).
   */
  fromAddress: string | null;
  createdAt: string;
}
