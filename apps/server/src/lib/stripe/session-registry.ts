/**
 * Stripe session registry — prevents duplicate processing of webhook events.
 *
 * Stripe retries failed webhooks; both the platform and connected-accounts
 * webhooks can also deliver the same checkout.session.completed for the same
 * payment. Without this guard, the second delivery would try to claim an
 * already-claimed ticket and trigger an erroneous auto-refund.
 *
 * In-memory Set backed by a JSON file so state survives restarts.
 *
 * A file that EXISTS but cannot be read is never overwritten, and no session is taken until it
 * is restored: reading it as empty would fulfil an old payment again on a late redelivery (a
 * second set of tickets), and the next sale would then write over the only copy. Stripe
 * redelivers what is refused meanwhile for up to 3 days.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";

const DATA_DIR = join(process.cwd(), ".data");
const REGISTRY_FILE = join(DATA_DIR, "consumed-stripe-sessions.json");

const consumed = new Set<string>();
let loaded = false;
let unreadable = false;

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  try {
    const arr = JSON.parse(readFileSync(REGISTRY_FILE, "utf-8")) as unknown;
    if (!Array.isArray(arr) || arr.some((id) => typeof id !== "string")) throw new Error("not a list of session ids");
    for (const id of arr as string[]) consumed.add(id);
    console.log(`[stripe-session-registry] Loaded ${consumed.size} consumed session IDs from disk`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // First run.
    unreadable = true;
    console.error(
      `[stripe-session-registry] ${REGISTRY_FILE} exists but cannot be read - it will NOT be overwritten; ` +
        "card sales are paused until it is restored and the server restarted:",
      err,
    );
  }
}

/** False while the file cannot be read: no payment may be taken or fulfilled. */
export function sessionRegistryReadable(): boolean {
  ensureLoaded();
  return !unreadable;
}

export function sessionRegistryHealth(): { ok: boolean; unreadable: boolean } {
  const ok = sessionRegistryReadable();
  return { ok, unreadable: !ok };
}

function persistToDisk(): void {
  writeJsonAtomic(REGISTRY_FILE, [...consumed], "stripe-session-registry");
}

/**
 * Atomically check and consume a Stripe session ID.
 * Returns true if this is the first time we've seen this session (proceed).
 * Returns false if we've already processed it (skip — duplicate delivery).
 * Throws while the file is unreadable: neither answer is known. Ask `sessionRegistryReadable` first.
 */
export function checkAndConsumeSession(sessionId: string): boolean {
  if (!sessionRegistryReadable()) throw new Error("consumed-session record is unreadable");
  if (consumed.has(sessionId)) {
    return false;
  }
  consumed.add(sessionId);
  persistToDisk();
  return true;
}
