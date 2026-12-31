/**
 * Who may publish an event's page, and whose key owns its feed (#614, #679).
 *
 * Only the event's creator, and the feed belongs to the key the event is read
 * under now (`eventKeys`, #186): the content-feed signer pinned at create (#676)
 * until the organiser removes a passkey, then the key ring's - never a value from
 * the request. Pinned alone, a page could never move off the removed passkey's
 * key: the browser signs with the ring's and refuses any other (Fable 12-07 F2).
 * The page deploy had no creator check at all, so any signed-in account could
 * advance an event's platform-owned page feed (#679); with the page feed now the
 * organiser's own, the platform key never decides what a name following it shows.
 *
 * Pure, with the record read injected, so the rule is tested rather than trusted.
 */

import type { Hex0x } from "@woco/shared";
import {
  feedSignerRecordHealth,
  getRecordedFeedSigner,
  type FeedSignerRecord,
} from "./feed-signer-record.js";
import { eventKeys, type EventKeys } from "../keyring/event-keys.js";
import { eventRefusal } from "../takedown/gate.js";

export type PageDeployGate =
  | { ok: true; signer: Hex0x }
  | { ok: false; status: 403 | 404 | 410 | 503; error: string; code?: string };

export interface PageDeployGateDeps {
  getRecord: (eventId: string) => FeedSignerRecord | null;
  storeHealthy: () => boolean;
  keysOf: (eventId: string) => Promise<EventKeys>;
}

const defaultDeps: PageDeployGateDeps = {
  getRecord: getRecordedFeedSigner,
  storeHealthy: () => feedSignerRecordHealth().ok,
  keysOf: eventKeys,
};

const KEYS_UNREAD = "Event pages can't be published right now - please try again shortly";

export async function eventPageDeployGate(
  eventId: string,
  parentAddress: string,
  deps: PageDeployGateDeps = defaultDeps,
): Promise<PageDeployGate> {
  const removed = eventRefusal(eventId);
  if (removed) return { ok: false, status: removed.status, error: removed.body.error, code: removed.body.code };
  const record = deps.getRecord(eventId);
  if (!record) {
    // A record we could not read is not "no such event": the organiser would be
    // told to recreate an event that is fine.
    if (!deps.storeHealthy()) {
      return { ok: false, status: 503, error: KEYS_UNREAD };
    }
    // Events created before the record existed have no organiser key on file,
    // and the platform no longer publishes a page feed of its own (#614).
    return {
      ok: false,
      status: 404,
      error: "This event can't have an event page yet - create the event again, then publish its page",
    };
  }
  if (record.creatorAddress !== parentAddress.toLowerCase()) {
    return { ok: false, status: 403, error: "Only the event's creator can publish its page" };
  }
  // The event's feed and its page's follow the same key. An unread ring is never
  // the pinned signer: a removed passkey may hold that one (fail closed, as reads).
  let keys: EventKeys;
  try {
    keys = await deps.keysOf(eventId);
  } catch {
    return { ok: false, status: 503, error: KEYS_UNREAD };
  }
  if (keys.kind === "ring") return { ok: true, signer: keys.feedSigner.toLowerCase() as Hex0x };
  if (keys.kind === "record") return { ok: true, signer: record.signer };
  return { ok: false, status: 503, error: KEYS_UNREAD };
}
