/**
 * Attendee gate — prove rightful possession of a purchased ticket to unlock
 * profile creation / sub-ENS / social actions. Design: docs/ATTENDEE_GATE_RESALE_PLAN.md §3.
 *
 *   GET  /api/attendee-gate/status       → { gated, via, bindings }
 *   GET  /api/attendee-gate/seats        → { seats } where the caller's seated tickets sit now
 *   POST /api/attendee-gate/token-info   → Route A: unauthenticated landing preview
 *   POST /api/attendee-gate/redeem       → Route A: email-CTA token → binding (one-shot)
 *
 * Route B (ticket link + purchase email → code) and /bind-wallet were deleted
 * with the v1 claim rail: both answered "which ClaimedTicket does this
 * account/email hold" from the v1 claims feeds, which on-chain tickets never
 * wrote — every v2 call already dead-ended. The v2 unlock path is the email
 * CTA below; a replacement recovery flow belongs to a new design keyed on the
 * contract (querySlotsOwnedV2 / sealed-order proof), not a resurrection.
 *
 * Security invariants:
 *  - The gate token is an HMAC minted at ticket-email send, to the VERIFIED
 *    purchase email only — possession of the link is the possession proof.
 *  - One edition unlocks exactly one account, ever (gate nullifier — separate
 *    namespace from door check-in).
 */

import { Hono } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { getEvent } from "../lib/event/service.js";
import { checkAttendeeGate } from "../lib/gate/check.js";
import { verifyGateToken } from "../lib/gate/token.js";
import { bindingOf, bindTicket, bindingsReadable, getBindingsForParent, isTicketConsumed } from "../lib/gate/store.js";
import { clientIp } from "../lib/http/client-ip.js";
import { liveListDeps } from "../lib/resale/live.js";
import { offSaleFor } from "../lib/resale/list.js";
import { isPersisting, issuedOwner } from "../lib/stripe/ticket-sales.js";
import { lookupOnChainEventId, registrationSeatingFor } from "../lib/event/onchain-registry.js";
import { currentTicketSeats } from "../lib/seating/ticket-seats.js";
import type { TicketSeat } from "@woco/shared/seating/ticket-seat";

export const attendeeGate = new Hono<AppEnv>();

const RATE_WINDOW_MS = 15 * 60 * 1000;


/** Was this series sold (any price on its payment config)? Feeds the sybil
 *  weighting `paid` flag on the binding — never used for authorisation. */
async function seriesIsPaid(eventId: string, seriesId: string): Promise<boolean> {
  const ev = await getEvent(eventId).catch(() => null);
  const series = ev?.series.find((s) => s.seriesId === seriesId);
  return !!series && series.price > 0;
}

attendeeGate.get("/status", requireAuthEvenIfBlocked, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const status = await checkAttendeeGate(parentAddress);
  const bindings = getBindingsForParent(parentAddress).map((b) => ({
    eventId: b.eventId,
    seriesId: b.seriesId,
    edition: b.edition,
    boundAt: b.boundAt,
    // Zero I/O: this answers on every app load, so the seat itself is `/seats`, asked by the passport.
    ...(registrationSeatingFor(b.eventId, b.seriesId) ? { seated: true as const } : {}),
  }));
  return c.json({ ok: true, data: { ...status, bindings } });
});

/** Seated bindings one `/seats` call reads: the passport shows a person's own few tickets. */
const MAX_SEATED_BINDINGS = 50;

/**
 * Where the caller's bound seated tickets sit now (S5): `seat` null when it has none
 * or it could not be read - the passport then shows no seat, never an error.
 */
attendeeGate.get("/seats", requireAuthEvenIfBlocked, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const seated = getBindingsForParent(parentAddress)
    .filter((b) => registrationSeatingFor(b.eventId, b.seriesId))
    .slice(0, MAX_SEATED_BINDINGS);
  const bySeries = new Map<string, typeof seated>();
  for (const b of seated) {
    const k = `${b.eventId}\u0000${b.seriesId}`;
    bySeries.set(k, [...(bySeries.get(k) ?? []), b]);
  }
  const seats: Array<{ eventId: string; seriesId: string; edition: number; seat: TicketSeat | null }> = [];
  for (const group of bySeries.values()) {
    const { eventId, seriesId } = group[0];
    const onChainEventId = lookupOnChainEventId(eventId, seriesId);
    const ev = onChainEventId ? await getEvent(eventId).catch(() => null) : null;
    const now = onChainEventId
      ? await currentTicketSeats({
          eventId,
          seriesId,
          onChainEventId,
          swarmManifestRef: ev?.series.find((s) => s.seriesId === seriesId)?.swarmManifestRef,
          slots: group.map((b) => b.edition - 1),
        })
      : null;
    for (const b of group) {
      const s = now?.kind === "seats" ? now.seats.get(b.edition - 1) : undefined;
      seats.push({ eventId, seriesId, edition: b.edition, seat: s && s !== "none" ? s : null });
    }
  }
  return c.json({ ok: true, data: { seats } });
});

// ---------------------------------------------------------------------------
// Route A — email CTA token (minted at ticket-email send, lib/gate/token.ts)
// ---------------------------------------------------------------------------

// Unauthenticated preview for the signup landing page — shows "you're claiming
// ticket #N for <event>" BEFORE the user creates an account. Read-only; the
// token itself is unforgeable (HMAC), the limiter just caps probing volume.
const INFO_RATE_LIMIT = 30;
const infoAttempts = new Map<string, number[]>();

attendeeGate.post("/token-info", async (c) => {
  const ip = clientIp(c);
  const now = Date.now();
  const recent = (infoAttempts.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= INFO_RATE_LIMIT) {
    return c.json({ ok: false, error: "Too many attempts — try again later" }, 429);
  }
  recent.push(now);
  infoAttempts.set(ip, recent);

  const body = await c.req.json<{ token?: string }>().catch(() => null);
  if (!body?.token) return c.json({ ok: false, error: "token is required" }, 400);

  const verdict = verifyGateToken(body.token);
  if (!verdict.ok) {
    const msg =
      verdict.reason === "expired"
        ? "This link has expired. Your ticket still works at the door"
        : "This link is not valid";
    return c.json({ ok: false, error: msg }, verdict.reason === "expired" ? 410 : 400);
  }

  const moved = movedRefusal(verdict.payload);
  if (moved) return c.json({ ok: false, error: moved.error }, moved.status);
  const { eventId, seriesId, edition } = verdict.payload;
  const ev = await getEvent(eventId).catch(() => null);
  return c.json({
    ok: true,
    data: {
      eventId,
      seriesId,
      edition,
      eventTitle: ev?.title,
      eventDate: ev?.startDate,
      eventLocation: ev?.location,
      seriesName: ev?.series.find((s) => s.seriesId === seriesId)?.name,
      consumed: isTicketConsumed(eventId, seriesId, edition),
    },
  });
});

const ALREADY_BOUND = "This ticket has already unlocked an account";

/** Why a genuine link no longer speaks for its ticket, or null. The sale record names who it belongs to now. */
function movedRefusal(p: { eventId: string; seriesId: string; edition: number; owner?: string }): { error: string; status: 409 | 503 } | null {
  if (!isPersisting() || !bindingsReadable()) return { error: "We can't check this ticket right now. Try again shortly", status: 503 };
  return issuedOwner(p.eventId, p.seriesId, p.edition - 1) === p.owner
    ? null
    : { error: "This ticket has moved to someone else, so this link no longer works", status: 409 };
}

/** Redeem the email-CTA token against the authed account. One-shot: the gate
 *  binding nullifier is the consumption record — first click wins (buyer
 *  forwarding the email is implicit consent, supports group buys). */
attendeeGate.post("/redeem", requireAuthEvenIfBlocked, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const body = await c.req.json<{ token?: string }>().catch(() => null);
  if (!body?.token) return c.json({ ok: false, error: "token is required" }, 400);

  const verdict = verifyGateToken(body.token);
  if (!verdict.ok) {
    const msg =
      verdict.reason === "expired"
        ? "This link has expired. Your ticket still works at the door"
        : "This link is not valid";
    return c.json({ ok: false, error: msg }, verdict.reason === "expired" ? 410 : 400);
  }

  const { eventId, seriesId, edition, emailHash, owner } = verdict.payload;
  const paid = await seriesIsPaid(eventId, seriesId);
  // Before the listing is touched: a link that may not save this ticket may not take it off sale either.
  const early = movedRefusal(verdict.payload);
  if (early) return c.json({ ok: false, error: early.error }, early.status);
  if (bindingOf(eventId, seriesId, edition)) return c.json({ ok: false, error: ALREADY_BOUND }, 409);
  if (!(await offSaleFor(liveListDeps, { eventId, seriesId, slot: edition - 1 }, "SAVED_TO_ACCOUNT"))) {
    return c.json({ ok: false, error: "Someone is buying this ticket right now. If they don't finish, you can save it within the hour" }, 409);
  }
  // Again, with no await after it: no move can land between this and the bind.
  const moved = movedRefusal(verdict.payload);
  if (moved) return c.json({ ok: false, error: moved.error }, moved.status);

  // The binding's owner of record is `parentAddress` — VERIFIED by requireAuth
  // above, never taken from the body. A self-declared ed25519 holder key used to
  // ride along here and be recorded unchecked (#345); it is gone with the rest of
  // the holder key (#518), and nothing downstream lost a capability, because a
  // string the client picked never proved whose badge it was.
  const bound = bindTicket({
    seriesId,
    edition,
    eventId,
    parentAddress,
    emailHash,
    paid,
    route: "email-link",
    ...(owner ? { owner } : {}),
  });
  if (!bound) {
    return c.json({ ok: false, error: ALREADY_BOUND }, 409);
  }

  console.log(`[gate] bound ${seriesId}#${edition} → ${parentAddress} (email-link)`);
  return c.json({
    ok: true,
    data: {
      gated: true,
      via: "ticket",
      eventId,
      seriesId,
      edition,
    },
  });
});
