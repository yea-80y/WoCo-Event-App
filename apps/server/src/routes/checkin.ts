/**
 * Door check-in API.
 *
 * Organiser-authed (session delegation, mounted under /api/events):
 *   POST /:id/door-pass/challenge  a nonce sealed to the account's order key (door-key.ts)
 *   POST /:id/door-pass       issue/rotate the event's door pass + register its door key,
 *                             with the order-key proof
 *   POST /:id/checkin-roster  store AES-GCM roster ciphertext (key never sent)
 *   GET  /:id/checkin-status  live counts for the dashboard
 *   POST /:id/resale/stop     stop resale for good, so a door phone can work with no signal
 *
 * Door-pass-authed via X-Door-Pass header (mounted under /api/checkin):
 *   GET  /:eventId/pack       offline verification pack for scanner devices
 *   GET  /:eventId/entries    later sales' sealed email + card name, after a cursor
 *   POST /:eventId/claim      admit one ticket - first claim anywhere wins (#641)
 *   POST /:eventId/sync       merge a device's check-ins, return full set
 *
 * Every scanner request also carries X-Scanner-Device. A "single" pass is bound
 * to the first device that loads its pack and refused on any other, because that
 * one device is allowed to admit offline; a "several" pass admits only through
 * /claim.
 *
 * The pack contains only public/derivable data (on-chain slot owners, claim
 * ledger hashes) plus the roster ciphertext — a leaked pass token exposes no
 * attendee plaintext without the roster key from the pass URL fragment.
 */

import { Hono, type Context } from "hono";
import {
  CHECKIN_PACK_VERSION,
  FEATURES,
  SCANNER_DEVICE_HEADER,
  SCANNER_OUTDATED_REASON,
  SCANNER_PACK_HEADER,
  SCANNER_TICKET_MOVED_REASON,
  SCANNER_WRONG_EVENT_REASON,
  type CheckinClaimRequest,
  type CheckinClaimResponse,
  type CheckinPack,
  type CheckinRecord,
  type CheckinSeries,
  type CheckinSyncRequest,
  type CheckinUploadAck,
  type DoorMode,
  type EncryptedRoster,
  type EventFeed,
  type EventResaleState,
  resaleStopsAt,
} from "@woco/shared";
import type { AppEnv } from "../types.js";
import { isTicketVoid, reissuedOwners, saleHolding } from "../lib/stripe/ticket-sales.js";
import { letInAtDoor } from "../lib/resale/door.js";
import { codeNow, liveDoorDeps } from "../lib/resale/door-live.js";
import { doorList } from "../lib/resale/door-list.js";
import { liveDoorListDeps } from "../lib/resale/door-list-live.js";
import { resellableKind } from "../lib/resale/eligible.js";
import { waitsFor } from "../lib/resale/opening.js";
import { resaleStopped, stopResale } from "../lib/resale/stops.js";
import { listingsReadable, openListingsOf } from "../lib/resale/store.js";
import { heldFor } from "../lib/event/reservation-store.js";
import { requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { getEvent, getEventForOwner, getEventBySigner } from "../lib/event/service.js";
import { eventKeys } from "../lib/keyring/event-keys.js";
import { getOnChainEventAt, getSlotDataAt } from "../lib/chain/event-contract.js";
import { onchainRegistryHealth, registrationContractFor, registrationSeatingFor } from "../lib/event/onchain-registry.js";
import { contractKey } from "../lib/chain/event-contract.js";
import { voidedSlots } from "../lib/stripe/ticket-sales.js";
import { pinnedSeatPlan } from "../lib/seating/seat-reads.js";
import { isSeatedAtDoor, packSeries, type PackSeriesDeps } from "../lib/checkin/pack-series.js";
import { readSlotStates } from "../lib/checkin/slot-state.js";
import {
  issueDoorPass,
  verifyDoorPass,
  storeRoster,
  readRoster,
  countedCheckins,
  mergeCheckins,
  ticketKey,
  claimCheckin,
  bindSinglePassDevice,
  doorPassIdUsed,
} from "../lib/checkin/store.js";
import { createDoorPassChallenge, redeemDoorPassChallenge } from "../lib/checkin/door-key.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { DoorEntriesUnreadableError, issueWithNewDoorEntries, readDoorEntriesPage } from "../lib/checkin/door-entries.js";
import { slotOwners } from "../lib/checkin/slot-owners.js";
import { eventSeries, ofEventSeries, rememberEventSeries } from "../lib/checkin/event-series.js";

const packSeriesDeps: PackSeriesDeps = {
  contractFor: registrationContractFor,
  seatingFor: registrationSeatingFor,
  nextSlot: async (contract, id) => {
    const ev = await getOnChainEventAt(contract, id);
    return ev ? Number(ev.nextSlot) : null;
  },
  slotStates: (contract, id, nextSlot, opts) => readSlotStates(contract, id, nextSlot, opts),
  slotOwners: (contract, id, nextSlot, supply) =>
    slotOwners(`${contractKey(contract)}|${id}`, nextSlot, async (slot) => (await getSlotDataAt(contract, id, slot)).owner, Date.now, supply),
  voidedSlots: (id, contract) => voidedSlots(id, contractKey(contract)),
  plan: (ref, digest) => pinnedSeatPlan(ref, digest),
};

/** The highest pack version the scanner reads (`X-Scanner-Pack`); none sent = 1. */
function scannerPackVersion(c: Context<AppEnv>): number {
  const v = Number(c.req.header(SCANNER_PACK_HEADER) ?? "1");
  return Number.isSafeInteger(v) && v >= 1 ? v : 1;
}

const MAX_ROSTER_CIPHERTEXT = 4 * 1024 * 1024;
const MAX_SYNC_RECORDS = 5000;

// ---------------------------------------------------------------------------
// Organiser endpoints (session auth) — mounted under /api/events
// ---------------------------------------------------------------------------

const checkinOrganiser = new Hono<AppEnv>();

/**
 * Resolve an event this caller owns, and hand back the TRUSTED id to key stores
 * with (#389).
 *
 * `eventId` here is the route parameter — the value ownership was actually
 * resolved against. `event.eventId` is a field in a feed BODY, and for a Phase B
 * event that body is a client-signed SOC the server never writes; `readEventFeedSoc`
 * (`lib/event/service.ts`) returns it as-is and does not reconcile the id inside
 * it with the topic it was read from. The two can therefore disagree, and an
 * organiser controls both the feed they sign and the `creatorAddress` inside it.
 *
 * So `eventId` is returned explicitly rather than left for each route to pick the
 * right one of two similar-looking values. Three routes here previously keyed
 * their stores on the feed's copy — one of them a WRITE — which let a crafted
 * feed reach another event's records. Same class as #387 and #377.
 *
 * Use the returned `eventId` for anything that identifies the event to a store.
 * Fields like `endDate` and `creatorFeedSigner` come from the feed by necessity
 * and are self-consistent with it.
 */
async function loadOwnedEvent(c: Context<AppEnv>, eventId: string) {
  const parentAddress = c.get("parentAddress");
  const event = await getEventForOwner(eventId, parentAddress).catch(() => null);
  if (!event) return { error: c.json({ ok: false, error: "Event not found" }, 404 as const) };
  if (event.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
    return { error: c.json({ ok: false, error: "Only the event organiser can manage check-in" }, 403 as const) };
  }
  return { event, eventId };
}

/** Per account: a challenge costs an order-key fetch (cached) and an X-Wing seal. */
const doorPassChallenges = new SlidingWindowLimiter([
  { limit: 10, windowMs: 60_000 },
  { limit: 60, windowMs: 3_600_000 },
]);

checkinOrganiser.post("/:id/door-pass/challenge", requireAuthEvenIfBlocked, async (c) => {
  const { eventId, error } = await loadOwnedEvent(c, c.req.param("id"));
  if (error) return error;
  const parent = c.get("parentAddress").toLowerCase();
  if (!doorPassChallenges.allow(parent)) {
    return c.json({ ok: false, error: "Too many attempts - wait a minute and try again" }, 429);
  }
  try {
    const out = await createDoorPassChallenge(eventId, parent, await eventKeys(eventId));
    if (!out.ok) return c.json({ ok: false, error: out.error }, out.status);
    return c.json({ ok: true, data: out.data });
  } catch (err) {
    console.error("[checkin] door-pass challenge failed:", err);
    return c.json({ ok: false, error: "Couldn't start the door pass - try again" }, 500);
  }
});

checkinOrganiser.post("/:id/door-pass", requireAuthEvenIfBlocked, async (c) => {
  const { event, eventId, error } = await loadOwnedEvent(c, c.req.param("id"));
  if (error) return error;

  // Pass outlives the event end by 24h; fall back to a week for open-ended events.
  const endMs = Date.parse(event.endDate ?? "");
  const exp = Math.floor(
    (Number.isFinite(endMs) ? Math.max(endMs, Date.now()) + 24 * 3600_000 : Date.now() + 7 * 24 * 3600_000) / 1000,
  );

  // The pass registers the door entries key every later buyer is sealed to, so it
  // needs the order-key proof (lib/checkin/door-key.ts): a session alone issues no
  // pass. The mode is part of what the proof covers. The pass's generation (#186): a
  // pass made before a passkey is removed stops working when the account's keys move on.
  const body = c.get("body") as Record<string, unknown> | undefined;
  const reg = redeemDoorPassChallenge(
    eventId,
    c.get("parentAddress"),
    body,
    await eventKeys(eventId),
    (jti) => doorPassIdUsed(eventId, jti),
  );
  if (!reg.ok) return c.json({ ok: false, error: reg.error, ...(reg.reason ? { reason: reg.reason } : {}) }, reg.status);
  const mode: DoorMode = reg.mode;

  try {
    // Stamp the content-feed signer into the pass record — the organiser is
    // authenticated here, so this is the last point where an unlisted event's
    // signer can be resolved from trusted state. /pack has no parent address.
    // The entries log first: a pass whose log could not be started is not issued, and
    // a pass that fails to issue leaves the previous pass's log as it was.
    const token = issueWithNewDoorEntries(eventId, reg.jti, reg.doorKey, () =>
      issueDoorPass(eventId, exp, event.creatorFeedSigner, mode, reg.gen, { jti: reg.jti, doorKeyRef: reg.doorKeyRef }),
    );
    return c.json({ ok: true, data: { token, exp, mode } });
  } catch (err) {
    console.error("[checkin] door-pass issue failed:", err);
    return c.json({ ok: false, error: "Door pass signing is not configured on this server" }, 500);
  }
});

checkinOrganiser.post("/:id/checkin-roster", requireAuthEvenIfBlocked, async (c) => {
  const { eventId, error } = await loadOwnedEvent(c, c.req.param("id"));
  if (error) return error;

  const body = c.get("body") as Partial<EncryptedRoster> | undefined;
  if (!body || typeof body.iv !== "string" || typeof body.ciphertext !== "string") {
    return c.json({ ok: false, error: "Expected { iv, ciphertext }" }, 400);
  }
  if (body.ciphertext.length > MAX_ROSTER_CIPHERTEXT || body.iv.length > 64) {
    return c.json({ ok: false, error: "Roster too large" }, 413);
  }

  storeRoster(eventId, {
    iv: body.iv,
    ciphertext: body.ciphertext,
    updatedAt: new Date().toISOString(),
  });
  return c.json({ ok: true });
});

checkinOrganiser.get("/:id/checkin-status", requireAuthEvenIfBlocked, async (c) => {
  const { event, eventId, error } = await loadOwnedEvent(c, c.req.param("id"));
  if (error) return error;

  // Records another event's scanner sent here before /sync checked series stay on
  // disk, but never count: the event's own series are known right here.
  const own = new Set(event.series.map((s) => s.seriesId));
  const checkins = countedCheckins(eventId, reissuedOwners(eventId, ticketKey)).filter((r) => own.has(r.seriesId));
  const uniqueTickets = new Set(checkins.map((r) => `${r.seriesId} ${r.edition}`));
  const bySeries: Record<string, number> = {};
  for (const key of uniqueTickets) {
    const seriesId = key.slice(0, key.lastIndexOf(" "));
    bySeries[seriesId] = (bySeries[seriesId] ?? 0) + 1;
  }
  return c.json({
    ok: true,
    data: {
      checkedIn: uniqueTickets.size, bySeries, lastCheckinAt: checkins.at(-1)?.at ?? null,
      ...(canResell(eventId, event) ? { resale: await resaleNow(eventId, event) } : {}),
    },
  });
});

/** Whether any of the event's tickets could ever be resold. Nothing to stop where none could, and its door phones always work alone. */
const canResell = (eventId: string, event: Pick<EventFeed, "series">): boolean => FEATURES.resaleAllowed && event.series.some((s) => {
  const contract = registrationContractFor(eventId, s.seriesId);
  return !contract || resellableKind(s, contract);
});

/** What an organiser is told before they switch resale off or stop it. Null = not known now. */
const resaleNow = async (eventId: string, event: EventFeed): Promise<EventResaleState> => {
  const ids = event.series.map((s) => s.seriesId), stopped = resaleStopped(eventId);
  const on = stopped === false && Date.now() < resaleStopsAt(event, null);
  const waits = on ? await Promise.all(event.series.filter((s) => !s.seating && !s.gate).map((s) => waitsFor(event, s.seriesId, Infinity).catch(() => null))) : [];
  const names = [...new Set(waits.flatMap((w) => w ?? []))];
  return {
    stopped,
    waitsFor: !on || (names.length === 0 && waits.includes(null)) ? null : names,
    listed: listingsReadable(eventId) ? ids.reduce((n, id) => n + openListingsOf(eventId, id).filter((l) => !l.winding).length, 0) : null,
    buying: ids.reduce((n, id) => n + heldFor(eventId, id, "resale"), 0),
  };
};

/** There is no way back (lib/resale/stops.ts). Whoever is already paying for a ticket still gets it. */
checkinOrganiser.post("/:id/resale/stop", requireAuthEvenIfBlocked, async (c) => {
  if (!FEATURES.resaleAllowed) return c.json({ ok: false, error: "Resale isn't available", code: "RESALE_OFF" }, 404);
  const { eventId, error } = await loadOwnedEvent(c, c.req.param("id"));
  if (error) return error;
  if (!stopResale(eventId, "organiser")) return c.json({ ok: false, error: "Resale couldn't be stopped. Try again shortly." }, 503);
  return c.json({ ok: true, data: { stopped: true } });
});

// ---------------------------------------------------------------------------
// Scanner endpoints (door-pass auth) — mounted under /api/checkin
// ---------------------------------------------------------------------------

const checkin = new Hono<AppEnv>();

type AuthorisedPass = { ok: true; jti: string; signer?: string; mode: DoorMode; device?: string; gen: number; expired: boolean };

const REVOKED = "Door pass revoked — ask the organiser for a new one";

/**
 * Verify X-Door-Pass and confirm it was issued for the URL's event. Only /sync passes
 * `uploadAfterExpiry`: an expired pass may still upload there, and gets nothing back.
 */
function authorisePass(c: Context<AppEnv>, opts: { uploadAfterExpiry?: boolean } = {}): AuthorisedPass | { ok: false; resp: Response } {
  const token = c.req.header("X-Door-Pass");
  if (!token) {
    return { ok: false, resp: c.json({ ok: false, error: "Missing door pass" }, 401) };
  }
  const verdict = verifyDoorPass(token, opts);
  if (!verdict.ok) {
    const message =
      verdict.reason === "revoked" ? REVOKED
      : verdict.reason === "expired" ? "Door pass expired"
      : "Invalid door pass";
    return { ok: false, resp: c.json({ ok: false, error: message, reason: verdict.reason }, 401) };
  }
  if (verdict.eventId !== c.req.param("eventId")) {
    return { ok: false, resp: c.json({ ok: false, error: "Door pass is for a different event" }, 403) };
  }
  return {
    ok: true,
    jti: verdict.jti,
    mode: verdict.mode,
    gen: verdict.gen,
    expired: verdict.expired === true,
    ...(verdict.signer ? { signer: verdict.signer } : {}),
    ...(verdict.device ? { device: verdict.device } : {}),
  };
}

/**
 * A pass issued before the organiser's keys last moved (#186) is revoked: a passkey was
 * removed since, and if that device made the pass it still holds the token and the
 * roster key. `unreadable` decides what happens when the keys cannot be read: the pack
 * (the attendee roster) refuses; sync and claim go on, so a door is not stopped by an
 * RPC outage - they never hand out the roster, and a pass made since is still exact.
 */
async function outdatedPass(
  c: Context<AppEnv>,
  eventId: string,
  auth: AuthorisedPass,
  unreadable: "refuse" | "allow",
): Promise<Response | null> {
  const keys = await eventKeys(eventId);
  if (keys.kind === "unavailable") {
    return unreadable === "refuse"
      ? c.json({ ok: false, error: "Couldn't check this door pass right now - try again in a minute" }, 503)
      : null;
  }
  if (keys.kind === "ring" && keys.gen > auth.gen) return c.json({ ok: false, error: REVOKED, reason: "revoked" }, 401);
  return null;
}

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** Shown as-is by scanners that predate SCANNER_OUTDATED_REASON; newer ones update themselves. */
const OUTDATED = "This scanner needs updating - reload the page and try again";

function deviceFrom(c: Context<AppEnv>, fallback?: unknown): string | null {
  const raw = c.req.header(SCANNER_DEVICE_HEADER) ?? (typeof fallback === "string" ? fallback : undefined);
  return raw && DEVICE_ID_RE.test(raw) ? raw : null;
}

const WRONG_DEVICE =
  "This door pass is for one scanner and is already in use on another phone. " +
  "To use more phones, ask the organiser to regenerate it for several scanners.";

/**
 * For a "single" pass, refuse any device but the bound one. `bindTo` names the
 * event only on /pack, the one request a device must make before it can scan:
 * that is where the first device claims the pass.
 */
function checkDevice(c: Context<AppEnv>, auth: AuthorisedPass, device: string | null, bindTo: string | null): Response | null {
  if (auth.mode !== "single") return null;
  if (!device) {
    return c.json({ ok: false, error: OUTDATED, reason: SCANNER_OUTDATED_REASON }, 400);
  }
  // The event comes from the caller: a helper typed on a bare Context cannot read
  // the route's `:eventId` (hono 4.13 types it `string | undefined` there).
  const allowed = bindTo !== null ? bindSinglePassDevice(bindTo, device) : auth.device === device;
  return allowed ? null : c.json({ ok: false, error: WRONG_DEVICE, reason: "wrong-device" }, 409);
}

checkin.get("/:eventId/pack", async (c) => {
  const auth = authorisePass(c);
  if (!auth.ok) return auth.resp;

  const eventId = c.req.param("eventId");
  // Required in EVERY mode, not only "single": a scanner bundle from before #641
  // sends no device id and ignores the door mode, admitting offline on its own
  // set. Refusing it a pack is what keeps it from provisioning onto a shared door.
  const device = deviceFrom(c);
  if (!device) {
    return c.json({ ok: false, error: OUTDATED, reason: SCANNER_OUTDATED_REASON }, 400);
  }
  let refused: Response | null;
  try {
    refused = checkDevice(c, auth, device, eventId);
  } catch (err) {
    console.error("[checkin] single-scanner binding could not be saved:", err);
    return c.json({ ok: false, error: "Could not register this scanner - try again" }, 503);
  }
  if (refused) return refused;
  const outdated = await outdatedPass(c, eventId, auth, "refuse");
  if (outdated) return outdated;
  try {
    // An unlisted (skipAutoList) client-signed event is in no global directory, so
    // getEvent() cannot resolve it and the scanner would 404 at the door. The pass
    // carries the signer we stamped at issue time — trusted, HMAC-authenticated,
    // and not client input. Passes issued before this fall through to getEvent().
    const event = (auth.signer ? await getEventBySigner(eventId, auth.signer) : null)
      ?? await getEvent(eventId);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    rememberEventSeries(eventId, event.series.map((s) => s.seriesId));
    const packVersion = scannerPackVersion(c);
    // A scanner that reads no seats is refused before any chain read when the record
    // already says seated, and after them when the ledger does (pack-series.ts).
    const tooOld = () => c.json({ ok: false, error: OUTDATED, reason: SCANNER_OUTDATED_REASON }, 400);
    if (packVersion < 2 && event.series.some((s) => registrationSeatingFor(eventId, s.seriesId))) return tooOld();
    // One that does not know `askFor` would let a ticket's seller in after it was sold.
    const resells = canResell(eventId, event);
    if (packVersion < 3 && resells) return tooOld();

    const readCodes = async (): Promise<CheckinSeries[]> => {
      const series: CheckinSeries[] = [];
      for (const s of event.series) series.push(await packSeries(eventId, s, packSeriesDeps));
      return series;
    };
    const list = resells && auth.mode === "single" ? await doorList(eventId, readCodes, liveDoorListDeps) : { series: await readCodes() };
    if (packVersion < 2 && list.series.some((s) => s.seated)) return tooOld();

    const pack: CheckinPack = {
      v: Math.min(packVersion, CHECKIN_PACK_VERSION) as CheckinPack["v"],
      eventId,
      eventTitle: event.title,
      eventDate: event.startDate,
      ...list,
      roster: readRoster(eventId) ?? undefined,
      checkins: ofEventSeries(eventId, countedCheckins(eventId, reissuedOwners(eventId, ticketKey))),
      doorMode: auth.mode,
      generatedAt: new Date().toISOString(),
    };
    return c.json({ ok: true, data: pack });
  } catch (err) {
    console.error("[checkin] pack build failed:", err);
    return c.json({ ok: false, error: "Failed to build check-in pack" }, 500);
  }
});

checkin.post("/:eventId/sync", async (c) => {
  // A pass past its exp may still upload what its phones hold, for EXPIRED_PASS_UPLOAD_MS
  // (owner, 2026-10-15) - as the event's active pass only - and gets only an ack.
  const auth = authorisePass(c, { uploadAfterExpiry: true });
  if (!auth.ok) return auth.resp;

  const body = (await c.req.json().catch(() => null)) as CheckinSyncRequest | null;
  if (!body || !Array.isArray(body.checkins)) {
    return c.json({ ok: false, error: "Expected { deviceId, checkins }" }, 400);
  }
  if (body.checkins.length > MAX_SYNC_RECORDS) {
    return c.json({ ok: false, error: "Too many records in one sync" }, 413);
  }
  const refused = checkDevice(c, auth, deviceFrom(c, body.deviceId), null);
  if (refused) return refused;
  // An expired pass's keys must be read: "gen not behind" is the condition it uploads on.
  const outdated = await outdatedPass(c, c.req.param("eventId"), auth, auth.expired ? "refuse" : "allow");
  if (outdated) return outdated;

  try {
    // Another event's records are dropped, not refused: a scanner from before
    // per-event storage still gets its own event's records through.
    const eventId = c.req.param("eventId");
    const own = ofEventSeries(eventId, body.checkins);
    const result = mergeCheckins(eventId, own, reissuedOwners(eventId, ticketKey));
    if (auth.expired) {
      const ack: CheckinUploadAck = { acknowledged: own.length };
      return c.json({ ok: true, data: ack });
    }
    const checkins = ofEventSeries(eventId, result.checkins);
    const conflicts = ofEventSeries(eventId, result.conflicts);
    return c.json({ ok: true, data: { checkins, conflicts } });
  } catch (err) {
    console.error("[checkin] sync could not be recorded:", err);
    return c.json({ ok: false, error: "Check-ins could not be recorded" }, 503);
  }
});

/**
 * Later sales' door entries, after the scanner's cursor: each one's email and card name
 * sealed to this pass's door key at fulfilment (lib/checkin/door-entries.ts). Refused
 * like the pack - it is attendee data - when the account's keys moved since the pass was
 * made, or cannot be read.
 */
checkin.get("/:eventId/entries", async (c) => {
  const auth = authorisePass(c);
  if (!auth.ok) return auth.resp;

  const eventId = c.req.param("eventId");
  const device = deviceFrom(c);
  if (!device) {
    return c.json({ ok: false, error: OUTDATED, reason: SCANNER_OUTDATED_REASON }, 400);
  }
  const refused = checkDevice(c, auth, device, null);
  if (refused) return refused;
  const outdated = await outdatedPass(c, eventId, auth, "refuse");
  if (outdated) return outdated;

  const rawSince = c.req.query("since") ?? "0";
  const since = /^\d{1,12}$/.test(rawSince) ? Number(rawSince) : NaN;
  if (!Number.isSafeInteger(since)) return c.json({ ok: false, error: "Expected ?since=<number>" }, 400);
  try {
    return c.json({ ok: true, data: readDoorEntriesPage(eventId, auth.jti, since) });
  } catch (err) {
    if (err instanceof DoorEntriesUnreadableError) {
      return c.json({ ok: false, error: "New buyers can't be listed right now - scanning still works" }, 503);
    }
    console.error("[checkin] door entries read failed:", err);
    return c.json({ ok: false, error: "New buyers can't be listed right now - scanning still works" }, 503);
  }
});

/**
 * Admit one ticket (#641). The scanner has already verified the signature and
 * refund status offline; this decides only whether the ticket is already in -
 * across every scanner, atomically. The scanner shows green on "admitted" and
 * on nothing else: a timeout, a 503 or no connection is "couldn't confirm".
 */
checkin.post("/:eventId/claim", async (c) => {
  const auth = authorisePass(c);
  if (!auth.ok) return auth.resp;

  const device = deviceFrom(c);
  if (!device) return c.json({ ok: false, error: OUTDATED, reason: SCANNER_OUTDATED_REASON }, 400);
  const refused = checkDevice(c, auth, device, null);
  if (refused) return refused;
  const outdated = await outdatedPass(c, c.req.param("eventId"), auth, "allow");
  if (outdated) return outdated;

  const body = (await c.req.json().catch(() => null)) as Partial<CheckinClaimRequest> | null;
  const series = eventSeries(c.req.param("eventId"));
  if (series && typeof body?.seriesId === "string" && !series.has(body.seriesId)) {
    return c.json({ ok: false, error: "This ticket is not for this event", reason: SCANNER_WRONG_EVENT_REASON }, 400);
  }
  // The server records a claim it never verified: a scanner that reads no seats must not
  // admit a seated ticket - by the record, or by the last pack (a record that lost its
  // seating fields) - nor one whose seatedness is unknown (registrations unreadable).
  if (
    scannerPackVersion(c) < 2 &&
    (onchainRegistryHealth().fileUnreadable ||
      (typeof body?.seriesId === "string" &&
        (registrationSeatingFor(c.req.param("eventId"), body.seriesId) || isSeatedAtDoor(c.req.param("eventId"), body.seriesId))))
  ) {
    return c.json({ ok: false, error: OUTDATED, reason: SCANNER_OUTDATED_REASON }, 400);
  }
  // A list made before a ticket changed hands still takes its old code, and the first claim
  // wins: admitting it would leave the new holder outside. The same from the moment it starts to
  // change hands: the old code may be dead before the door's list says so. Asked again after every
  // wait, and none comes between it and the record: `startMove` relies on it.
  let now: string | undefined;
  const refusal = (): Response | null => {
    if (typeof body?.seriesId !== "string" || !Number.isSafeInteger(body.edition)) return null;
    const slot = body.edition! - 1;
    now = codeNow({ eventId: c.req.param("eventId"), seriesId: body.seriesId, slot });
    if (now !== undefined && (typeof body.owner !== "string" || body.owner.toLowerCase() !== now)) {
      return c.json({ ok: false, error: "This ticket has a new code - scan again in a moment", reason: SCANNER_TICKET_MOVED_REASON }, 409);
    }
    // Refunded since the phone's list was made: the same answer has it fetch the list, which says so.
    const sale = saleHolding(c.req.param("eventId"), body.seriesId, slot);
    if (sale && isTicketVoid(sale, slot)) {
      return c.json({ ok: false, error: "This ticket was refunded - scan again in a moment", reason: SCANNER_TICKET_MOVED_REASON }, 409);
    }
    return null;
  };
  const record: CheckinRecord = {
    seriesId: body?.seriesId as string,
    edition: body?.edition as number,
    at: body?.at as string,
    method: body?.method as CheckinRecord["method"],
    claimId: body?.claimId as string,
    deviceId: device,
    ...(body?.owner !== undefined ? { owner: body.owner } : {}),
  };

  const claim = (): Response => {
    const result = claimCheckin(c.req.param("eventId"), record, now);
    const data: CheckinClaimResponse = { ...result, serverTime: new Date().toISOString() };
    return c.json({ ok: true, data });
  };
  try {
    const ticket = { eventId: c.req.param("eventId"), seriesId: record.seriesId, slot: record.edition - 1 };
    const a = await letInAtDoor(ticket, refusal, claim, liveDoorDeps);
    if (a.kind === "done") return a.value;
    // No `reason`: every scanner there is shows these words, neither green nor red.
    return a.kind === "selling"
      ? c.json({ ok: false, error: "This ticket is being sold right now - scan again in a moment" }, 409)
      : c.json({ ok: false, error: "Can't confirm this ticket yet - scan again" }, 409);
  } catch (err) {
    if (err instanceof Error && err.message === "invalid check-in claim") {
      return c.json({ ok: false, error: "Malformed check-in claim" }, 400);
    }
    // Not recorded means not admitted: the door must not act on a claim a
    // restart could forget.
    console.error("[checkin] claim could not be recorded:", err);
    return c.json({ ok: false, error: "Check-in could not be recorded" }, 503);
  }
});

export { checkin, checkinOrganiser };
