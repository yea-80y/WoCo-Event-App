/**
 * Sealed box v2 — "encrypt to someone's public key" for orders and contact lists
 * (#642). Replaces the hand-assembled X25519 ECIES in `ecies.ts`.
 *
 *   HPKE (RFC 9180) base mode, single shot:
 *     KEM  X-Wing (ML-KEM-768 + X25519, 0x647a)   xwing-hpke.ts
 *     KDF  HKDF-SHA256
 *     AEAD AES-256-GCM
 *
 * Box: `{ v: 2, enc, ct }`, hex. The suite is IMPLIED by `v` and never written into
 * the box — algorithm fields in a ciphertext are how downgrades arrive. `open`
 * refuses every `v` it does not know, including the retired X25519-only shape;
 * there is no read path for it (pre-launch, nothing to carry).
 *
 * Every box is bound to what it is FOR. `info` names the use and `aad` names the
 * thing: an order to its event and ticket type, a list to its owner. A box lifted
 * from one context fails its tag in any other. The recipient key needs no entry:
 * X-Wing's combiner binds the X25519 key and ML-KEM binds H(pk).
 *
 * Import by subpath (`@woco/shared/crypto/sealed-box`) and, in the browser, load it
 * lazily: it carries the lattice code and HPKE. Measured 2026-09-27: standalone X-Wing
 * ~20 KB gz and `@hpke/core` ~5 KB gz; the web app keeps both in lazy chunks (main
 * chunk unchanged); the embed IIFE, which cannot split, grew 23.1 → 35.0 KB gz
 * (+11.9) when orders moved to this box.
 */

import { Aes256Gcm, CipherSuite, HkdfSha256, OpenError } from "@hpke/core";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { XWingKem } from "./xwing-hpke.js";
import { assertXWingPublicKey, XWING_SEED_BYTES } from "./xwing.js";
import { compressionSupported, gunzip, gzip, isGzipped } from "./compress.js";
import { SEALED_BOX_VERSION, isSealedBoxV2, type SealedBoxV2 } from "./sealed-box-shape.js";
import { CHECKOUT_SESSION_RE } from "../event/ticket-hold.js";

export { SEALED_BOX_VERSION, isSealedBoxV2, type SealedBoxV2 } from "./sealed-box-shape.js";

/** What a box is FOR. Both strings are FROZEN per use: change one and every box
 *  already sealed under it stops opening. */
export interface SealContext {
  info: string;
  aad: string;
}

/** Thrown by `openBox` for a box of another VERSION — a typed error so a caller
 *  can say "this was sealed by a format we no longer read". */
export class UnsupportedSealedBoxError extends Error {
  constructor(detail: string) {
    super(`unsupported sealed box: ${detail}`);
    this.name = "UnsupportedSealedBoxError";
  }
}

/** Thrown by `openBox` for something that claims v2 but is not a well-formed v2
 *  box — corruption, never "an old format". */
export class MalformedSealedBoxError extends Error {
  constructor() {
    super("malformed sealed box: claims v2 but its fields are not a v2 box");
    this.name = "MalformedSealedBoxError";
  }
}

const ID_RE = /^[0-9a-z-]{1,64}$/;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

/** HPKE info for a sealed ORDER. FROZEN. */
export const ORDER_SEAL_INFO = "woco/order/v2";

/**
 * An order is bound to its event and ticket type. Ids are lowercase UUID-shaped
 * (`isValidSeriesId`, `crypto.randomUUID()`), so ":" cannot occur inside one and
 * the string is unambiguous; anything else throws rather than being sealed under
 * a context that could collide.
 */
export function orderSealContext(eventId: string, seriesId: string): SealContext {
  if (!ID_RE.test(eventId) || !ID_RE.test(seriesId)) {
    throw new Error("order seal context: event and series ids must be lowercase [0-9a-z-]");
  }
  return { info: ORDER_SEAL_INFO, aad: `${ORDER_SEAL_INFO}:${eventId}:${seriesId}` };
}

/** HPKE info for a sealed CONTACT LIST. FROZEN. */
export const LIST_SEAL_INFO = "woco/marketing-list/v2";

/** A contact list is bound to the account that owns it (the route keys by it). */
export function listSealContext(ownerAddress: string): SealContext {
  const owner = ownerAddress.toLowerCase();
  if (!ADDRESS_RE.test(owner)) throw new Error("list seal context: owner must be a 20-byte address");
  return { info: LIST_SEAL_INFO, aad: `${LIST_SEAL_INFO}:${owner}` };
}

/** HPKE info for a sealed DOOR ENTRY (one sale's email and card name, for the door). FROZEN. */
export const DOOR_ENTRY_SEAL_INFO = "woco/door-entry/v1";

/**
 * A door entry is bound to its event, its pass and its ticket: lifted to another
 * ticket or pass it fails its tag, so a scanner can trust which ticket a name is for.
 * Same id rule as orders, plus the pass id's own (`DOOR_PASS_ID_RE`).
 */
export function doorEntrySealContext(eventId: string, passId: string, seriesId: string, edition: number): SealContext {
  if (!ID_RE.test(eventId) || !ID_RE.test(seriesId) || !/^[0-9a-f]{32}$/.test(passId) || !Number.isInteger(edition) || edition < 1) {
    throw new Error("door entry seal context: malformed event, pass, series or edition");
  }
  return { info: DOOR_ENTRY_SEAL_INFO, aad: `${DOOR_ENTRY_SEAL_INFO}:${eventId}:${passId}:${seriesId}:${edition}` };
}

/** HPKE info for a HELD TICKET (a sold ticket's QR, sealed to the organiser in case its email bounces, #983). FROZEN. */
export const TICKET_HOLD_SEAL_INFO = "woco/ticket-hold/v1";

/**
 * A held ticket is bound to its event, its ticket type, its edition and the sale
 * (Checkout Session) it was emailed for: lifted to another ticket or served against
 * another sale's bounce it fails its tag, so an organiser's client cannot be led to
 * mail one buyer's ticket to another. Same id rule as orders; a session id cannot
 * hold a ":".
 */
export function ticketHoldSealContext(eventId: string, seriesId: string, edition: number, sessionId: string): SealContext {
  if (
    !ID_RE.test(eventId) || !ID_RE.test(seriesId) || !Number.isInteger(edition) || edition < 1 ||
    !CHECKOUT_SESSION_RE.test(sessionId)
  ) {
    throw new Error("ticket hold seal context: malformed event, series, edition or session");
  }
  return { info: TICKET_HOLD_SEAL_INFO, aad: `${TICKET_HOLD_SEAL_INFO}:${eventId}:${seriesId}:${edition}:${sessionId}` };
}

/** HPKE info for an ORDER'S CORRECTED ADDRESS (the buyer's email, put right by the organiser). FROZEN. */
export const ORDER_CONTACT_SEAL_INFO = "woco/order-contact/v1";

/** Bound to its event, its ticket type and the order it corrects: served against another order it fails its tag. */
export function orderContactSealContext(eventId: string, seriesId: string, orderRoot: string): SealContext {
  if (!ID_RE.test(eventId) || !ID_RE.test(seriesId) || !/^[0-9a-f]{64}$/.test(orderRoot)) {
    throw new Error("order contact seal context: malformed event, series or order root");
  }
  return { info: ORDER_CONTACT_SEAL_INFO, aad: `${ORDER_CONTACT_SEAL_INFO}:${eventId}:${seriesId}:${orderRoot}` };
}

/** HPKE info for a door-key proof CHALLENGE (a nonce sealed to the account's order key). FROZEN. */
export const DOOR_KEY_PROOF_SEAL_INFO = "woco/door-key-proof/v1";

/**
 * A challenge is bound to its event, its account and itself: opened under any other it
 * fails its tag, so a nonce cannot be carried to another pass request.
 */
export function doorKeyProofSealContext(eventId: string, parent: string, challengeId: string): SealContext {
  if (!/^[0-9A-Za-z_-]{1,128}$/.test(eventId) || !/^0x[0-9a-f]{40}$/.test(parent) || !/^[0-9A-Za-z_-]{1,128}$/.test(challengeId)) {
    throw new Error("door key proof seal context: malformed event, account or challenge id");
  }
  return { info: DOOR_KEY_PROOF_SEAL_INFO, aad: `${DOOR_KEY_PROOF_SEAL_INFO}:${eventId}:${parent}:${challengeId}` };
}

/**
 * Ticket receipts (`holding/`, spec woco-ops/spec-receipt-note-20261123.md section 5). Each
 * is bound to its order's pickup id, so a box opened under another order fails its tag.
 * FROZEN, all three:
 *   SECRET - a signed-in buyer's order secret, sealed to their account's order key;
 *   BOX    - the receipts of one order, sealed to the order's pickup key;
 *   COPY   - the buyer's own copy (secret + receipts), sealed to their account's order key.
 */
export const HOLDING_SECRET_SEAL_INFO = "woco/holding/v1/secret";
export const HOLDING_BOX_SEAL_INFO = "woco/holding/v1/box";
export const HOLDING_COPY_SEAL_INFO = "woco/holding/v1/copy";

function holdingContext(info: string, pickupId: string): SealContext {
  if (!/^[0-9a-f]{64}$/.test(pickupId)) throw new Error("holding seal context: pickup id must be 64 lowercase hex");
  return { info, aad: `${info}:${pickupId}` };
}

export function holdingSecretSealContext(pickupId: string): SealContext {
  return holdingContext(HOLDING_SECRET_SEAL_INFO, pickupId);
}

export function holdingBoxSealContext(pickupId: string): SealContext {
  return holdingContext(HOLDING_BOX_SEAL_INFO, pickupId);
}

export function holdingCopySealContext(pickupId: string): SealContext {
  return holdingContext(HOLDING_COPY_SEAL_INFO, pickupId);
}

/**
 * The buyer's list of their own receipt copies (`holding/copy.ts`), sealed to their
 * account's order key and bound to the topic it is stored under, so a list lifted to
 * another account or generation fails its tag. FROZEN.
 *
 * A future list layout must still open under this exact key and context and say so by
 * the `v` INSIDE the sealed list, or move to a new topic. A list that fails its tag here
 * is read by older builds as a JAMMED version (two writers raced) and built past from the
 * version below it (`apps/web/src/lib/holding/account-copy.ts`, `indexAsOf`).
 */
export const HOLDING_INDEX_SEAL_INFO = "woco/holding/v1/index";

export function holdingIndexSealContext(indexTopic: string): SealContext {
  if (!/^woco\/holding\/v1\/[0-9a-f]{64}$/.test(indexTopic)) throw new Error("holding index seal context: malformed topic");
  return { info: HOLDING_INDEX_SEAL_INFO, aad: `${HOLDING_INDEX_SEAL_INFO}:${indexTopic}` };
}

const suite = new CipherSuite({ kem: new XWingKem(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });

/**
 * `openBox` threw for `box` because a well-formed v2 box failed its authentication tag
 * (HPKE's `OpenError`): its bytes, or the key or context it was sealed under, are not
 * these. Never true for a box of another version or shape, nor for a key or decapsulation
 * fault - those say nothing about what the box holds.
 */
export function isSealedBoxTagFailure(box: unknown, err: unknown): boolean {
  return isSealedBoxV2(box) && err instanceof OpenError;
}

function toBytes(key: Uint8Array | string): Uint8Array {
  if (typeof key !== "string") return key;
  return hexToBytes(key.startsWith("0x") ? key.slice(2) : key);
}

function buf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

/** Seal bytes to a recipient's X-Wing public key (1216 bytes, or its hex). */
export async function sealBox(
  recipientPublicKey: Uint8Array | string,
  plaintext: Uint8Array,
  ctx: SealContext,
): Promise<SealedBoxV2> {
  const pkBytes = toBytes(recipientPublicKey);
  assertXWingPublicKey(pkBytes);
  const recipientKey = await suite.kem.deserializePublicKey(pkBytes);
  const { enc, ct } = await suite.seal(
    { recipientPublicKey: recipientKey, info: buf(utf8ToBytes(ctx.info)) },
    buf(plaintext),
    buf(utf8ToBytes(ctx.aad)),
  );
  return {
    v: SEALED_BOX_VERSION,
    enc: bytesToHex(new Uint8Array(enc)),
    ct: bytesToHex(new Uint8Array(ct)),
  };
}

/**
 * Open a box with the recipient's X-Wing secret key (the 32-byte seed from
 * `deriveXWingKeypairFromSeed`). Throws `UnsupportedSealedBoxError` for anything
 * that is not a v2 box, and HPKE's `OpenError` for a wrong key, a wrong context or
 * tampered bytes — which, by design, it cannot tell apart.
 */
export async function openBox(
  recipientSecretKey: Uint8Array | string,
  box: unknown,
  ctx: SealContext,
): Promise<Uint8Array> {
  if (!isSealedBoxV2(box)) {
    const v = typeof box === "object" && box !== null ? (box as { v?: unknown }).v : undefined;
    if (v === SEALED_BOX_VERSION) throw new MalformedSealedBoxError();
    throw new UnsupportedSealedBoxError(
      v === undefined ? "no version (the retired X25519-only format?)" : `version ${String(v)}`,
    );
  }
  const skBytes = toBytes(recipientSecretKey);
  if (skBytes.length !== XWING_SEED_BYTES) {
    throw new Error(`X-Wing secret key must be ${XWING_SEED_BYTES} bytes, got ${skBytes.length}`);
  }
  const recipientKey = await suite.kem.deserializePrivateKey(skBytes);
  const pt = await suite.open(
    { recipientKey, enc: buf(hexToBytes(box.enc)), info: buf(utf8ToBytes(ctx.info)) },
    buf(hexToBytes(box.ct)),
    buf(utf8ToBytes(ctx.aad)),
  );
  return new Uint8Array(pt);
}

// ---------------------------------------------------------------------------
// JSON helpers — same shapes as ecies.ts, so each rail's switch is a call swap
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function sealBoxJson(
  recipientPublicKey: Uint8Array | string,
  data: unknown,
  ctx: SealContext,
): Promise<SealedBoxV2> {
  return sealBox(recipientPublicKey, encoder.encode(JSON.stringify(data)), ctx);
}

/**
 * Gzip first, for payloads that scale with a user's data (a contact list). The
 * size signal this leaks needs chosen content AND repeated observation to exploit
 * (see `sealJsonCompressed` in ecies.ts for the full argument); a list too large to
 * store is the certain failure. Falls back to uncompressed without CompressionStream.
 */
export async function sealBoxJsonCompressed(
  recipientPublicKey: Uint8Array | string,
  data: unknown,
  ctx: SealContext,
): Promise<SealedBoxV2> {
  const raw = encoder.encode(JSON.stringify(data));
  return sealBox(recipientPublicKey, compressionSupported() ? await gzip(raw) : raw, ctx);
}

/** Open a JSON box from either sealer — JSON never begins with the gzip magic. */
export async function openBoxJson<T = unknown>(
  recipientSecretKey: Uint8Array | string,
  box: unknown,
  ctx: SealContext,
): Promise<T> {
  const plaintext = await openBox(recipientSecretKey, box, ctx);
  const json = isGzipped(plaintext) ? await gunzip(plaintext) : plaintext;
  return JSON.parse(decoder.decode(json)) as T;
}
