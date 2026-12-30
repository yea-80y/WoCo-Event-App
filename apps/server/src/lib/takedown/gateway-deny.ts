/**
 * Our gateway's "never show" list, kept in step with the takedowns here.
 *
 * Taking an address off the gateway's list of what it may serve does not hold: a republish, a
 * re-upload or the gateway itself lists it again. So the gateway keeps a second list that wins
 * over the first, and this sends it.
 *
 * ADDS ONLY. An address the gateway refuses and nothing here denies is reported, never released:
 * it is either an undo that did not reach the gateway, or a takedown record lost from `.data` -
 * and releasing it would put the second kind back up. An operator decides (`/api/ops/takedowns`).
 */

import { PROXY_URL, UPLOAD_SECRET } from "../../config/swarm.js";
import { readCappedJson } from "../http/read-capped.js";
import { deniedRefs } from "./store.js";

const ALARM_MS = 10 * 60_000;
/** Long enough for somebody to see it, and it clears by itself: the list is whole again within minutes. */
const SET_ASIDE_ALARM_MS = 24 * 60 * 60_000;
const LIST_MAX_BYTES = 8 * 1024 * 1024;
/** 67 bytes each, and the gateway takes a body of 100 KB. */
const PER_CALL = 1_000;

export interface DenyGateway {
  /** `setAside`: the gateway could not read its copy when it started, and this is what it renamed it to. */
  list(): Promise<{ refs: Set<string>; setAside: string | null }>;
  add(refs: string[]): Promise<void>;
  remove(ref: string): Promise<void>;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  if (!UPLOAD_SECRET) throw new Error("UPLOAD_SECRET is not set but PROXY_URL is");
  const resp = await fetch(`${PROXY_URL}${path}`, {
    ...init,
    headers: { "x-upload-secret": UPLOAD_SECRET, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`gateway deny list responded ${resp.status}`);
  return resp;
}

/** null = no gateway configured (local dev). */
const live: DenyGateway | null = !PROXY_URL ? null : {
  async list() {
    const { hashes, setAside } = await readCappedJson<{ hashes?: unknown; setAside?: unknown }>(await call("/admin/never-show"), LIST_MAX_BYTES, "gateway deny list");
    if (!Array.isArray(hashes)) throw new Error("gateway deny list: no hashes array");
    return {
      refs: new Set(hashes.filter((h): h is string => typeof h === "string").map((h) => h.toLowerCase())),
      setAside: typeof setAside === "string" ? setAside : null,
    };
  },
  async add(refs) {
    await call("/admin/never-show", { method: "POST", body: JSON.stringify({ hashes: refs }) });
  },
  async remove(ref) {
    await call(`/admin/never-show/${ref}`, { method: "DELETE" });
  },
};

let failingSince: number | null = null;
let lastError: string | null = null;
let lastOkAt: number | null = null;
/** Refused by the gateway, denied by nothing here. */
let extra: string[] = [];
/** When the gateway found its own copy unreadable, and which copy that was. */
let setAsideSeen: { name: string; at: number } | null = null;
/** What it held after the last good sync. One of ours gone since means it lost its list. */
let held = new Set<string>();
let lostAt: number | null = null;

/** Send what the gateway lacks. Never throws: the outcome is on `/api/health`. */
export async function syncDenied(gateway: DenyGateway | null = live, now = Date.now()): Promise<boolean> {
  if (!gateway) return true;
  try {
    const { refs: theirs, setAside } = await gateway.list();
    const ours = deniedRefs();
    const missing = ours.filter((h) => !theirs.has(h));
    const lost = missing.filter((h) => held.has(h)).length;
    if (lost > 0) {
      lostAt = now;
      console.error(`[takedowns] ALARM: the gateway no longer had ${lost} address(es) it was given, and served them until now. Sent again.`);
    }
    for (let i = 0; i < missing.length; i += PER_CALL) await gateway.add(missing.slice(i, i + PER_CALL));
    if (setAside && setAsideSeen?.name !== setAside) {
      setAsideSeen = { name: setAside, at: now };
      console.error(`[takedowns] ALARM: the gateway could not read its never-show list and served everything on it until now. ${missing.length} address(es) sent again; its old copy is ${setAside}`);
    }
    held = new Set([...theirs, ...missing]);
    const known = new Set(ours);
    extra = [...theirs].filter((h) => !known.has(h));
    failingSince = null;
    lastError = null;
    lastOkAt = now;
    return true;
  } catch (err) {
    failingSince ??= now;
    lastError = err instanceof Error ? err.message : String(err);
    console.error("[takedowns] the gateway's never-show list was not updated:", lastError);
    return false;
  }
}

/** Let the gateway serve these again. Refuses any a takedown still needs. Returns those released. */
export async function releaseDenied(refs: string[], gateway: DenyGateway | null = live): Promise<string[]> {
  if (!gateway) return refs;
  const needed = new Set(deniedRefs());
  const done: string[] = [];
  for (const ref of refs.filter((h) => !needed.has(h))) {
    try {
      await gateway.remove(ref);
      done.push(ref);
      held.delete(ref);
      extra = extra.filter((h) => h !== ref);
    } catch (err) {
      // Found again by the next sync, as an extra: red until somebody releases it.
      console.error(`[takedowns] ${ref} is still refused by the gateway:`, err instanceof Error ? err.message : err);
    }
  }
  return done;
}

export function gatewayExtras(): string[] {
  return [...extra];
}

/** Counts only: the endpoint is public. */
export function gatewayDenyHealth(now = Date.now()) {
  const failing = failingSince !== null && now - failingSince >= ALARM_MS;
  const lately = (at: number | null | undefined): boolean => typeof at === "number" && now - at < SET_ASIDE_ALARM_MS;
  const lostItsList = lately(setAsideSeen?.at) || lately(lostAt);
  return {
    ok: !failing && extra.length === 0 && !lostItsList,
    lastOkAt: lastOkAt === null ? null : new Date(lastOkAt).toISOString(),
    failing,
    extra: extra.length,
    lostItsList,
  };
}

/** While the last try failed, so an outage is made up within a minute of ending. */
export function denySyncDue(): boolean {
  return failingSince !== null;
}

export function _resetGatewayDenyForTest(): void {
  failingSince = null;
  lastError = null;
  lastOkAt = null;
  extra = [];
  setAsideSeen = null;
  held = new Set();
  lostAt = null;
}
