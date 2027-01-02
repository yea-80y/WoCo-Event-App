/**
 * Finished websites on their way from one person to another (`packages/shared/src/site/sent-site.ts`).
 *
 *   .data/no-backup/sent-sites/{id}/sent.json   who sent it and when
 *   .data/no-backup/sent-sites/{id}/{n}.json    one sealed piece: 0 the design, 1 and up its photos
 *
 * Every piece is sealed in the sender's browser under a key this server never sees. Losing them
 * stops links that were sent and nothing else, so they are written without waiting for the disk.
 * One that came with a request for help (`lib/help`) has no account behind it: nobody can read it
 * until the request arrives, and then only with the key that goes to our own inbox.
 * They stay out of the backup: what has run out is then gone everywhere. A file that cannot be read
 * is never written over, and its link says it has run out.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isSentPiece, SEALED_EXTRA_BYTES, SENT_SITE_DAYS, SENT_SITE_ID_RE, SENT_SITE_LIMITS } from "@woco/shared/site/sent-site";
import { writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "no-backup", "sent-sites");
const TAG = "sent-sites";
const DAY = 24 * 60 * 60_000;
export const SENT_KEPT_MS = SENT_SITE_DAYS * DAY;
/** One not finished by then never will be. */
export const SENT_UNFINISHED_MS = DAY;
/** The request goes straight after the website. Short, because anybody can start one. */
export const HELP_UNASKED_MS = 2 * 60 * 60_000;

/** Sealed bytes as base64, which is what the disk holds. */
const asStored = (bytes: number): number => Math.ceil(bytes / 3) * 4;
export const PIECE_MAX_CHARS = asStored(SENT_SITE_LIMITS.photoBytes + SEALED_EXTRA_BYTES);
const SITE_MAX = asStored(SENT_SITE_LIMITS.bytes);
/** Who sent the ones that came with a request for help: no account address looks like this. */
export const ASKED_FOR_HELP = "help";
/** Of one account, and of everybody who asked for help together. */
const EACH = { sites: 20, bytes: asStored(200 * 1024 * 1024) };
const HELP = { sites: 100, bytes: asStored(500 * 1024 * 1024) };
/** Of everybody: the disk also holds the sales. */
const ALL_BYTES = asStored(2 * 1024 * 1024 * 1024);

interface Row {
  owner: string;
  createdAt: number;
  /** Opens one that came with a request for help. */
  key?: string;
  /** Piece -> its size as stored. */
  pieces: Map<number, number>;
}

const rows = new Map<string, Row>();
let unreadable = 0;
let dirUnreadable = false;
let loaded = false;

const folder = (id: string): string => join(DIR, id);
const sizeOf = (r: Row): number => [...r.pieces.values()].reduce((a, b) => a + b, 0);
/** The design goes last: with it there, all of it is. */
const finished = (r: Row): boolean => r.pieces.has(0);
/** Somebody can open it. */
const there = (r: Row): boolean => finished(r) && (r.owner !== ASKED_FOR_HELP || r.key !== undefined);
const over = (r: Row, now: number): boolean => now - r.createdAt >= (there(r) ? SENT_KEPT_MS : r.owner === ASKED_FOR_HELP ? HELP_UNASKED_MS : SENT_UNFINISHED_MS);

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  if (!existsSync(DIR)) return;
  let ids: string[];
  try {
    ids = readdirSync(DIR).filter((n) => SENT_SITE_ID_RE.test(n));
  } catch (err) {
    dirUnreadable = true;
    console.error(`[${TAG}] ${DIR} cannot be listed - no website can be sent or opened until it is restored:`, err);
    return;
  }
  for (const id of ids) {
    try {
      const said = JSON.parse(readFileSync(join(folder(id), "sent.json"), "utf-8")) as { v?: unknown; owner?: unknown; createdAt?: unknown; key?: unknown };
      if (said.v !== 1 || typeof said.owner !== "string" || typeof said.createdAt !== "number" || (said.key !== undefined && typeof said.key !== "string")) throw new Error("unrecognised shape");
      const pieces = new Map<number, number>();
      for (const name of readdirSync(folder(id))) {
        const n = /^(\d{1,3})\.json$/.exec(name);
        if (n && isSentPiece(Number(n[1]))) pieces.set(Number(n[1]), statSync(join(folder(id), name)).size);
      }
      rows.set(id, { owner: said.owner, createdAt: said.createdAt, pieces, ...(said.key !== undefined ? { key: said.key } : {}) });
    } catch (err) {
      unreadable++;
      console.error(`[${TAG}] ${id} is unreadable and left untouched:`, err instanceof Error ? err.message : err);
    }
  }
}

/** Some of it is here. */
export function isStarted(id: string): boolean {
  ensureLoaded();
  return rows.has(id);
}

export type PutPiece = "ok" | "exists" | "not-yours" | "finished" | "too-many" | "too-big" | "full" | "not-saved";

export function putPiece(id: string, n: number, box: string, owner: string, now = Date.now()): PutPiece {
  ensureLoaded();
  if (dirUnreadable) return "not-saved";
  let row = rows.get(id);
  if (row && row.owner !== owner) return "not-yours";
  if (row && over(row, now)) return "finished";
  if (row?.pieces.has(n)) return "exists";
  if (row && finished(row)) return "finished";

  // What has run out does not stand in the way of a new one.
  if (!row) sweepSent(now);
  const all = [...rows.values()];
  const own = all.filter((r) => r.owner === owner);
  const most = owner === ASKED_FOR_HELP ? HELP : EACH;
  if (!row && own.length >= most.sites) return "too-many";
  if ((row ? sizeOf(row) : 0) + box.length > SITE_MAX) return "too-big";
  const total = (list: Row[]): number => list.reduce((a, r) => a + sizeOf(r), 0);
  if (total(own) + box.length > most.bytes) return "too-many";
  if (total(all) + box.length > ALL_BYTES) return "full";

  if (!row) {
    // A folder no row stands for was there when the server started and could not be read.
    if (existsSync(folder(id))) return "not-saved";
    if (!writeJsonAtomic(join(folder(id), "sent.json"), { v: 1, owner, createdAt: now }, TAG, { durable: false })) return "not-saved";
    row = { owner, createdAt: now, pieces: new Map() };
    rows.set(id, row);
  }
  if (!writeJsonAtomic(join(folder(id), `${n}.json`), { box }, TAG, { durable: false })) return "not-saved";
  row.pieces.set(n, box.length);
  return "ok";
}

/** The request it came with has arrived. Returns the key that opens it, the same one each time; null when it is not all here. */
export function takeForHelp(id: string, now = Date.now()): string | null {
  ensureLoaded();
  const row = rows.get(id);
  if (!row || row.owner !== ASKED_FOR_HELP || !finished(row) || over(row, now)) return null;
  if (row.key) return row.key;
  const key = randomBytes(16).toString("hex");
  if (!writeJsonAtomic(join(folder(id), "sent.json"), { v: 1, owner: row.owner, createdAt: row.createdAt, key }, TAG, { durable: false })) return null;
  row.key = key;
  return key;
}

const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export interface SentInfo { owner: string; until: number }

/** Null: never there, not finished, past its time, or only for whoever has its key. */
export function sentInfo(id: string, now = Date.now(), key = ""): SentInfo | null {
  ensureLoaded();
  const row = rows.get(id);
  if (!row || !there(row) || over(row, now)) return null;
  if (row.key !== undefined && !same(row.key, key)) return null;
  return { owner: row.owner, until: row.createdAt + SENT_KEPT_MS };
}

/** One piece as it is stored, `{"box":"…"}`, which goes out as it is. */
export function readPiece(id: string, n: number, now = Date.now(), key = ""): string | null {
  if (!sentInfo(id, now, key) || !rows.get(id)!.pieces.has(n)) return null;
  try {
    return readFileSync(join(folder(id), `${n}.json`), "utf-8");
  } catch (err) {
    console.error(`[${TAG}] a piece of ${id} could not be read:`, err instanceof Error ? err.message : err);
    return null;
  }
}

function drop(id: string): boolean {
  try {
    rmSync(folder(id), { recursive: true, force: true });
    rows.delete(id);
    return true;
  } catch (err) {
    console.error(`[${TAG}] ${id} could not be deleted:`, err instanceof Error ? err.message : err);
    return false;
  }
}

export type DropSent = "ok" | "missing" | "not-saved";
/** By whoever sent it, or (`owner` null) by an operator: the link then says it has run out. */
export function removeSent(id: string, owner: string | null): DropSent {
  ensureLoaded();
  const row = rows.get(id);
  if (!row || (owner !== null && row.owner !== owner)) return "missing";
  return drop(id) ? "ok" : "not-saved";
}

/** Returns how many went. */
export function sweepSent(now = Date.now()): number {
  ensureLoaded();
  return [...rows].filter(([id, r]) => over(r, now) && drop(id)).length;
}

/** Makes room for people who ask for help, when somebody has filled it. Returns how many went. */
export function clearHelp(olderThanMs: number, now = Date.now()): number {
  ensureLoaded();
  return [...rows].filter(([id, r]) => r.owner === ASKED_FOR_HELP && now - r.createdAt >= olderThanMs && drop(id)).length;
}

/** Red = the folder or one of them cannot be read, one is still here two days past its time, or the room, or the part of it for help, is four fifths gone. */
export function sentSitesHealth(now = Date.now()) {
  ensureLoaded();
  const bytes = [...rows.values()].reduce((a, r) => a + sizeOf(r), 0);
  const late = [...rows.values()].filter((r) => over(r, now - 2 * DAY)).length;
  const asked = [...rows.values()].filter((r) => r.owner === ASKED_FOR_HELP);
  const helpBytes = asked.reduce((a, r) => a + sizeOf(r), 0);
  const helpFull = asked.length >= HELP.sites * 0.8 || helpBytes >= HELP.bytes * 0.8;
  return {
    ok: !dirUnreadable && unreadable === 0 && late === 0 && bytes < ALL_BYTES * 0.8 && !helpFull,
    live: rows.size,
    megabytes: Math.round(bytes / 1024 / 1024),
    help: { live: asked.length, megabytes: Math.round(helpBytes / 1024 / 1024), full: helpFull },
    late,
    unreadable: dirUnreadable ? "all" : unreadable,
  };
}

/** Tests only: read the folder again as a restart would. */
export function _reloadSentForTest(): void {
  rows.clear();
  unreadable = 0;
  dirUnreadable = false;
  loaded = false;
}
