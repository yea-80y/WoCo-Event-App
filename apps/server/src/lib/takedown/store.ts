/**
 * What WoCo has taken down: events, websites, accounts and single stored files.
 *
 *   .data/takedowns/{kind}-{sha256(kind:id)}.json           - down now, one file per thing
 *   .data/takedowns/restored/{the same}-{ms}.json           - put back: the record, for an appeal
 *
 * A takedown stops WoCo showing, selling and serving something. It deletes nothing: Swarm is not
 * ours, and some removed content has to be kept for a year. So a row holds pointers and who
 * decided what, never a copy of the content - enough of them (`about`) to find again what was judged,
 * because its maker can still edit it.
 *
 * MUST SURVIVE RESTARTS: a lost row puts something illegal back up with nobody knowing. The file
 * name alone says what is down, so a file that will not parse still counts as down and is never
 * overwritten. That is also why a restored row leaves the folder: damaged there, it would take the
 * thing down again. A folder that cannot be listed answers "unknown", and whatever would show or
 * sell refuses until it is repaired. A MISSING folder reads as nothing down (it is what a new
 * server looks like), so after restoring `.data` from a backup compare `/api/health`
 * `takedowns.down` with what it was.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ContentVerdict } from "@woco/shared";
import { makeStoreDir, writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "takedowns");
const RESTORED_DIR = join(DIR, "restored");
const TAG = "takedowns";
const FILE_RE = /^(event|site|account|ref)-[0-9a-f]{64}\.json$/;

/** `ref` is one stored file, a picture usually, by its Swarm address. */
export const TAKEDOWN_KINDS = ["event", "site", "account", "ref"] as const;
export type TakedownKind = (typeof TAKEDOWN_KINDS)[number];

/** A follow-up step still failing after this long is an alarm. */
export const STEP_ALARM_MS = 10 * 60_000;

export interface TakedownStep {
  done: boolean;
  /** When it last ran, or was asked for. */
  at: string;
  error?: string;
}

export interface TakedownRow {
  v: 1;
  kind: TakedownKind;
  id: string;
  /** A `REPORT_REASONS` id. */
  reason: string;
  note?: string;
  /** The report it answers, when there is one. */
  report?: string;
  /** What later presses said it was for, where that differs: the first decision stands, and a worse one is not lost. */
  also?: Array<{ reason: string; report?: string }>;
  by: string;
  at: string;
  /** Swarm addresses our gateway must not serve while this row stands. */
  refs: string[];
  /** An account's events, from the index this server keeps: some have no other record here of who made them. */
  events?: string[];
  about?: TakedownAbout;
  /** Expiring the payment pages already open. Only an event or an account sells. */
  sessions?: TakedownStep;
}

/** For whoever has to find it later. Nothing is decided from it. */
export interface TakedownAbout {
  owner?: string;
  /** The key its feed is signed with: every version of an event stays readable under it. */
  feedSigner?: string;
  /** Its pictures that were left up. */
  picturesLeft?: string[];
}

export interface RestoredRow extends TakedownRow {
  restoredAt: string;
  restoredBy: string;
  restoreNote: string;
}

const rows = new Map<string, TakedownRow>();
/** Names of files that did not parse. Down, by their name alone. */
const unreadable = new Set<string>();
const denied = new Set<string>();
/** Events of the accounts that are down. */
const accountEvents = new Set<string>();
let dirUnreadable = false;
let loaded = false;

const REF_RE = /^[0-9a-f]{64}$/;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
/** The server's `isSafeIdParam`: event and site ids alike. */
const ID_RE = /^[0-9a-zA-Z_-]{8,100}$/;

/** The one spelling a thing is filed under, or null when `id` names nothing of that kind. */
export function canonicalId(kind: TakedownKind, id: string): string | null {
  const raw = id.trim();
  if (kind === "event" || kind === "site") return ID_RE.test(raw) ? raw : null;
  const low = raw.toLowerCase();
  if (kind === "account") return ADDRESS_RE.test(low) ? low : null;
  const ref = low.replace(/^0x/, "");
  return REF_RE.test(ref) ? ref : null;
}

const nameOf = (kind: TakedownKind, id: string): string =>
  `${kind}-${createHash("sha256").update(`${kind}:${id}`).digest("hex")}`;

const isDate = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));

function isRow(x: unknown, name: string): x is TakedownRow {
  const r = x as Partial<TakedownRow> | null;
  return (
    !!r && r.v === 1 && TAKEDOWN_KINDS.includes(r.kind as TakedownKind) && typeof r.id === "string" &&
    nameOf(r.kind as TakedownKind, r.id) === name && typeof r.reason === "string" && typeof r.by === "string" && isDate(r.at) &&
    Array.isArray(r.refs) && r.refs.every((h) => typeof h === "string" && REF_RE.test(h)) &&
    (r.also === undefined || (Array.isArray(r.also) && r.also.every((a) => typeof a?.reason === "string"))) &&
    (r.events === undefined || (Array.isArray(r.events) && r.events.every((e) => typeof e === "string" && ID_RE.test(e)))) &&
    (r.sessions === undefined || (typeof r.sessions?.done === "boolean" && isDate(r.sessions.at)))
  );
}

function rebuildIndexes(): void {
  denied.clear();
  accountEvents.clear();
  for (const r of rows.values()) {
    for (const h of r.refs) denied.add(h);
    for (const e of r.events ?? []) accountEvents.add(e);
  }
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  let names: string[];
  try {
    names = readdirSync(DIR).filter((n) => FILE_RE.test(n));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    dirUnreadable = true;
    console.error(`[takedowns] ${DIR} cannot be listed - events are neither shown nor sold until it is repaired:`, err);
    return;
  }
  for (const file of names) {
    const name = file.slice(0, -5);
    try {
      const r = JSON.parse(readFileSync(join(DIR, file), "utf-8")) as unknown;
      if (!isRow(r, name)) throw new Error("unrecognised shape");
      rows.set(name, r);
    } catch (err) {
      unreadable.add(name);
      console.error(`[takedowns] ${file} is unreadable: what it names stays down, and the file is left untouched:`, err instanceof Error ? err.message : err);
    }
  }
  rebuildIndexes();
}

/** On disk, folder entry included, before memory changes and before anyone is told it is down. */
function save(name: string, r: TakedownRow): boolean {
  if (!makeStoreDir(DIR, TAG) || !writeJsonAtomic(join(DIR, `${name}.json`), r, TAG, { strictDir: true })) return false;
  rows.set(name, r);
  rebuildIndexes();
  return true;
}

/** Is this one thing down? Not the whole question for an event: see `eventVerdict` (gate.ts). */
export function verdictOf(kind: TakedownKind, id: string): ContentVerdict {
  ensureLoaded();
  if (dirUnreadable) return "unknown";
  const canonical = canonicalId(kind, id);
  if (canonical === null) return "open";
  const name = nameOf(kind, canonical);
  return rows.has(name) || unreadable.has(name) || (kind === "ref" && denied.has(canonical)) ? "removed" : "open";
}

/** The folder itself cannot be read: nothing about anything is known. */
export function takedownsUnreadable(): boolean {
  ensureLoaded();
  return dirUnreadable;
}

/** Whether any account is down at all: while none is, an event needs no look at who made it. */
export function anyAccountDown(): boolean {
  ensureLoaded();
  for (const name of [...rows.keys(), ...unreadable]) if (name.startsWith("account-")) return true;
  return false;
}

/**
 * Whether an account that is down made this event, for one with no record of its own of who made it.
 * `unknown`: an account's file cannot be read, so which events are its own is not known.
 */
export function accountEventVerdict(eventId: string): ContentVerdict {
  ensureLoaded();
  if (dirUnreadable) return "unknown";
  if (accountEvents.has(eventId)) return "removed";
  return [...unreadable].some((name) => name.startsWith("account-")) ? "unknown" : "open";
}

/** Every Swarm address a live row denies. */
export function deniedRefs(): string[] {
  ensureLoaded();
  return [...denied];
}

export function isRefDenied(ref: string): boolean {
  ensureLoaded();
  return denied.has(ref.toLowerCase().replace(/^0x/, ""));
}

export function getTakedown(kind: TakedownKind, id: string): TakedownRow | null {
  ensureLoaded();
  const canonical = canonicalId(kind, id);
  const r = canonical === null ? undefined : rows.get(nameOf(kind, canonical));
  return r ? structuredClone(r) : null;
}

/** Newest first. */
export function listTakedowns(): TakedownRow[] {
  ensureLoaded();
  return [...rows.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((r) => structuredClone(r));
}

export interface TakedownInput {
  kind: TakedownKind;
  id: string;
  reason: string;
  by: string;
  note?: string;
  report?: string;
  refs?: string[];
  events?: string[];
  about?: TakedownAbout;
}

/** `unreadable`: this one's own file, so it is down already. `folder`: nothing can be said or taken down. */
export type RecordResult =
  | { ok: true; created: boolean; row: TakedownRow }
  | { ok: false; why: "bad-id" | "unreadable" | "folder" | "not-saved" };

/**
 * Take something down. A second call keeps who decided it and why, and only adds the addresses, events
 * and reasons the first did not know: a repeat repairs, it never rewrites the decision.
 */
export function recordTakedown(input: TakedownInput, now = Date.now()): RecordResult {
  ensureLoaded();
  const id = canonicalId(input.kind, input.id);
  if (id === null) return { ok: false, why: "bad-id" };
  const name = nameOf(input.kind, id);
  if (dirUnreadable) return { ok: false, why: "folder" };
  if (unreadable.has(name)) return { ok: false, why: "unreadable" };
  const wanted = [...(input.kind === "ref" ? [id] : []), ...(input.refs ?? []).map((h) => canonicalId("ref", h)).filter((h): h is string => h !== null)];
  const existing = rows.get(name);
  const refs = [...new Set([...(existing?.refs ?? []), ...wanted])].sort();
  const mine = input.kind === "account" ? (input.events ?? []).filter((e) => typeof e === "string" && canonicalId("event", e) === e) : [];
  const events = [...new Set([...(existing?.events ?? []), ...mine])].sort();
  // What an earlier press found stands, and what it left up stays named until a later one takes it.
  const { picturesLeft: _, ...found } = { ...input.about, ...existing?.about };
  const left = [...new Set([...(existing?.about?.picturesLeft ?? []), ...(input.about?.picturesLeft ?? [])])].filter((h) => !refs.includes(h));
  const about: TakedownAbout = { ...found, ...(left.length > 0 ? { picturesLeft: left } : {}) };
  if (existing) {
    const { about: _before, ...kept } = existing;
    const said = { reason: input.reason, ...(input.report ? { report: input.report } : {}) };
    const known = [{ reason: existing.reason, report: existing.report }, ...(existing.also ?? [])].some((a) => a.reason === said.reason && (!said.report || a.report === said.report));
    const grown: TakedownRow = { ...kept, ...(known ? {} : { also: [...(existing.also ?? []), said] }), refs, ...(events.length > 0 ? { events } : {}), ...(Object.keys(about).length > 0 ? { about } : {}) };
    if (isDeepStrictEqual(grown, existing)) return { ok: true, created: false, row: structuredClone(existing) };
    return save(name, grown) ? { ok: true, created: false, row: structuredClone(grown) } : { ok: false, why: "not-saved" };
  }
  const at = new Date(now).toISOString();
  const row: TakedownRow = {
    v: 1,
    kind: input.kind,
    id,
    reason: input.reason,
    ...(input.note ? { note: input.note } : {}),
    ...(input.report ? { report: input.report } : {}),
    by: input.by,
    at,
    refs,
    ...(events.length > 0 ? { events } : {}),
    ...(Object.keys(about).length > 0 ? { about } : {}),
    ...(input.kind === "event" || input.kind === "account" ? { sessions: { done: false, at } } : {}),
  };
  return save(name, row) ? { ok: true, created: true, row: structuredClone(row) } : { ok: false, why: "not-saved" };
}

/** How the payment pages went. Kept on the row, so a restart in between carries on. */
export function recordSessionsStep(kind: TakedownKind, id: string, step: TakedownStep): boolean {
  ensureLoaded();
  const canonical = canonicalId(kind, id);
  const name = canonical === null ? "" : nameOf(kind, canonical);
  const r = rows.get(name);
  // Not done keeps the time it was first asked for: the alarm counts from there.
  return !!r?.sessions && save(name, { ...r, sessions: step.done ? step : { ...step, at: r.sessions.at } });
}

export type RestoreResult =
  | { ok: true; row: RestoredRow; freedRefs: string[]; refsUncertain: boolean }
  | { ok: false; why: "not-down" | "unreadable" | "folder" | "not-saved" };

/**
 * Put it back. The record is written under `restored/` first and the live file removed after: a
 * crash between the two leaves the thing down, and pressing again finishes it.
 *
 * `freedRefs` are the addresses no other row still denies. `refsUncertain`: another row cannot be
 * read, so whether it needs one of them is not known and none are freed.
 */
export function restoreTakedown(kind: TakedownKind, id: string, by: string, note: string, now = Date.now()): RestoreResult {
  ensureLoaded();
  const canonical = canonicalId(kind, id);
  const name = canonical === null ? "" : nameOf(kind, canonical);
  if (dirUnreadable) return { ok: false, why: "folder" };
  if (unreadable.has(name)) return { ok: false, why: "unreadable" };
  const live = rows.get(name);
  if (!live) return { ok: false, why: "not-down" };
  const restored: RestoredRow = { ...live, restoredAt: new Date(now).toISOString(), restoredBy: by, restoreNote: note };
  if (!makeStoreDir(RESTORED_DIR, TAG) || !writeJsonAtomic(join(RESTORED_DIR, `${name}-${now}.json`), restored, TAG, { strictDir: true })) {
    return { ok: false, why: "not-saved" };
  }
  try {
    rmSync(join(DIR, `${name}.json`));
  } catch (err) {
    console.error(`[takedowns] ${name} could not be removed, so it is still down:`, err);
    return { ok: false, why: "not-saved" };
  }
  // Best effort: lost in a power cut, the old file comes back and the thing is down again, never the reverse.
  makeStoreDir(DIR, TAG);
  rows.delete(name);
  rebuildIndexes();
  const refsUncertain = unreadable.size > 0;
  return { ok: true, row: restored, freedRefs: refsUncertain ? [] : live.refs.filter((h) => !denied.has(h)), refsUncertain };
}

/** Rows whose payment pages are still to be expired. */
export function unfinishedTakedowns(): TakedownRow[] {
  return listTakedowns().filter((r) => r.sessions && !r.sessions.done);
}

/** Public, so counts only: what was taken down, and why, is nobody else's business. */
export function takedownsHealth(now = Date.now()) {
  ensureLoaded();
  const unfinished = [...rows.values()].filter((r) => r.sessions && !r.sessions.done && now - Date.parse(r.sessions.at) >= STEP_ALARM_MS).length;
  return {
    ok: !dirUnreadable && unreadable.size === 0 && unfinished === 0,
    down: rows.size + unreadable.size,
    unfinished,
    unreadable: dirUnreadable ? ("all" as const) : unreadable.size,
  };
}

/** Tests only: read the folder again as a restart would. */
export function _reloadForTest(): void {
  rows.clear();
  unreadable.clear();
  rebuildIndexes();
  dirUnreadable = false;
  loaded = false;
}
