/**
 * The one-off keys of card tickets on a ledger where only the ORGANISER can replace a sold ticket
 * (`keysRemade` in `ledger-traits.ts`: version 3).
 *
 * Between the mint and the email such a key is the only thing that can make the ticket's door code.
 * Lose it there (the process stops) and a paid ticket, or a seat, is dead until its organiser signs a
 * replacement. So here the keys can be made AGAIN, from two things that open nothing alone:
 *
 *   .data/no-backup/ledger3-mint-seeds/{checkout session}.json   a random value, written before any key exists
 *   LEDGER3_MINT_SEED_SECRET                                     in the environment, never in `.data`
 *
 * RULE: no value on disk = no keys = nothing is sent.
 *
 * What the pair is worth to a thief: on version 3 these keys move nothing (the ledger locks a bearer
 * slot to its key's reach). They sign the door code, which is then emailed in the clear. The value lives
 * minutes, and `backup-data.sh` leaves `.data/no-backup/` out, so no backup can ever make a code.
 *
 * This belongs to this ledger alone. The paid order's own record never holds a key or this value, and the
 * Receipt Pool takes nothing from here: there the buyer's device makes the keys.
 */

import { createHmac, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { CHECKOUT_SESSION_RE } from "@woco/shared";
import { scalarFromOkm48, scalarToPrivateKey } from "@woco/shared/crypto/secp-scalar";
import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { getDefaultEventContract } from "../chain/event-contract.js";
import { makeStoreDir, writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "no-backup", "ledger3-mint-seeds");
const TAG = "ledger3-mint-seeds";
export const SECRET_NAME = "LEDGER3_MINT_SEED_SECRET";
const SECRET_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const HEX32 = /^[0-9a-f]{64}$/;

export interface MintKeyOrder {
  /** The checkout session. */
  id: string;
  contract: { chainId: number; address: string };
  onChainEventId: string;
  quantity: number;
}

interface MintSeed {
  v: 1;
  id: string;
  chainId: number;
  ledger: string;
  onChainEventId: string;
  quantity: number;
  salt: string;
  /** Which secret made the keys: another one makes other keys. */
  secretFp: string;
  /** Epoch ms. */
  at: number;
}

/** `again`: nothing is settled, so the same order may ask once more. `begun`: it had keys before, so tickets may exist under them. */
export class MintKeysError extends Error {
  constructor(message: string, readonly again: boolean, readonly begun = false) {
    super(message);
    this.name = "MintKeysError";
  }
}

const plain = (hex: string) => hex.trim().replace(/^0x/i, "").toLowerCase();

/** Boot: why the secret cannot be used, or null (also when unset: sales on such a ledger are then refused). */
export function mintSeedSecretProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const own = env[SECRET_NAME]?.trim();
  if (!own) return null;
  if (!SECRET_RE.test(own)) return `${SECRET_NAME} must be 32 random bytes in hex`;
  for (const [name, value] of Object.entries(env)) {
    if (name !== SECRET_NAME && value && SECRET_RE.test(value.trim()) && plain(value) === plain(own)) {
      return `${SECRET_NAME} must not be the same as ${name}`;
    }
  }
  return null;
}

function secret(): Buffer | null {
  const own = process.env[SECRET_NAME]?.trim();
  return own && SECRET_RE.test(own) ? Buffer.from(plain(own), "hex") : null;
}

export const mintSeedSecretSet = (): boolean => secret() !== null;

/** Names the secret without saying anything about it. */
const fingerprint = (key: Buffer): string => createHmac("sha256", key).update("woco/ledger3-mint-seed/fingerprint/v1").digest("hex").slice(0, 16);

function parse(raw: string, id: string): MintSeed | null {
  let s: Partial<MintSeed> | null;
  try {
    s = JSON.parse(raw) as Partial<MintSeed> | null;
  } catch {
    return null;
  }
  return s && s.v === 1 && s.id === id && Number.isInteger(s.chainId) && typeof s.ledger === "string" &&
    typeof s.onChainEventId === "string" && Number.isInteger(s.quantity) && typeof s.salt === "string" && HEX32.test(s.salt) &&
    typeof s.secretFp === "string" && typeof s.at === "number"
    ? (s as MintSeed)
    : null;
}

/** The order's value, or null when it has none. Throws when one is there and cannot be used. */
function read(id: string): MintSeed | null {
  let raw: string;
  try {
    raw = readFileSync(join(DIR, `${id}.json`), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new MintKeysError("the order's ticket keys could not be read", true, true);
  }
  const seed = parse(raw, id);
  // Never overwritten: tickets may already be on the chain under the keys it makes.
  if (!seed) throw new MintKeysError("the order's ticket keys are unreadable", false, true);
  return seed;
}

/**
 * The order's private keys, one per ticket in ticket order: the same ones every time it is asked for the
 * same order. The first call writes the value they come from, and gives no keys unless that is on disk.
 * `mustExist`: for an order signed for already - new keys would open none of its tickets.
 */
export function orderKeys(order: MintKeyOrder, mustExist = false): Uint8Array[] {
  // The id becomes a file name.
  if (!CHECKOUT_SESSION_RE.test(order.id)) throw new MintKeysError("not a checkout session", false);
  if (!Number.isInteger(order.quantity) || order.quantity < 1) throw new MintKeysError("no tickets to make keys for", false);
  const key = secret();
  if (!key) throw new MintKeysError(`${SECRET_NAME} is not set`, false, mustExist);
  const secretFp = fingerprint(key);
  const of = { chainId: order.contract.chainId, ledger: order.contract.address.toLowerCase(), onChainEventId: order.onChainEventId.toLowerCase(), quantity: order.quantity };

  let seed = read(order.id);
  if (!seed) {
    if (mustExist) throw new MintKeysError("the order's ticket keys are gone", false, true);
    seed = { v: 1, id: order.id, ...of, salt: randomBytes(32).toString("hex"), secretFp, at: Date.now() };
    if (!writeJsonAtomic(join(DIR, `${order.id}.json`), seed, TAG, { strictDir: true })) {
      // Perhaps in place all the same, but not surely on disk: the next try starts afresh. No key was given out.
      forgetMintKeys(order.id);
      throw new MintKeysError("the order's ticket keys could not be saved", true);
    }
  } else if (seed.secretFp !== secretFp) {
    throw new MintKeysError(`the order's ticket keys were made under another ${SECRET_NAME}`, false, true);
  } else if (seed.chainId !== of.chainId || seed.ledger !== of.ledger || seed.onChainEventId !== of.onChainEventId || seed.quantity !== of.quantity) {
    throw new MintKeysError("the order's ticket keys were made for another mint", false, true);
  }
  const salt = Buffer.from(seed.salt, "hex");
  return Array.from({ length: of.quantity }, (_, i) =>
    scalarToPrivateKey(scalarFromOkm48(hkdf(sha256, key, salt, utf8ToBytes(`woco/ledger3-mint-key/v1/${of.chainId}/${of.ledger}/${of.onChainEventId}/${order.id}/${i}`), 48))));
}

/** What the sweep needs of an order whose keys can still be made. Never the value. */
export type OpenMintKeys = Pick<MintSeed, "id" | "chainId" | "ledger" | "onChainEventId" | "at">;

/** Every readable one. Throws when the folder cannot be listed. */
export function openMintKeys(): OpenMintKeys[] {
  const out: OpenMintKeys[] = [];
  for (const name of listed()) {
    try {
      const s = read(name.slice(0, -".json".length));
      if (s) out.push({ id: s.id, chainId: s.chainId, ledger: s.ledger, onChainEventId: s.onChainEventId, at: s.at });
    } catch {
      // `mintSeedsHealth` counts it; nothing here may delete what it cannot read.
    }
  }
  return out;
}

/** From here nobody can make this order's codes again (`finish.ts` says when that is right). */
export function forgetMintKeys(id: string): boolean {
  if (!CHECKOUT_SESSION_RE.test(id)) return false;
  try {
    unlinkSync(join(DIR, `${id}.json`));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    console.error(`[${TAG}] ${id}: its ticket-key value could not be deleted:`, (err as NodeJS.ErrnoException).code);
    return false;
  }
}

/** A write that was cut off leaves its value in a file nothing else looks at. */
export function forgetHalfWritten(now: number = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(DIR).filter((f) => f.endsWith(".tmp"));
  } catch {
    return;
  }
  for (const name of names) {
    try {
      if (now - statSync(join(DIR, name)).mtimeMs > 60 * 60_000) unlinkSync(join(DIR, name));
    } catch {
      // Tried again at the next pass.
    }
  }
}

function listed(): string[] {
  try {
    return readdirSync(DIR).filter((f) => f.endsWith(".json"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Delivered and safe on the chain takes minutes. Past this, something is stuck or the sweep is not running. */
export const KEYS_OLD_MS = 3 * 60 * 60_000;

export interface MintSeedsHealth {
  ok: boolean;
  /** The secret in use, by name only: check it after every env change. */
  secretFp: string | null;
  /** Orders whose keys can still be made again. */
  open: number;
  oldestAgeMs: number | null;
  unreadable: number;
  /** Made under a secret this server no longer has: only their organiser can repair those tickets. */
  otherSecret: number;
  reason?: string;
}

/** This server sells on a ledger that takes its keys from here. */
function keysNeeded(): boolean {
  try {
    const c = getDefaultEventContract();
    return !!c && ledgerTraits(c.version).keysRemade;
  } catch {
    return false; // no contract to sell on: `ticketMinting` says so
  }
}

/** At boot, long before the first order needs it. */
export function makeMintKeyFolder(needed: boolean = keysNeeded()): void {
  if (needed) makeStoreDir(DIR, TAG);
}

export function mintSeedsHealth(needed: boolean = keysNeeded(), now: number = Date.now()): MintSeedsHealth {
  const key = secret();
  const secretFp = key ? fingerprint(key) : null;
  let names: string[] | null = null;
  try {
    names = listed();
  } catch {
    // Said below.
  }
  let open = 0;
  let unreadable = 0;
  let otherSecret = 0;
  let oldest: number | null = null;
  for (const name of names ?? []) {
    let seed: MintSeed | null;
    try {
      seed = read(name.slice(0, -".json".length));
    } catch {
      unreadable++;
      continue;
    }
    if (!seed) continue; // finished since the listing
    open++;
    if (seed.secretFp !== secretFp) otherSecret++;
    oldest = Math.min(oldest ?? seed.at, seed.at);
  }
  const reason = !names ? "the ticket-key values cannot be listed"
    : needed && !key ? `${SECRET_NAME} is not set: card sales are refused`
    : unreadable > 0 ? `${unreadable} ticket-key value(s) unreadable`
    : otherSecret > 0 ? `${otherSecret} order(s) have ticket keys made under another ${SECRET_NAME}`
    : oldest !== null && now - oldest > KEYS_OLD_MS ? "an order's ticket keys can still be made hours after it was paid: see /api/ops/unfinished-sales"
    : null;
  return {
    ok: reason === null, secretFp, open, oldestAgeMs: oldest === null ? null : Math.max(0, now - oldest), unreadable, otherSecret,
    ...(reason ? { reason } : {}),
  };
}
