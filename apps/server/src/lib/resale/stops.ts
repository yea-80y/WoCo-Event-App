/**
 * Events whose resale has stopped for good, whatever their settings or dates say later.
 *
 *   .data/resale-stops/{eventId}.{id}.json - one per event, fsynced.
 *
 * Made when the organiser presses "Stop resale now", and before a door phone is given the list it may
 * work from with no signal (door-list.ts): such a phone would let the seller of a ticket sold after
 * that in, and nothing can reach it. So there is no way back, and a new door pass changes nothing.
 *
 * MUST SURVIVE RESTARTS: with one lost, resale could open again while that phone is out there. A file
 * that will not parse is never overwritten; its event takes no new listing and no new resale buyer,
 * its door phones ask the server for every ticket, and `/api/health` `resaleStops` alarms.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";
import { Damage, loadScoped, scopedName } from "../util/scoped-files.js";

const DIR = join(process.cwd(), ".data", "resale-stops");
const TAG = "resale-stops";

interface ResaleStop {
  v: 1;
  id: string;
  eventId: string;
  at: string;
  /** "door": a door phone was about to get its last list. */
  by: "organiser" | "door";
}

const rows = new Map<string, ResaleStop>();
const stopped = new Set<string>();
const damage = new Damage();
let loaded = false;

function isStop(x: unknown, id: string): x is ResaleStop {
  const s = x as Partial<ResaleStop> | null;
  return !!s && s.v === 1 && s.id === id && typeof s.eventId === "string" && !Number.isNaN(Date.parse(s.at ?? "")) && (s.by === "organiser" || s.by === "door");
}

const aboutOf = (s: Pick<ResaleStop, "eventId">) => ({ eventId: s.eventId });

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  loadScoped({ dir: DIR, tag: TAG, rows, damage, read: (x, id) => (isStop(x, id) ? x : null), aboutOf });
  for (const s of rows.values()) stopped.add(s.eventId);
}

/** Null = not known: nobody new may sell or buy, and no door phone may work alone. */
export function resaleStopped(eventId: string): boolean | null {
  ensureLoaded();
  if (stopped.has(eventId)) return true;
  return damage.touches({ eventId }) ? null : false;
}

/** Stop it. False = it did not reach disk, and resale goes on. */
export function stopResale(eventId: string, by: ResaleStop["by"], now = Date.now()): boolean {
  ensureLoaded();
  if (stopped.has(eventId)) return true;
  const s: ResaleStop = { v: 1, id: randomUUID(), eventId, at: new Date(now).toISOString(), by };
  const name = scopedName(s.id, aboutOf(s));
  if (name === null || !writeJsonAtomic(join(DIR, name), s, TAG)) return false;
  rows.set(s.id, s);
  stopped.add(eventId);
  return true;
}

export function resaleStopsHealth() {
  ensureLoaded();
  return { ok: !damage.touches(), stopped: stopped.size, unreadable: damage.files, dirUnreadable: damage.dir };
}

/** Tests only: forget memory, as a restart would. */
export function __restartForTests(): void {
  rows.clear();
  stopped.clear();
  damage.clear();
  loaded = false;
}
