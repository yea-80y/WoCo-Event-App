/**
 * Door check-in state — file-backed, same pattern as tx-registry.
 *
 * Three stores, all under .data/ (MUST survive restarts):
 *   door-passes.json         { [eventId]: { jti, exp } } — active pass per event
 *   checkin-rosters/{h}.json EncryptedRoster ciphertext (server never sees plaintext);
 *                            a derived copy, deleted after the event (roster-retention.ts)
 *   checkins/{h}.json        CheckinRecord[] — the merged nullifier set
 *
 * A ticket is admitted ONCE across every scanner (#641) - check-in is a
 * capacity control. `claimCheckin` is the admission: a synchronous
 * read-check-write with no `await` inside, which on this single-process server
 * is atomic, and which persists BEFORE it answers, so a restart can never forget
 * an admission it confirmed. `mergeCheckins` (sync) still folds in what a
 * single-scanner pass admitted offline. Two devices holding the same ticket is
 * now a DEFECT to investigate, still reported as a conflict rather than hidden.
 *
 * The set is held in memory and written through: every reader and writer here
 * goes through `loadCheckins`/`commitCheckins`, so claim and sync cannot race.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";
import {
  DOOR_PASS_VERSION,
  EXPIRED_PASS_UPLOAD_MS,
  doorPassSigningInput,
  encodeDoorPassToken,
  decodeDoorPassToken,
  letInUnder,
  type DoorPassPayload,
  type CheckinRecord,
  type CheckinConflict,
  type DoorMode,
  type EncryptedRoster,
} from "@woco/shared";

const DATA_DIR = join(process.cwd(), ".data");
const PASSES_FILE = join(DATA_DIR, "door-passes.json");
const ROSTERS_DIR = join(DATA_DIR, "checkin-rosters");
const CHECKINS_DIR = join(DATA_DIR, "checkins");

/** eventIds aren't filesystem-safe — key files by their sha256. */
export function eventKey(eventId: string): string {
  return createHash("sha256").update(eventId).digest("hex");
}

function eventFile(dir: string, eventId: string): string {
  return join(dir, `${eventKey(eventId)}.json`);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

/**
 * Throws, unlike most stores: a pass the door can't verify, a roster the scanner
 * can't fetch and a check-in that isn't recorded are all failures the caller must
 * report rather than confirm. `tag` names the store on /api/health.
 */
function writeJson(file: string, tag: string, value: unknown): void {
  if (!writeJsonAtomic(file, value, tag)) {
    throw new Error(`check-in store ${tag} could not be persisted`);
  }
}

// ---------------------------------------------------------------------------
// Door passes
// ---------------------------------------------------------------------------

function passSecret(): string {
  const secret = process.env.CHECKIN_PASS_SECRET;
  if (!secret) throw new Error("CHECKIN_PASS_SECRET not configured");
  return secret;
}

function passTag(payload: DoorPassPayload): string {
  return createHmac("sha256", passSecret()).update(doorPassSigningInput(payload)).digest("hex");
}

/**
 * `signer` is the event's content-feed signer, resolved SERVER-side when the pass
 * was issued (the organiser was authenticated then). It is deliberately NOT a token
 * field: the token format is shared with the deployed scanner PWA and adding a field
 * would need a DOOR_PASS_VERSION bump that invalidates every live pass. Keeping it
 * here means /pack can resolve an unlisted client-signed event — which is otherwise
 * absent from the global directory and unreadable — with no client input and no
 * format change. Absent on passes issued before this existed: callers fall back.
 */
type PassRegistry = Record<string, {
  jti: string;
  exp: number;
  signer?: string;
  /** Absent on passes issued before #641: read as "several". */
  mode?: DoorMode;
  /** "single" passes: the one device allowed to use this pass, set by its first pack. */
  device?: string;
  /** The organiser's key generation when the pass was issued (#186). A newer one means
   *  a passkey was removed since, and this pass may be in its hands. Absent = 0. */
  gen?: number;
  /** sha256 of the door entries key registered with this pass: what sales are sealed to. */
  doorKeyRef?: string;
  /** Every pass id this event has used. A registration is refused for any of them, so a
   *  captured old statement cannot bring back an old pass (and an old link's key). */
  usedJtis?: string[];
}>;

function readPasses(): PassRegistry {
  return readJson<PassRegistry>(PASSES_FILE) ?? {};
}

/**
 * Issue (or rotate) the door pass for an event. Rotation replaces the stored
 * jti, which immediately invalidates every previously issued token.
 *
 * `door` is the pass id the organiser's device chose and the door entries key it
 * registered (with the order-key proof, `redeemDoorPassChallenge`, first); without it the id is
 * random and nothing is ever sealed to the pass.
 */
export function issueDoorPass(
  eventId: string,
  exp: number,
  signer?: string,
  mode: DoorMode = "several",
  gen = 0,
  door?: { jti: string; doorKeyRef: string },
): string {
  const payload: DoorPassPayload = {
    v: DOOR_PASS_VERSION,
    eventId,
    jti: door?.jti ?? randomBytes(16).toString("hex"),
    exp,
  };
  // Signed before anything is written: a server that cannot sign revokes nothing.
  const token = encodeDoorPassToken(payload, passTag(payload));
  const passes = readPasses();
  const prev = passes[eventId];
  const usedJtis = [...new Set([...(prev?.usedJtis ?? []), ...(prev ? [prev.jti] : []), payload.jti])];
  // A new jti starts with no bound device: regenerating is how an organiser
  // moves a single-scanner pass to another phone.
  passes[eventId] = {
    jti: payload.jti,
    exp,
    mode,
    usedJtis,
    ...(signer ? { signer } : {}),
    ...(gen > 0 ? { gen } : {}),
    ...(door ? { doorKeyRef: door.doorKeyRef } : {}),
  };
  writeJson(PASSES_FILE, "checkin-passes", passes);
  return token;
}

/** The event's current pass as recorded: id, expiry, key generation, registered door key. */
export function activeDoorPass(eventId: string): { jti: string; exp: number; gen: number; doorKeyRef?: string } | null {
  const p = readPasses()[eventId];
  return p ? { jti: p.jti, exp: p.exp, gen: p.gen ?? 0, ...(p.doorKeyRef ? { doorKeyRef: p.doorKeyRef } : {}) } : null;
}

/** Whether `jti` was ever this event's pass id. */
export function doorPassIdUsed(eventId: string, jti: string): boolean {
  const p = readPasses()[eventId];
  return !!p && (p.jti === jti || (p.usedJtis ?? []).includes(jti));
}

export type PassVerdict =
  | { ok: true; eventId: string; jti: string; signer?: string; mode: DoorMode; device?: string; gen: number; expired?: true }
  | { ok: false; reason: "malformed" | "bad-sig" | "expired" | "revoked" };

/**
 * Verify a door-pass token: HMAC tag, expiry, and active-jti (revocation). With
 * `uploadAfterExpiry`, a pass whose only fault is expiry, within EXPIRED_PASS_UPLOAD_MS,
 * still verifies - marked `expired` - so long as it is the event's active pass. Only
 * /sync asks for that, and answers such a pass with an acknowledgement and nothing else.
 */
export function verifyDoorPass(token: string, opts: { uploadAfterExpiry?: boolean } = {}): PassVerdict {
  const decoded = decodeDoorPassToken(token);
  if (!decoded) return { ok: false, reason: "malformed" };
  const { payload, tagHex } = decoded;

  const expected = Buffer.from(passTag(payload), "hex");
  const actual = Buffer.from(tagHex, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "bad-sig" };
  }
  const now = Date.now();
  const expired = payload.exp * 1000 < now;
  if (expired && !(opts.uploadAfterExpiry && now - payload.exp * 1000 <= EXPIRED_PASS_UPLOAD_MS)) return { ok: false, reason: "expired" };

  const active = readPasses()[payload.eventId];
  if (!active || active.jti !== payload.jti) return { ok: false, reason: "revoked" };

  // The signer comes from OUR record for the active pass, not from the token.
  return {
    ok: true,
    eventId: payload.eventId,
    jti: payload.jti,
    mode: active.mode ?? "several",
    gen: active.gen ?? 0,
    ...(active.signer ? { signer: active.signer } : {}),
    ...(active.device ? { device: active.device } : {}),
    ...(expired ? { expired: true as const } : {}),
  };
}

/**
 * Bind a "single" pass to the device loading it, or confirm it is already bound
 * to that device. False = the pass belongs to another device. Only the device
 * that holds the pass may admit offline, so a second device must be refused
 * before it can hold a pack at all.
 */
export function bindSinglePassDevice(eventId: string, deviceId: string): boolean {
  const passes = readPasses();
  const active = passes[eventId];
  if (!active) return false;
  if (active.device) return active.device === deviceId;
  passes[eventId] = { ...active, device: deviceId };
  writeJson(PASSES_FILE, "checkin-passes", passes);
  return true;
}

// ---------------------------------------------------------------------------
// Roster ciphertext
// ---------------------------------------------------------------------------

export function storeRoster(eventId: string, roster: EncryptedRoster): void {
  writeJson(eventFile(ROSTERS_DIR, eventId), "checkin-rosters", roster);
}

export function readRoster(eventId: string): EncryptedRoster | null {
  return readJson<EncryptedRoster>(eventFile(ROSTERS_DIR, eventId));
}

/** The `eventKey` of every stored roster. No directory yet = none. */
export function storedRosterKeys(): string[] {
  let names: string[];
  try {
    names = readdirSync(ROSTERS_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names.filter((n) => /^[0-9a-f]{64}\.json$/.test(n)).map((n) => n.slice(0, 64));
}

/**
 * Delete one roster (#883), with any temp copy a crashed write left beside it.
 * Already gone is not a failure; anything else throws, so the sweep retries.
 */
export function deleteRoster(key: string): void {
  for (const file of [join(ROSTERS_DIR, `${key}.json`), join(ROSTERS_DIR, `${key}.json.tmp`)]) {
    try {
      unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Check-in set
// ---------------------------------------------------------------------------

export function ticketKey(r: { seriesId: string; edition: number }): string {
  return `${r.seriesId}\0${r.edition}`;
}

const checkinCache = new Map<string, CheckinRecord[]>();

/**
 * The event's set, from memory or disk. A file that exists but cannot be read
 * THROWS: treating it as empty would let the next claim admit every ticket
 * again and then overwrite the record of who is already in.
 */
function loadCheckins(eventId: string): CheckinRecord[] {
  const cached = checkinCache.get(eventId);
  if (cached) return cached;
  const file = eventFile(CHECKINS_DIR, eventId);
  if (!existsSync(file)) return [];
  const parsed = readJson<CheckinRecord[]>(file);
  if (!Array.isArray(parsed)) throw new Error(`check-in set for ${eventId} is present but unreadable`);
  checkinCache.set(eventId, parsed);
  return parsed;
}

/** Write first, then publish to memory - a failed write changes nothing. */
function commitCheckins(eventId: string, records: CheckinRecord[]): void {
  writeJson(eventFile(CHECKINS_DIR, eventId), "checkins", records);
  checkinCache.set(eventId, records);
}

/** Every record, those under a code the ticket has lost since included. */
export function readCheckins(eventId: string): CheckinRecord[] {
  return loadCheckins(eventId);
}

/** The address of each ticket whose code changed since it was minted, by `ticketKey`. */
export type OwnersNow = ReadonlyMap<string, string>;

/** The records that say somebody with the ticket's present code is in. */
export function countedCheckins(eventId: string, owners: OwnersNow): CheckinRecord[] {
  return loadCheckins(eventId).filter((r) => letInUnder(r, owners.get(ticketKey(r))));
}

/** Whether a ticket has been let in under the code `owner` holds. Throws when that cannot be read. */
export function isLetIn(eventId: string, seriesId: string, edition: number, owner: string): boolean {
  const key = ticketKey({ seriesId, edition });
  return loadCheckins(eventId).some((r) => ticketKey(r) === key && letInUnder(r, owner));
}

/** `isLetIn` for many tickets of one event, over one walk of its check-ins. Throws when they cannot be read. */
export function letInOf(eventId: string): (seriesId: string, edition: number, owner: string) => boolean {
  const byTicket = new Map<string, CheckinRecord[]>();
  for (const r of loadCheckins(eventId)) byTicket.set(ticketKey(r), [...(byTicket.get(ticketKey(r)) ?? []), r]);
  return (seriesId, edition, owner) => !!byTicket.get(ticketKey({ seriesId, edition }))?.some((r) => letInUnder(r, owner));
}

const OWNER_RE = /^0x[0-9a-f]{40}$/i;

/** An owner that is not an address is dropped, not the admission it came with. */
function withCleanOwner(r: CheckinRecord): CheckinRecord {
  const { owner, ...rest } = r;
  return typeof owner === "string" && OWNER_RE.test(owner) ? { ...rest, owner: owner.toLowerCase() } : rest;
}

function isValidRecord(r: unknown): r is CheckinRecord {
  if (!r || typeof r !== "object") return false;
  const rec = r as Record<string, unknown>;
  return (
    typeof rec.seriesId === "string" && rec.seriesId.length > 0 && rec.seriesId.length <= 128 &&
    typeof rec.edition === "number" && Number.isInteger(rec.edition) && rec.edition >= 1 &&
    typeof rec.at === "string" && rec.at.length <= 40 &&
    typeof rec.deviceId === "string" && rec.deviceId.length > 0 && rec.deviceId.length <= 64 &&
    (rec.method === "scan" || rec.method === "manual") &&
    (rec.claimId === undefined || (typeof rec.claimId === "string" && rec.claimId.length > 0 && rec.claimId.length <= 64))
  );
}

export type ClaimResult =
  | { status: "admitted"; record: CheckinRecord }
  | { status: "already-in"; record: CheckinRecord };

/**
 * Admit a ticket, or report who already holds it. FIRST CLAIM ANYWHERE WINS.
 *
 * Synchronous from the read to the write on purpose: with no `await` between
 * them, two claims for one ticket cannot interleave on this single-process
 * server, so exactly one is admitted. The record is persisted before this
 * returns (`commitCheckins` throws on failure, and the caller answers 503):
 * an admission a restart could forget is one the door must not act on.
 *
 * A claim carrying the claimId AND device of the record that holds the ticket is
 * that same attempt retrying, and is told "admitted" again - never refused as a
 * duplicate of itself.
 *
 * `ownerNow`: the ticket's address when its code has changed. Whoever got in on the old code
 * does not keep the new holder out.
 */
export function claimCheckin(eventId: string, claim: CheckinRecord, ownerNow?: string): ClaimResult {
  if (!isValidRecord(claim) || !claim.claimId) throw new Error("invalid check-in claim");
  const record = withCleanOwner(claim);
  const existing = loadCheckins(eventId);
  const holder = existing.find((r) => ticketKey(r) === ticketKey(record) && letInUnder(r, ownerNow));
  if (holder) {
    // The device must match too: claimIds reach every scanner on the pass (in
    // the pack and in "already in" answers), so on its own one is replayable.
    return holder.claimId === record.claimId && holder.deviceId === record.deviceId
      ? { status: "admitted", record: holder }
      : { status: "already-in", record: holder };
  }
  commitCheckins(eventId, [...existing, record]);
  return { status: "admitted", record };
}

/**
 * Merge incoming device records into the event's set (union; earliest record
 * per (ticket, device, code) wins: one phone can admit the old holder with no signal and the
 * new one later). Returns the records that count, plus tickets with such records from more
 * than one device. The rest stay on disk: they say who got in on a code since replaced.
 */
export function mergeCheckins(
  eventId: string,
  incoming: CheckinRecord[],
  owners: OwnersNow = new Map(),
): { checkins: CheckinRecord[]; conflicts: CheckinConflict[] } {
  const existing = loadCheckins(eventId);
  const byTicketAndDevice = new Map<string, CheckinRecord>();
  for (const r of [...existing, ...incoming.filter(isValidRecord).map(withCleanOwner)]) {
    const key = `${ticketKey(r)}\0${r.deviceId}\0${r.owner ?? ""}`;
    const prev = byTicketAndDevice.get(key);
    if (!prev || r.at < prev.at) byTicketAndDevice.set(key, r);
  }

  const merged = [...byTicketAndDevice.values()].sort((a, b) => a.at.localeCompare(b.at));
  commitCheckins(eventId, merged);
  const counted = countedCheckins(eventId, owners);

  const byTicket = new Map<string, CheckinRecord[]>();
  for (const r of counted) {
    const key = ticketKey(r);
    byTicket.set(key, [...(byTicket.get(key) ?? []), r]);
  }
  const conflicts: CheckinConflict[] = [];
  for (const records of byTicket.values()) {
    if (new Set(records.map((r) => r.deviceId)).size > 1) {
      conflicts.push({ seriesId: records[0].seriesId, edition: records[0].edition, records });
    }
  }
  return { checkins: counted, conflicts };
}
