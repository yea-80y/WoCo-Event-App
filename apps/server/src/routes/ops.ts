/**
 * /api/ops — operator surface for the undelivered-email ledger.
 *
 * `/api/health` reports that N transactional sends were abandoned. Until now
 * the only way to learn WHO, or to mark one handled, was to read and edit
 * `.data/email-failures.json` over SSH — so remediating a paid-but-undelivered
 * ticket meant hand-editing a compliance store on a production VM
 * (docs/SES_MIGRATION_HANDOVER.md §4a row 11).
 *
 * AUTH is a bearer token, not the wallet session delegation every other write
 * endpoint uses. Deliberate: this is platform operations, not an organiser
 * action, and there is no operator identity in the auth model to hang it off.
 * `OPS_TOKEN` unset means the routes REFUSE, never open — a fail-open ops
 * surface over the one store holding buyer plaintext is not a trade worth
 * making for convenience.
 *
 * The LIST never carries plaintext. Addresses come one entry at a time from
 * `/:id/recipients`, and every such fetch is logged. An operator triaging an
 * incident polls the list; if that response streamed every buyer address, the
 * routine act would be the disclosing one. Chasing a specific buyer is the
 * deliberate act, so it is the one that costs an extra request.
 *
 * A bad token gets 404, not 401. There is nothing to be gained by confirming to
 * an unauthenticated caller that an operator surface exists here at all.
 */

import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { computeReferralEarnings, recordReferralPayout } from "../lib/campaign/earnings.js";
import { liveEarningsReads } from "../lib/campaign/earnings-live.js";
import {
  activeWithholds,
  appendJournal,
  referralJournalHealth,
  type LiftRecord,
  type WithholdRecord,
} from "../lib/campaign/earnings-journal.js";
import type { AppEnv } from "../types.js";
import {
  failureHealth,
  listFailures,
  resolveFailure,
  resolveFailures,
  type EmailFailure,
} from "../lib/email/failure-ledger.js";
import { forgetRetries } from "../lib/email/retry-queue.js";
import { cleanRefs, previewTakedown, putBack, takeDown, type TakedownDeps } from "../lib/takedown/actions.js";
import { liveTakedownDeps, stillHidden } from "../lib/takedown/actions-live.js";
import { gatewayDenyHealth, gatewayExtras } from "../lib/takedown/gateway-deny.js";
import { canonicalId, listTakedowns, TAKEDOWN_KINDS, takedownsHealth, type TakedownKind } from "../lib/takedown/store.js";
import { closeReport, contentReportsHealth, getReport, listReports, REPORT_OUTCOMES, type ReportOutcome } from "../lib/report/store.js";
import { clearHelp, removeSent, sentSitesHealth } from "../lib/sent-site/store.js";
import { sentSecretIn, sentSiteKeys } from "@woco/shared/site/sent-site-keys";
import {
  listPendingRefunds,
  resolvePendingRefund,
  retryPendingRefunds,
  pendingRefundsHealth,
} from "../lib/stripe/pending-refunds.js";
import { liveRefundGateway } from "../lib/stripe/pending-refunds-live.js";
import { acknowledgePartialRefund, isPersisting, listFlaggedSales, salesResentTo, ticketSalesHealth } from "../lib/stripe/ticket-sales.js";
import { finishNow } from "../lib/ledger3-mint/finish-live.js";
import { listUnfinishedSales, liveUnfinishedSalesHealth, paidOrderProblems, redeliverSale, resolveUnfinishedSale } from "../lib/stripe/unfinished-sales-live.js";
import { decideManual, openResales, resalesHealth } from "../lib/resale/resales.js";
import { handOver } from "../lib/resale/worker.js";
import { reopenVoid } from "../lib/stripe/payout-ledger.js";
import {
  listOpenUnledgeredSales,
  resolveUnledgeredSale,
  unledgeredSalesHealth,
} from "../lib/stripe/unledgered-sales.js";
import { getEvent } from "../lib/event/service.js";
import { getRecordedFeedSigner } from "../lib/event/feed-signer-record.js";
import { getStripeAccount } from "../lib/stripe/accounts.js";
import { cancelEvent } from "../lib/event/cancel-event.js";
import { liveCancelEventDeps } from "../lib/event/cancel-event-live.js";
import { cancellationsStoreHealth, listCancellations, resolveRefundRow } from "../lib/event/cancellations.js";
import { kickCancellationRefunds } from "../lib/stripe/cancellation-refunds.js";
import { liveCancellationRefundDeps } from "../lib/stripe/cancellation-refunds-live.js";
import { mergeParticipants, knownSubjects, participantsFor } from "../lib/social/participants.js";
import { clearTallyCache } from "./social.js";
import { isValidSenderId, liftSender, listForOps, stopSender } from "../lib/sender-pacing/index.js";
import { attendeeLedgerStatus, setActiveBatch } from "../lib/attendee-batch/ledger.js";
import { attendeeCheckoutRefusal, attendeeStamperAddress } from "../lib/attendee-batch/writer.js";
import { refreshAttendeeBatch, registerAttendeeBatch } from "../lib/attendee-batch/admin.js";
import { eraseOrder } from "../lib/attendee-batch/erase.js";
import { getOrderRecord, ledgerReadable, ordersForEmailHash, type OrderRecord } from "../lib/attendee-batch/ledger.js";
import { restoreBuyerContact } from "../lib/ticket-hold/contact-live.js";
import { hashEmail } from "../lib/event/claim-service.js";
import { heldOrdersHealth, paidUnstored } from "../lib/attendee-batch/held-orders.js";
import { deleteHolding, holdingByBoxRoot, holdingsForEmailHash, holdingStoreUnreadable } from "../lib/holding/store.js";
import { MAX_LIMIT as RETENTION_MAX_LIMIT, previewOrderRetention, runOrderRetention } from "../lib/attendee-batch/retention.js";
import { getListingSeed, isListedForSnapshot, listedEventIds, needsRestoreFromSnapshot, setListed } from "../lib/event/listing-state.js";
import { directoryPublishingEnabled, rebuildSnapshotFull, scheduleSnapshotRebuild } from "../lib/event/directory-snapshot.js";

const ops = new Hono<AppEnv>();

/** Constant-time even when the lengths differ — `timingSafeEqual` throws on those. */
function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Guess-throttling that CANNOT lock out the real operator.
 *
 * The first version counted failures before checking the token, so ten bad
 * requests a minute shut the door on everyone — an unauthenticated attacker
 * could disable the remediation surface during exactly the incident it exists
 * for. A 32-byte token is not brute-forceable over HTTP anyway; what the
 * counter is really for is the log line that says somebody is trying.
 *
 * So: a valid token always passes and resets the counter. An invalid one pays a
 * delay that grows with recent failures, which makes guessing expensive without
 * making the endpoint deniable.
 */
const FAILED_ATTEMPT_WINDOW_MS = 60_000;
const MAX_PENALTY_MS = 2_000;
let failedAttempts: number[] = [];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const requireOpsToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  const notFound = () => c.json({ ok: false, error: "Not found" }, 404);

  const expected = process.env.OPS_TOKEN || "";
  if (!expected) {
    console.error("[ops] OPS_TOKEN is not set — refusing the request");
    return notFound();
  }

  const header = c.req.header("Authorization") || "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const now = Date.now();
  failedAttempts = failedAttempts.filter((t) => now - t < FAILED_ATTEMPT_WINDOW_MS);

  if (presented && tokenMatches(presented, expected)) {
    failedAttempts = [];
    await next();
    return;
  }

  failedAttempts.push(now);
  // Never log the presented value: it would put a near-miss of the real token,
  // or the real token itself after a copy-paste slip, into the docker logs.
  console.warn(
    `[ops] Rejected a request with a bad or missing operator token ` +
      `(${failedAttempts.length} in the last minute)`,
  );
  await sleep(Math.min(MAX_PENALTY_MS, failedAttempts.length * 100));
  return notFound();
};

ops.use("*", requireOpsToken);

/** Strip the plaintext addresses, keeping everything an operator can triage on. */
function redact(entry: EmailFailure): EmailFailure {
  return { ...entry, recipients: entry.recipients.map(({ hash }) => ({ hash })) };
}

/**
 * GET /api/ops/email-failures
 *
 * Unresolved entries newest-first by default, ALWAYS redacted.
 * `?includeResolved=1` for the full record, `?limit=` to bound the response.
 */
ops.get("/email-failures", (c) => {
  const includeResolved = c.req.query("includeResolved") === "1";
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : 100;

  const rows = listFailures({ includeResolved, limit });
  return c.json({
    ok: true,
    data: { health: failureHealth(), count: rows.length, entries: rows.map(redact) },
  });
});

/**
 * GET /api/ops/email-failures/:id/recipients
 *
 * The buyer's actual address, for the one entry being chased. Separate from the
 * list so that reading plaintext is always a distinct, logged act rather than a
 * side effect of looking at the queue.
 *
 * An entry whose plaintext was redacted under Art. 17 returns an empty list, not
 * an error: the record still exists, the address deliberately does not.
 */
ops.get("/email-failures/:id/recipients", (c) => {
  const id = c.req.param("id");
  const entry = listFailures({ includeResolved: true, limit: Number.MAX_SAFE_INTEGER }).find(
    (e) => e.id === id,
  );
  if (!entry) return c.json({ ok: false, error: "No such ledger entry" }, 404);

  console.warn(
    `[ops] Operator read plaintext recipients for ledger entry ${id} ` +
      `(${entry.kind}, ${entry.recipients.length} addressee(s))`,
  );
  return c.json({
    ok: true,
    data: {
      id: entry.id,
      kind: entry.kind,
      subject: entry.subject,
      // Marketing entries never held one; a redacted transactional entry no
      // longer does. Both come back as hash-only rather than as an error.
      recipients: entry.recipients,
      ...(entry.context ? { context: entry.context } : {}),
    },
  });
});

/**
 * POST /api/ops/email-failures/resolve
 *
 * Body: `{ ids: string[], by }`. Resolves many entries in one request.
 *
 * Exists because the ledger acquired a second writer. Until #99 the only source
 * of transactional entries was our own send path, so clearing the alarm one
 * POST at a time was proportionate. Now every permanent bounce writes one, and
 * unresolved transactional entries are exempt from the ledger's size cap — so a
 * bad list, or a burst of unauthenticated email claims to bouncing addresses,
 * leaves an operator with dozens of rows and a red `/api/health` they can only
 * clear one at a time, during the incident.
 *
 * Explicit ids, never "resolve everything": the operator has to have looked at
 * the list. `by` is required for the same reason as the single-entry route — an
 * alarm cleared by nobody in particular is an alarm nobody owns.
 */
const MAX_BULK_RESOLVE = 500;

ops.post("/email-failures/resolve", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown; by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);

  const ids = Array.isArray(body?.ids) ? body.ids.filter((i): i is string => typeof i === "string") : [];
  if (!ids.length) return c.json({ ok: false, error: "`ids` must be a non-empty array" }, 400);
  if (ids.length > MAX_BULK_RESOLVE) {
    return c.json({ ok: false, error: `At most ${MAX_BULK_RESOLVE} ids per request` }, 400);
  }

  const resolved = resolveFailures(ids, by);
  for (const id of resolved) forgetRetries(id);

  console.log(`[ops] ${resolved.length}/${ids.length} ledger entries marked resolved by ${by}`);
  return c.json({
    ok: true,
    // `skipped` is already-resolved or unknown, which are the same answer: there
    // is nothing left to do with that id.
    data: { resolved: resolved.length, skipped: ids.length - resolved.length, health: failureHealth() },
  });
});

/**
 * POST /api/ops/email-failures/:id/resolve
 *
 * Marks one entry handled — the buyer was contacted, the ticket resent by hand,
 * or the address is dead. This is what clears `email.undelivered.ok: false` on
 * `/api/health`, so `by` is required: an alarm cleared by nobody in particular
 * is an alarm nobody owns.
 */
ops.post("/email-failures/:id/resolve", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as { by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) {
    return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  }

  const resolved = resolveFailure(id, by);
  if (!resolved) {
    // Already resolved and not found are the same answer on purpose: either way
    // there is nothing left for the operator to do with this id.
    return c.json({ ok: false, error: "No unresolved entry with that id" }, 404);
  }

  // Drop any queued automatic retry: the operator has just said this is
  // handled, and a backoff timer firing afterwards would re-send mail they may
  // already have sent by hand. The worker re-reads the ledger for the same
  // reason, covering the window where an item has already left the queue.
  forgetRetries(id);

  console.log(`[ops] Ledger entry ${id} marked resolved by ${by}`);
  return c.json({ ok: true, data: { resolved: true, health: failureHealth() } });
});

// ---------------------------------------------------------------------------
// Social / credits index rebuild (#172)
// ---------------------------------------------------------------------------

/**
 * Restore an index's input set from a published evidence manifest.
 *
 * `SWARM_SOCIAL_PLAN` commitment 6 requires the index be rebuildable from
 * public data, and the manifest's `participants` list is what makes that true —
 * a rebuilder cannot compute a single feed address without knowing whose feeds
 * to read. This is the action that consumes it.
 *
 * OPERATOR-ONLY, and the reason is cost rather than authenticity. Every
 * admitted address becomes one versioned feed read on each later tally for that
 * subject, and a read that finds nothing is the most expensive kind this node
 * performs (`swarm/soc.ts:358-367` — the class that overwhelmed the bee on
 * 2026-07-06). Rebuilds are rare and deliberate, so the ops surface costs an
 * operator nothing.
 *
 * Stated precisely, because the obvious phrasing would overclaim: gating this
 * removes ANONYMOUS bulk admission. It does not close every route into the
 * registry — `POST /api/swarm/soc` still admits one participant per relayed
 * statement, and that endpoint deliberately cannot bind the SOC owner to the
 * authenticated parent, so an authenticated account can register many distinct
 * feed owners over time (issue #301 tracks its missing rate limit). Admitted
 * participants are also permanent until the ceiling is reached; registry
 * hygiene — retiring owners whose feeds have read absent for a long time — is
 * unbuilt and wants its own design.
 */
ops.post("/social/participants", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: "invalid JSON" }, 400);
  }
  const b = body as { format?: string; subject?: string; participants?: unknown };

  if (typeof b.format !== "string" || typeof b.subject !== "string") {
    return c.json({ ok: false, error: "format and subject are required" }, 400);
  }
  if (!Array.isArray(b.participants) || b.participants.some((p) => typeof p !== "string")) {
    return c.json({ ok: false, error: "participants must be an array of addresses" }, 400);
  }
  // The public version of this endpoint capped the array; losing that on the
  // move to ops was an oversight, not a decision — an operator paging through
  // a large manifest wants a bounded request as much as anyone.
  if (b.participants.length > 10_000) {
    return c.json({ ok: false, error: "too many participants in one call — page the restore" }, 413);
  }

  // `mergeParticipants` re-validates format and subject against the indexable
  // set and returns 0 for anything it does not recognise, so a typo restores
  // nothing rather than creating a phantom entry to read forever.
  const added = mergeParticipants(b.format, b.subject.toLowerCase(), b.participants as string[]);
  clearTallyCache();
  console.log(`[ops] social rebuild: +${added} participants for ${b.format} ${b.subject}`);
  return c.json({ ok: true, data: { added } });
});

/** What the index currently believes it should read, for verifying a rebuild. */
ops.get("/social/subjects", (c) => {
  const format = c.req.query("format") ?? "";
  const subjects = knownSubjects(format);
  return c.json({
    ok: true,
    data: {
      format,
      subjects: subjects.map((subject) => ({ subject, participants: participantsFor(format, subject).length })),
    },
  });
});

// ---------------------------------------------------------------------------
// Pending auto-refunds (#367)
// ---------------------------------------------------------------------------

/**
 * GET /api/ops/pending-refunds
 *
 * Auto-refunds that could not be created, oldest first — the rows behind
 * `pendingRefunds` on /api/health. `?includeSettled=1` for the full history.
 * Session / payment-intent / account ids and amounts only; no buyer data lives
 * in this store.
 */
ops.get("/pending-refunds", (c) => {
  const includeSettled = c.req.query("includeSettled") === "1";
  const entries = listPendingRefunds({ includeSettled });
  return c.json({ ok: true, data: { health: pendingRefundsHealth(), count: entries.length, entries } });
});

/**
 * POST /api/ops/pending-refunds/retry
 *
 * Run one retry pass now instead of waiting for the timer — after a Stripe
 * outage clears, or to confirm a dashboard refund is recognised.
 */
ops.post("/pending-refunds/retry", async (c) => {
  const outcomes = await retryPendingRefunds(liveRefundGateway);
  console.log(`[ops] pending-refund retry run by hand: ${JSON.stringify(outcomes)}`);
  return c.json({ ok: true, data: { outcomes, health: pendingRefundsHealth() } });
});

/**
 * POST /api/ops/pending-refunds/:sessionId/resolve
 *
 * The buyer was made whole another way (dashboard refund without our marker,
 * bank transfer, a dispute that went their way). Clears the alarm for that
 * row; `by` is required for the same reason as the email ledger — an alarm
 * cleared by nobody is an alarm nobody owns.
 */
ops.post("/pending-refunds/:sessionId/resolve", async (c) => {
  const sessionId = c.req.param("sessionId");
  const body = (await c.req.json().catch(() => null)) as { by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  if (!resolvePendingRefund(sessionId, by)) {
    return c.json({ ok: false, error: "No open pending refund for that session" }, 404);
  }
  console.log(`[ops] pending refund ${sessionId} marked resolved by ${by}`);
  return c.json({ ok: true, data: { resolved: true, health: pendingRefundsHealth() } });
});

/**
 * GET /api/ops/unfinished-sales
 *
 * Paid sales whose fulfilment never finished - the rows behind `unfinishedSales` on /api/health -
 * with what the chain says about each mint:
 *   recorded / minted  tickets exist: redeliver, or with `emailed` they arrived - check the rest, then resolve
 *   not-minted         no ticket exists: refund in Stripe (that closes the row by itself); read `why` first
 *   none-sent          nothing was ever signed for it: the same
 *   unknown            look again shortly. Still unknown after an hour: refunding is safe, since the keys
 *                      of those tickets died with the process and nobody can show one - except on ledger
 *                      version 3, where the server finishes these by itself every two minutes and `redeliver`
 *                      does it now: refund only what `why` says cannot be finished
 * A refund by hand returns WoCo's fee as well, as the automatic one does.
 * `ended`: sales that are over and whose mint turned out otherwise (`paidOrders` on /api/health);
 * resolve one once it is dealt with.
 */
ops.get("/unfinished-sales", async (c) => {
  return c.json({ ok: true, data: { health: liveUnfinishedSalesHealth(), sales: await listUnfinishedSales(), ended: paidOrderProblems() } });
});

const opsText = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** POST /api/ops/unfinished-sales/:sessionId/redeliver { by } - new codes, emailed to the address the buyer paid with. */
ops.post("/unfinished-sales/:sessionId/redeliver", async (c) => {
  const sessionId = c.req.param("sessionId");
  const by = opsText(((await c.req.json().catch(() => null)) as { by?: unknown } | null)?.by, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required - who actioned this?" }, 400);
  const f = await finishNow(sessionId);
  if (f) {
    console.log(`[ops] unfinished sale ${sessionId} finished by ${by}: ${f.kind === "done" ? "done" : f.why}`);
    return f.kind === "done"
      ? c.json({ ok: true, data: { finished: true } })
      : c.json({ ok: false, error: `Not finished yet: ${f.why}`, code: "NOT_YET" }, 409);
  }
  const r = await redeliverSale(sessionId, by);
  console.log(`[ops] unfinished sale ${sessionId} redelivered by ${by}: ${r.ok ? JSON.stringify(r.data) : r.code}`);
  return r.ok ? c.json(r) : c.json({ ok: false, error: r.error, code: r.code }, r.status);
});

/** POST /api/ops/unfinished-sales/:sessionId/resolve { by, reason } - dealt with another way. Moves no money. */
ops.post("/unfinished-sales/:sessionId/resolve", async (c) => {
  const sessionId = c.req.param("sessionId");
  const body = (await c.req.json().catch(() => null)) as { by?: unknown; reason?: unknown } | null;
  const by = opsText(body?.by, 100);
  const reason = opsText(body?.reason, 500);
  if (!by || !reason) return c.json({ ok: false, error: "`by` and `reason` are required" }, 400);
  const r = resolveUnfinishedSale(sessionId, by, reason);
  if (r === "none") return c.json({ ok: false, error: "No unfinished sale for that session" }, 404);
  if (r === "running") return c.json({ ok: false, error: "This sale is still being fulfilled" }, 409);
  if (r === "not-persisted") return c.json({ ok: false, error: "Could not be recorded" }, 503);
  console.log(`[ops] unfinished sale ${sessionId} resolved by ${by}: ${reason}`);
  return c.json({ ok: true, data: { resolved: true, health: liveUnfinishedSalesHealth() } });
});

/**
 * GET /api/ops/resales
 *
 * Resold tickets somebody is still owed on, and those that need a person. `owes` on a `manual`
 * row says who: the seller their ticket's price (`refundMinor`), or the buyer their share
 * (`unwindMinor`), on that side's payment. `take-over` makes an alarmed `owed` or `buyer-owed` row
 * `manual`, for one we can never finish (a disconnected account). `retry` is for a Stripe that was
 * down; after two refunds that failed, or a closed card, it comes straight back: refund it by hand
 * and resolve it. Look for a refund in Stripe before making one by hand. One paid by hand, in Stripe or otherwise, is RESOLVED, never retried: Stripe
 * cannot tell us that refund was this one, and it would be paid twice. Refunded in Stripe: give
 * its `refundId` (re_...), or it reads as the organiser's and counts against the rest of the order.
 */
ops.get("/resales", (c) => c.json({ ok: true, data: { health: resalesHealth(), resales: openResales() } }));

/** POST /api/ops/resales/:id/{take-over,retry,resolve} { by, reason, refundId? } - see above. `resolve` moves no money. */
ops.post("/resales/:id/:what{take-over|retry|resolve}", async (c) => {
  const { id, what } = c.req.param();
  const body = (await c.req.json().catch(() => null)) as { by?: unknown; reason?: unknown; refundId?: unknown } | null;
  const by = opsText(body?.by, 100);
  const reason = opsText(body?.reason, 500);
  if (!by || !reason) return c.json({ ok: false, error: "`by` and `reason` are required" }, 400);
  const refundId = opsText(body?.refundId, 100);
  if (refundId && (what !== "resolve" || !/^(re|pyr)_\w+$/.test(refundId))) return c.json({ ok: false, error: "`refundId` is a Stripe refund id, given to `resolve`" }, 400);
  const r = what === "take-over" ? handOver(id, by) : decideManual(id, what === "retry" ? { retry: true } : { by, reason, ...(refundId ? { refundId } : {}) });
  if (r === "none") return c.json({ ok: false, error: "No resale waiting for an operator under that id" }, 404);
  if (r === "running") return c.json({ ok: false, error: "This refund is being worked on now: try again in a minute" }, 409);
  if (r === "not-persisted") return c.json({ ok: false, error: "Could not be recorded" }, 503);
  console.log(`[ops] resale ${id}: ${what} by ${by}: ${reason}`);
  return c.json({ ok: true, data: { health: resalesHealth() } });
});

/**
 * GET /api/ops/ticket-sales
 *
 * Sales whose tickets a refund has voided, or that carry a partial refund
 * above our own — the rows behind `ticketSales` on /api/health (#645 part C).
 * Stripe ids, amounts and slots only; no buyer data lives in this store.
 */
ops.get("/ticket-sales", (c) => {
  const entries = listFlaggedSales();
  return c.json({ ok: true, data: { health: ticketSalesHealth(), count: entries.length, entries } });
});

/**
 * POST /api/ops/ticket-sales/:sessionId/acknowledge-partial-refund
 *
 * An operator has looked at a partial refund (the organiser refunded part of an
 * order, which policy does not provide for) and dealt with it. Clears the alarm
 * for this amount only; a larger partial refund later alarms again. The tickets
 * stay valid either way — a partial refund never voids.
 */
ops.post("/ticket-sales/:sessionId/acknowledge-partial-refund", async (c) => {
  const sessionId = c.req.param("sessionId");
  const body = (await c.req.json().catch(() => null)) as { by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  const result = acknowledgePartialRefund(sessionId, by);
  if (result === "none") return c.json({ ok: false, error: "No partial refund on that sale" }, 404);
  if (result === "not-persisted") {
    return c.json({ ok: false, error: "The sale record could not be written - see compliancePersistence on /api/health" }, 503);
  }
  console.log(`[ops] partial refund on ${sessionId} acknowledged by ${by}`);
  return c.json({ ok: true, data: { acknowledged: true, health: ticketSalesHealth() } });
});

/**
 * POST /api/ops/buyer-contact - body `{ sessionId, email }`.
 * `/api/health` `buyerContacts` is red: an address the organiser corrected is missing from the
 * Stripe payment or was never sealed for them. Give it back (the organiser has it): only the very one recorded is taken.
 */
ops.post("/buyer-contact", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown; email?: unknown } | null;
  if (typeof body?.sessionId !== "string" || typeof body.email !== "string") return c.json({ ok: false, error: "`sessionId` and `email` are required" }, 400);
  const out = await restoreBuyerContact(body.sessionId, body.email.trim());
  if (out === "restored") return c.json({ ok: true });
  if (out === "not-that-address") return c.json({ ok: false, error: "That is not the address recorded for this order" }, 409);
  if (out === "erased") return c.json({ ok: false, error: "This order was erased, or that can't be read right now" }, 409);
  if (out === "busy") return c.json({ ok: false, error: "This order is being resent or replaced - retry in a minute" }, 409);
  return c.json({ ok: false, error: "A copy could not be made - see the logs" }, 502);
});

/**
 * POST /api/ops/payouts/:sessionId/reopen   { by }
 *
 * Put a voided payout entry back under the release sweep (#781). Before #781 a
 * sale that a refund took below zero was voided, and the fees Stripe kept on it
 * dropped out of the arithmetic, so every later payout on that account was
 * short and deferred for ever. Reopened, the next sweep re-reads the sale from
 * Stripe and nets what it is really worth into the account's next payout. Only
 * a void can be reopened; this moves no money itself.
 */
ops.post("/payouts/:sessionId/reopen", async (c) => {
  const sessionId = c.req.param("sessionId");
  const body = (await c.req.json().catch(() => null)) as { by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  const entry = reopenVoid(sessionId);
  if (!entry) return c.json({ ok: false, error: "No voided payout entry for that session" }, 404);
  console.log(`[ops] payout entry ${sessionId} (${entry.stripeAccountId}) reopened by ${by}`);
  return c.json({ ok: true, data: { reopened: true, stripeAccountId: entry.stripeAccountId, status: entry.status } });
});

/**
 * GET /api/ops/payouts/unledgered
 *
 * Charges carrying our fee with no payout-ledger row (#805): the buyer may have
 * no ticket, and the account's surplus is held. Each clears itself once the sale
 * is ledgered or refunded in full; refund the buyer in Stripe, or resolve below.
 */
ops.get("/payouts/unledgered", (c) => {
  return c.json({ ok: true, data: { open: listOpenUnledgeredSales(), health: unledgeredSalesHealth() } });
});

/**
 * POST /api/ops/payouts/unledgered/:chargeId/resolve   { by, reason }
 *
 * The buyer was made whole another way (a chargeback the bank decided, a partial
 * refund by hand), so the sale no longer holds its account's surplus. Moves no money.
 */
ops.post("/payouts/unledgered/:chargeId/resolve", async (c) => {
  const chargeId = c.req.param("chargeId");
  const body = (await c.req.json().catch(() => null)) as { by?: string; reason?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  const reason = (body?.reason || "").trim().slice(0, 300);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  if (!reason) return c.json({ ok: false, error: "`reason` is required — how was the buyer made whole?" }, 400);
  const sale = resolveUnledgeredSale(chargeId, by, reason);
  if (!sale) return c.json({ ok: false, error: "No open unledgered sale for that charge" }, 404);
  console.log(`[ops] unledgered sale ${chargeId} (${sale.account}) resolved by ${by}: ${reason}`);
  return c.json({ ok: true, data: { resolved: true, account: sale.account, health: unledgeredSalesHealth() } });
});

// ---------------------------------------------------------------------------
// Referral earnings (#12) - rules in docs/REFERRAL_EARNINGS.md. These routes
// move no money: payouts are sent by hand, then recorded here.
// ---------------------------------------------------------------------------

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const CURRENCY_RE = /^[a-z]{3}$/;
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;
const NETWORK_RE = /^[a-z0-9-]{2,32}$/;
const ASSET_RE = /^[A-Za-z0-9.]{2,16}$/;
const DECIMAL_RE = /^\d{1,18}(\.\d{1,18})?$/;
const SESSION_RE = /^cs_[A-Za-z0-9_]{1,200}$/;

function field(body: Record<string, unknown> | null, name: string, max = 300): string {
  const v = body?.[name];
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

/**
 * GET /api/ops/referral-earnings[?referrer=0x…]
 *
 * Every referrer's statement, derived now: one Stripe read per referred sale.
 * `dueMinor` is what a payout made now settles.
 */
ops.get("/referral-earnings", async (c) => {
  const referrer = (c.req.query("referrer") || "").toLowerCase();
  if (referrer && !ADDRESS_RE.test(referrer)) return c.json({ ok: false, error: "`referrer` must be an address" }, 400);
  const statement = await computeReferralEarnings(liveEarningsReads);
  const referrers = referrer ? statement.referrers.filter((r) => r.referrer === referrer) : statement.referrers;
  return c.json({ ok: true, data: { ...statement, referrers, journal: referralJournalHealth() } });
});

/**
 * POST /api/ops/referral-earnings/payouts
 *   { by, referrer, currency, amountMinor, network, asset, sentAmount, txHash, fxRate?, paidAt?, note? }
 *
 * Records a stablecoin payout ALREADY SENT to the referrer's own account address.
 * Refused if `amountMinor` exceeds what is due now (less is fine: the rest stays
 * owed); the server freezes the payable lines.
 */
ops.post("/referral-earnings/payouts", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const by = field(body, "by", 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  const referrer = field(body, "referrer").toLowerCase();
  const currency = field(body, "currency").toLowerCase();
  const txHash = field(body, "txHash").toLowerCase();
  const network = field(body, "network");
  const asset = field(body, "asset");
  const sentAmount = field(body, "sentAmount");
  const fxRate = field(body, "fxRate");
  const paidAt = field(body, "paidAt");
  const note = field(body, "note");
  const amountMinor = body?.amountMinor;
  if (!ADDRESS_RE.test(referrer)) return c.json({ ok: false, error: "`referrer` must be an address" }, 400);
  if (!CURRENCY_RE.test(currency)) return c.json({ ok: false, error: "`currency` must be an ISO code" }, 400);
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return c.json({ ok: false, error: "`amountMinor` must be a positive whole number" }, 400);
  }
  if (!TX_HASH_RE.test(txHash)) return c.json({ ok: false, error: "`txHash` must be a transaction hash" }, 400);
  if (!NETWORK_RE.test(network)) return c.json({ ok: false, error: "`network` is required, e.g. arbitrum-one" }, 400);
  if (!ASSET_RE.test(asset)) return c.json({ ok: false, error: "`asset` is required, e.g. USDC" }, 400);
  if (!DECIMAL_RE.test(sentAmount)) return c.json({ ok: false, error: "`sentAmount` must be a decimal amount" }, 400);
  if (fxRate && !DECIMAL_RE.test(fxRate)) return c.json({ ok: false, error: "`fxRate` must be a decimal" }, 400);
  if (paidAt && !Number.isFinite(Date.parse(paidAt))) return c.json({ ok: false, error: "`paidAt` must be a date" }, 400);
  const result = await recordReferralPayout(
    {
      referrer,
      currency,
      amountMinor,
      network,
      asset,
      sentAmount,
      txHash,
      by,
      ...(fxRate ? { fxRate } : {}),
      ...(paidAt ? { paidAt: new Date(paidAt).toISOString() } : {}),
      ...(note ? { note } : {}),
    },
    { reads: liveEarningsReads, append: appendJournal, newId: () => `rp_${randomUUID()}` },
  );
  if (!result.ok) return c.json({ ok: false, error: result.error }, result.status);
  console.log(`[ops] referral payout ${result.record.id}: ${amountMinor} ${currency} to ${referrer} (${txHash}) recorded by ${by}`);
  return c.json({ ok: true, data: { payout: result.record } });
});

/**
 * POST /api/ops/referral-earnings/withholds   { by, scope, key, reason }
 *
 * Hold back earnings (ToS §9: self-referral, fraudulent sales, a breach):
 * `referrer` = all of a referrer's, `referee` = those from one organiser's
 * sales, `sale` = one Checkout Session. Held earnings stay on the statement.
 */
ops.post("/referral-earnings/withholds", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const by = field(body, "by", 100);
  const scope = field(body, "scope");
  const reason = field(body, "reason");
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  if (!reason) return c.json({ ok: false, error: "`reason` is required" }, 400);
  if (scope !== "referrer" && scope !== "referee" && scope !== "sale") {
    return c.json({ ok: false, error: "`scope` must be referrer, referee or sale" }, 400);
  }
  const key = scope === "sale" ? field(body, "key") : field(body, "key").toLowerCase();
  if (scope === "sale" ? !SESSION_RE.test(key) : !ADDRESS_RE.test(key)) {
    return c.json({ ok: false, error: scope === "sale" ? "`key` must be a Checkout Session id" : "`key` must be an address" }, 400);
  }
  const record: WithholdRecord = { kind: "withhold", id: `rw_${randomUUID()}`, scope, key, reason, by, at: new Date().toISOString() };
  if (!appendJournal(record)) return c.json({ ok: false, error: "The payout journal could not be written - nothing was recorded" }, 503);
  console.log(`[ops] referral withhold ${record.id} (${scope} ${key}) by ${by}: ${reason}`);
  return c.json({ ok: true, data: { withhold: record } });
});

/** POST /api/ops/referral-earnings/withholds/:id/lift   { by, reason } */
ops.post("/referral-earnings/withholds/:id/lift", async (c) => {
  const withholdId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const by = field(body, "by", 100);
  const reason = field(body, "reason");
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  if (!reason) return c.json({ ok: false, error: "`reason` is required" }, 400);
  if (!activeWithholds().some((w) => w.id === withholdId)) {
    return c.json({ ok: false, error: "No active withhold with that id" }, 404);
  }
  const record: LiftRecord = { kind: "lift", id: `rl_${randomUUID()}`, withholdId, reason, by, at: new Date().toISOString() };
  if (!appendJournal(record)) return c.json({ ok: false, error: "The payout journal could not be written - nothing was recorded" }, 503);
  console.log(`[ops] referral withhold ${withholdId} lifted by ${by}: ${reason}`);
  return c.json({ ok: true, data: { lift: record } });
});

/**
 * POST /api/ops/events/:id/cancel   { by }
 *
 * The platform cancels an event and refunds every buyer (#644) — for an
 * organiser who has vanished. Same core as the organiser's button; the charges
 * are direct charges on the organiser's account, which the platform can refund.
 */
ops.post("/events/:id/cancel", async (c) => {
  const eventId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as { by?: string; force?: boolean } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  // "The organiser vanished" is exactly when their feed may be unreadable, so the
  // feed is only used to find the organiser; the pinned creator (#670) is the
  // fallback, and `force` cancels an id neither knows (refunds still come from
  // the sale records, never from the feed). With no creator there is no account
  // to expire open checkouts on: a buyer who pays after this is refunded at
  // fulfilment instead.
  const event = await getEvent(eventId).catch(() => null);
  const creator = event?.creatorAddress ?? getRecordedFeedSigner(eventId)?.creatorAddress;
  if (!creator && body?.force !== true) {
    return c.json({ ok: false, error: "Event not found - pass force: true to cancel it anyway" }, 404);
  }
  const result = cancelEvent(
    {
      eventId,
      by: `ops:${by}`,
      organiserAccount: creator ? getStripeAccount(creator.toLowerCase())?.stripeAccountId : undefined,
      ...(event?.title ? { title: event.title } : {}),
    },
    liveCancelEventDeps,
  );
  if (!result.ok) return c.json({ ok: false, error: "The cancellation could not be saved" }, 503);
  console.warn(`[ops] event ${eventId} cancelled by ${by}`);
  return c.json({ ok: true, data: { created: result.created, cancellation: result.cancellation } });
});

// A rebuild writes the snapshot to Swarm, so tests swap these out rather than
// reach a bee.
let directoryRebuild = { schedule: scheduleSnapshotRebuild, full: rebuildSnapshotFull };

export function _setDirectoryRebuildForTest(fake: typeof directoryRebuild): void {
  directoryRebuild = fake;
}

/**
 * GET /api/ops/directory — every event the public directory lists, by its stored card title.
 * `complete` false: the listing file did not load and the builder has not restored it yet, so
 * events the public directory still shows can be missing here.
 */
ops.get("/directory", (c) => {
  const listed = listedEventIds().map((eventId) => ({ eventId, title: getListingSeed(eventId)?.title ?? null }));
  return c.json({ ok: true, data: { count: listed.length, listed, complete: !needsRestoreFromSnapshot() } });
});

/**
 * POST /api/ops/events/:id/unlist   { by }
 *
 * The platform takes an event out of the public directory. Same effect as the
 * organiser's own unlist: the listing flag is cleared and the event can be listed
 * again. Never by editing the listing file: an empty one (with no pending file
 * beside it) unlists every event at the next rebuild.
 *
 * While the listing is incomplete (its file did not load and the builder has not
 * restored it yet) "no row" is not "not listed": the event can be in the public
 * directory, and the restore would give it a listed row. The takedown is
 * recorded all the same, as a row the restore never writes over, and the answer
 * says so (`recorded`), since nobody can say yet whether it was listed.
 */
ops.post("/events/:id/unlist", async (c) => {
  const eventId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as { by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  const wasListed = isListedForSnapshot(eventId);
  const unknown = !wasListed && needsRestoreFromSnapshot();
  if (!wasListed && !unknown) return c.json({ ok: true, data: { eventId, wasListed: false } });
  setListed(eventId, false);
  directoryRebuild.schedule(eventId);
  console.warn(`[ops] event ${eventId} unlisted by ${by}${unknown ? " (listing incomplete: recorded ahead of the restore)" : ""}`);
  return c.json({ ok: true, data: { eventId, wasListed, ...(unknown ? { recorded: true } : {}) } });
});

/**
 * POST /api/ops/sent-sites/turn-off   { by, link }
 *
 * Ends the link of a website sent to somebody (lib/sent-site). What was sent is sealed, so there is
 * nothing to look at here: the link is how a person who got one says which.
 */
ops.post("/sent-sites/turn-off", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { by?: unknown; link?: unknown } | null;
  const by = opsText(body?.by, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
  const secret = sentSecretIn(opsText(body?.link, 2_000));
  if (!secret) return c.json({ ok: false, error: "`link` is the whole link the person was sent" }, 400);
  const { id } = sentSiteKeys(secret);
  const done = removeSent(id, null);
  if (done === "not-saved") return c.json({ ok: false, error: "Not deleted: the link still works" }, 503);
  if (done === "missing") return c.json({ ok: false, error: "No sent website under that link: it has run out or was turned off" }, 404);
  console.warn(`[ops] sent website ${id} turned off by ${by}`);
  return c.json({ ok: true, data: { id } });
});

/**
 * POST /api/ops/sent-sites/clear-help   { by, olderThanDays }
 *
 * Deletes the websites that came with a request for help and are at least that many days old (0: all
 * of them). Everybody who asks shares one room, so somebody can fill it: `/api/health` `sentSites.help`.
 * Whoever asked keeps their own copy, and their message is in our inbox.
 */
ops.post("/sent-sites/clear-help", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { by?: unknown; olderThanDays?: unknown } | null;
  const by = opsText(body?.by, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
  const days = body?.olderThanDays;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 30) return c.json({ ok: false, error: "`olderThanDays` is a whole number from 0 (all of them) to 30" }, 400);
  const deleted = clearHelp(days * 24 * 60 * 60_000);
  console.warn(`[ops] ${deleted} websites sent for help, ${days} days old or more, deleted by ${by}`);
  return c.json({ ok: true, data: { deleted, help: sentSitesHealth().help } });
});

/** GET /api/ops/content-reports[?state=open|closed] - reports and complaints, newest first. Holds reporters' addresses. */
ops.get("/content-reports", (c) => {
  const state = c.req.query("state");
  if (state !== undefined && state !== "open" && state !== "closed") return c.json({ ok: false, error: "`state` is open or closed" }, 400);
  return c.json({ ok: true, data: { health: contentReportsHealth(), reports: listReports(state) } });
});

/**
 * POST /api/ops/content-reports/:id/close   { by, outcome, note? }
 *
 * Records the decision; it removes nothing by itself. `note` says why, for an appeal.
 */
ops.post("/content-reports/:id/close", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { by?: unknown; outcome?: unknown; note?: unknown } | null;
  const by = typeof body?.by === "string" ? body.by.trim().slice(0, 100) : "";
  if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
  const outcome = REPORT_OUTCOMES.find((o) => o === body?.outcome) as ReportOutcome | undefined;
  if (!outcome) return c.json({ ok: false, error: `\`outcome\` is one of ${REPORT_OUTCOMES.join(", ")}` }, 400);
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 2_000) : "";
  const closed = closeReport(c.req.param("id"), by, outcome, note);
  if (!closed.ok) {
    if (closed.why === "not-saved") return c.json({ ok: false, error: "Not saved to disk: the report is still open" }, 503);
    return c.json({ ok: false, error: closed.why === "missing" ? "No report with that reference" : "Already closed" }, closed.why === "missing" ? 404 : 409);
  }
  console.log(`[ops] content report ${closed.report.id} closed by ${by}: ${outcome}`);
  return c.json({ ok: true, data: { report: closed.report, health: contentReportsHealth() } });
});

// Reaches Stripe, Swarm and the gateway, so tests swap it.
let takedownDeps: TakedownDeps = liveTakedownDeps;
export function _setTakedownDepsForTest(fake: TakedownDeps | null): void {
  takedownDeps = fake ?? liveTakedownDeps;
}

const takedownKind = (x: unknown): TakedownKind | undefined => TAKEDOWN_KINDS.find((k) => k === x);
/** Each is looked at while the operator waits. */
const MAX_NAMED_REFS = 50;
const REFS_TEXT = `\`refs\` is a list of at most ${MAX_NAMED_REFS} Swarm addresses`;
function namedRefs(body: Record<string, unknown> | null): string[] | null {
  const refs = body?.refs ?? [];
  return Array.isArray(refs) && refs.length <= MAX_NAMED_REFS && refs.every((h) => typeof h === "string") ? cleanRefs(refs as string[]) : null;
}
const KINDS_TEXT = `\`kind\` is one of ${TAKEDOWN_KINDS.join(", ")}`;

/** GET /api/ops/takedowns - what is down now, and any file the gateway refuses that nothing here denies. */
ops.get("/takedowns", (c) =>
  c.json({ ok: true, data: { health: { ...takedownsHealth(), gateway: gatewayDenyHealth() }, takedowns: listTakedowns(), gatewayExtras: gatewayExtras() } }));

/**
 * POST /api/ops/takedowns/preview   { kind: event|site|account|ref, id, refs? }
 *
 * What it is, whose, what it has sold and what money is still held; its pictures, and any other files
 * named in `refs`, each with what to know about it first. Changes nothing. Its `confirm` goes into the
 * takedown: a takedown is always of something somebody has just looked at.
 */
ops.post("/takedowns/preview", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const kind = takedownKind(body?.kind);
  if (!kind) return c.json({ ok: false, error: KINDS_TEXT }, 400);
  const refs = namedRefs(body);
  if (!refs) return c.json({ ok: false, error: REFS_TEXT }, 400);
  const p = await previewTakedown(kind, typeof body?.id === "string" ? body.id : "", takedownDeps, refs);
  return p ? c.json({ ok: true, data: p }) : c.json({ ok: false, error: `Not a valid ${kind} id` }, 400);
});

/**
 * POST /api/ops/takedowns   { kind, id, by, reason, confirm, picture: "down"|"leave", report?, note?, refs? }
 *
 * Down at once and until put back. It cancels and refunds nothing: for a scam, cancel the event in
 * the same sitting (`/events/:id/cancel`). `picture` is asked for when the preview lists any; `refs` adds
 * other files to refuse on our gateway, the same ones as in the preview.
 */
ops.post("/takedowns", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const kind = takedownKind(body?.kind);
  const [id, by, reason, confirm, report] = [field(body, "id", 100), field(body, "by", 100), field(body, "reason", 40), field(body, "confirm", 20), field(body, "report", 20)];
  if (!kind) return c.json({ ok: false, error: KINDS_TEXT }, 400);
  if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
  if (report && !getReport(report)) return c.json({ ok: false, error: "No report with that reference" }, 404);
  const refs = namedRefs(body);
  if (!refs) return c.json({ ok: false, error: REFS_TEXT }, 400);
  const done = await takeDown({ kind, id, by, reason, confirm, note: field(body, "note", 2_000), picture: field(body, "picture", 10), refs, ...(report ? { report } : {}) }, takedownDeps);
  if (!done.ok) return c.json({ ok: false, error: done.error }, done.status);
  return c.json({ ok: true, data: { created: done.created, takedown: done.row, gatewayTold: done.gatewayTold, picturesLeft: done.picturesLeft, notes: done.notes } });
});

/** POST /api/ops/takedowns/restore   { kind, id, by, note } - put it back, and say why. */
ops.post("/takedowns/restore", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const kind = takedownKind(body?.kind);
  const [by, note] = [field(body, "by", 100), field(body, "note", 2_000)];
  if (!kind) return c.json({ ok: false, error: KINDS_TEXT }, 400);
  if (!by || !note) return c.json({ ok: false, error: "`by` and `note` are required — who decided this, and why?" }, 400);
  const done = await putBack(kind, field(body, "id", 100), by, note, takedownDeps, stillHidden);
  if (!done.ok) return c.json({ ok: false, error: done.error }, done.status);
  return c.json({ ok: true, data: { stillRefused: done.stillRefused, stillHidden: done.stillHidden } });
});

/** POST /api/ops/takedowns/gateway-release   { by, ref } - let the gateway serve a file nothing here denies. */
ops.post("/takedowns/gateway-release", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const by = field(body, "by", 100);
  const ref = canonicalId("ref", field(body, "ref", 80));
  if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
  if (!ref) return c.json({ ok: false, error: "`ref` is a 64-character Swarm address" }, 400);
  const released = await takedownDeps.releaseFromGateway([ref]);
  if (released.length === 0) return c.json({ ok: false, error: "Not released: a takedown still needs it, or the gateway did not answer" }, 409);
  console.warn(`[ops] gateway serves ${ref} again, by ${by}`);
  return c.json({ ok: true, data: { ref } });
});

/** POST /api/ops/directory/rebuild   { by } — a full reconcile now, instead of waiting for the 30-minute timer. */
ops.post("/directory/rebuild", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  // Otherwise the rebuild is a silent no-op and this would answer "rebuilt".
  if (!directoryPublishingEnabled()) {
    return c.json({ ok: false, error: "This server does not rebuild the directory (DIRECTORY_PUBLISH=off)" }, 409);
  }
  try {
    await directoryRebuild.full();
  } catch (err) {
    return c.json({ ok: false, error: `Rebuild failed: ${(err as Error).message}` }, 502);
  }
  console.log(`[ops] directory rebuilt by ${by}`);
  return c.json({ ok: true, data: { listed: listedEventIds().length } });
});

/** GET /api/ops/cancellations — every cancelled event and its refund rows (Stripe ids and amounts only). */
ops.get("/cancellations", (c) => {
  return c.json({ ok: true, data: { health: cancellationsStoreHealth(), cancellations: listCancellations() } });
});

/** POST /api/ops/cancellations/run — one refund pass now, instead of waiting for the timer. */
ops.post("/cancellations/run", async (c) => {
  const outcome = await kickCancellationRefunds(liveCancellationRefundDeps);
  return c.json({ ok: true, data: { outcome, health: cancellationsStoreHealth() } });
});

/**
 * POST /api/ops/cancellations/:eventId/:sessionId/resolve   { by }
 *
 * The buyer was made whole another way (a bank transfer, a dispute that went
 * their way). Clears that row's alarm and lets the event's payouts settle.
 */
ops.post("/cancellations/:eventId/:sessionId/resolve", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required — who actioned this?" }, 400);
  const result = resolveRefundRow(c.req.param("eventId"), c.req.param("sessionId"), by);
  if (result === "none") return c.json({ ok: false, error: "No such refund row" }, 404);
  if (result === "not-persisted") {
    return c.json({ ok: false, error: "The cancellation record could not be written - see eventCancellations on /api/health" }, 503);
  }
  return c.json({ ok: true, data: { resolved: true, health: cancellationsStoreHealth() } });
});

/** Tests only — clears the failed-attempt window between cases. */
export function _resetOpsLockoutForTest(): void {
  failedAttempts = [];
}

// ---------------------------------------------------------------------------
// Sender pacing (#619)
// ---------------------------------------------------------------------------

/**
 * GET /api/ops/sender-pacing — every sender's state, rung, 7-day counts and
 * bounce subtypes. Hash-free. The subtypes are what an operator reads before a
 * lift: a stop made of `OnAccountSuppressionList` bounces cost the account
 * nothing (SES does not count them) and is usually safe to lift.
 */
ops.get("/sender-pacing", (c) => c.json({ ok: true, data: { senders: listForOps() } }));

/**
 * POST /api/ops/sender-pacing/:sender/lift and /stop — body `{ by, reason }`.
 * Both required and both logged: a stop lifted by nobody in particular is a
 * decision nobody owns. A lift also resets the evidence window, so the batch
 * that caused the stop cannot re-cause it.
 */
for (const action of ["lift", "stop"] as const) {
  ops.post(`/sender-pacing/:sender/${action}`, async (c) => {
    const sender = c.req.param("sender").toLowerCase();
    if (!isValidSenderId(sender)) return c.json({ ok: false, error: "Not a sender id" }, 400);
    const body = (await c.req.json().catch(() => null)) as { by?: string; reason?: string } | null;
    const by = (body?.by || "").trim().slice(0, 100);
    const reason = (body?.reason || "").trim().slice(0, 500);
    if (!by || !reason) {
      return c.json({ ok: false, error: "`by` and `reason` are required — who decided this, and why?" }, 400);
    }
    const state = action === "lift" ? liftSender(sender, by, reason) : stopSender(sender, by, reason);
    console.log(`[ops] Sender ${sender} ${action === "lift" ? "lifted" : "stopped"} by ${by}: ${reason}`);
    return c.json({ ok: true, data: { sender, state } });
  });
}

/**
 * GET /api/ops/attendee-batch — the attendee batch ledger (#546): which batch
 * takes new orders, how full its fullest bucket is, orders by state, and why
 * checkout would refuse right now (null = it would not).
 */
ops.get("/attendee-batch", (c) => {
  let stamper: string | null = null;
  try {
    stamper = attendeeStamperAddress();
  } catch {
    // Reported through checkoutRefusal below.
  }
  return c.json({
    ok: true,
    data: { stamper, checkoutRefusal: attendeeCheckoutRefusal(), ledger: attendeeLedgerStatus() },
  });
});

/**
 * POST /api/ops/attendee-batch/register — body `{ batchId, fresh: true, by }`.
 * `fresh` asserts nothing was ever stamped into this batch under a ledger we no
 * longer hold. A batch whose ledger was lost must never be registered again:
 * its used slots cannot be told apart from free ones, and reusing one evicts a
 * live order. Buy a new batch instead.
 */
ops.post("/attendee-batch/register", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { batchId?: string; fresh?: boolean; by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by || typeof body?.batchId !== "string") return c.json({ ok: false, error: "`batchId` and `by` are required" }, 400);
  if (body.fresh !== true) return c.json({ ok: false, error: "`fresh: true` is required - see the route comment" }, 400);
  try {
    const result = await registerAttendeeBatch(body.batchId, true);
    console.log(`[ops] attendee batch ${body.batchId} registered by ${by} (depth ${result.chain.depth}, immutable ${result.chain.immutable})`);
    return c.json({ ok: true, data: result });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

/** POST /api/ops/attendee-batch/activate — body `{ batchId, by }`. New orders go there. */
ops.post("/attendee-batch/activate", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { batchId?: string; by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by || typeof body?.batchId !== "string") return c.json({ ok: false, error: "`batchId` and `by` are required" }, 400);
  try {
    setActiveBatch(body.batchId);
    console.log(`[ops] attendee batch ${body.batchId} activated by ${by}`);
    return c.json({ ok: true, data: { checkoutRefusal: attendeeCheckoutRefusal(), ledger: attendeeLedgerStatus() } });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

/**
 * POST /api/ops/attendee-batch/refresh — body `{ by, batchId? }` (default: the
 * active batch). Re-reads the batch's TTL from chain. Run it after a top-up:
 * checkout refuses an hour before the recorded expiry, and the hourly refresh
 * would otherwise take up to an hour to notice.
 */
ops.post("/attendee-batch/refresh", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { batchId?: string; by?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required" }, 400);
  try {
    const result = await refreshAttendeeBatch(typeof body?.batchId === "string" ? body.batchId : undefined);
    if (!result) return c.json({ ok: false, error: "No active attendee batch" }, 404);
    console.log(`[ops] attendee batch ${result.batchId} TTL refreshed by ${by}: expires ${result.expiresAt}`);
    return c.json({ ok: true, data: { ...result, checkoutRefusal: attendeeCheckoutRefusal() } });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 502);
  }
});

/**
 * POST /api/ops/attendee-batch/orders/:root/burn — body `{ by, reason }`.
 * Erases one order from Swarm (every chunk's slot overwritten). Irreversible.
 * Resumable: calling it again finishes an interrupted burn.
 *
 * A buyer's ticket-receipt root (kind "holding") goes the same way, stored or not, and
 * its record in `.data/holding-receipts/` is deleted whole: this is a data-subject
 * request, so even the public values the buyer's own erase would keep go too.
 */
ops.post("/attendee-batch/orders/:root/burn", async (c) => {
  const root = c.req.param("root").toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(root)) return c.json({ ok: false, error: "Not an order reference" }, 400);
  const body = (await c.req.json().catch(() => null)) as { by?: string; reason?: string } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  const reason = (body?.reason || "").trim().slice(0, 500);
  if (!by || !reason) return c.json({ ok: false, error: "`by` and `reason` are required - who decided this, and why?" }, 400);
  // An unreadable ledger loads empty: every stored order would read "not found", and a
  // receipt record deleted on that answer was the only pointer to a box still on Swarm.
  if (!ledgerReadable()) {
    return c.json({ ok: false, error: "The attendee ledger is unreadable - see /api/health; no erasure until restored" }, 503);
  }
  if (!isPersisting()) {
    return c.json({ ok: false, error: "The sale records are unreadable - see /api/health; no erasure until restored" }, 503);
  }
  try {
    const receipt = holdingByBoxRoot(root);
    const out = await eraseOrder(root, { by: "request" });
    // The receipt's record goes only once its box can no longer be stored or served.
    const receiptGone = () => {
      if (!receipt) return null;
      try {
        deleteHolding(receipt.sessionId);
        return true;
      } catch (err) {
        console.error(`[ops] receipt record ${receipt.sessionId} not deleted:`, (err as Error).message);
        return false;
      }
    };
    switch (out.kind) {
      case "in-flight":
        return c.json({ ok: false, error: "This order is being stored right now - retry in a minute and it will be burned" }, 409);
      case "hold-not-deleted":
        return c.json({ ok: false, error: "The held order could not be deleted - see compliancePersistence on /api/health" }, 503);
      case "not-found":
        // A receipt never stored is tombstoned, never "not found": this one was stored,
        // and the ledger (restored from an older backup?) has lost its slots.
        if (receipt) {
          console.error(`[ops] receipt box ${root} was stored but the attendee ledger has no record of it - nothing erased`);
          return c.json({ ok: false, error: "This receipt box was stored, but the attendee ledger has no record of it - restore the ledger before erasing" }, 503);
        }
        return c.json({ ok: false, error: "No attendee order with that reference" }, 404);
      case "deleted-before-store": {
        const deleted = receiptGone();
        console.log(`[ops] attendee order ${root} (held, never stored) deleted by ${by} (${reason})`);
        return c.json({ ok: true, data: { root, state: "deleted-before-store", burnedAt: null, ...(deleted !== null ? { receiptRecordDeleted: deleted } : {}) } });
      }
      case "burned": {
        const deleted = out.record.state === "burned" ? receiptGone() : null;
        console.log(`[ops] attendee order ${root} burn by ${by} (${reason}): ${out.record.state}`);
        return c.json({
          ok: true,
          data: { root, state: out.record.state, burnedAt: out.record.burnedAt ?? null, ...(deleted !== null ? { receiptRecordDeleted: deleted } : {}) },
        });
      }
    }
  } catch (err) {
    console.error(`[ops] attendee order ${root} burn by ${by} failed:`, (err as Error).message);
    return c.json({ ok: false, error: (err as Error).message }, 502);
  }
});

/**
 * GET /api/ops/attendee-batch/retention/preview?limit=N - what the order-answer
 * retention sweep (#547) would do now, erasing nothing: every order not yet
 * erased with its onchain end, period, due date and the action or the reason it
 * is kept, plus totals and the SOC uploads a run would make. Read this before
 * raising the limit or switching ORDER_RETENTION_SWEEP to live.
 */
ops.get("/attendee-batch/retention/preview", async (c) => {
  const limit = retentionLimit(c.req.query("limit"));
  if (limit === null) return c.json({ ok: false, error: `\`limit\` must be an integer from 1 to ${RETENTION_MAX_LIMIT}` }, 400);
  const run = await previewOrderRetention(limit === undefined ? {} : { limit });
  if (run.refused !== null) return c.json({ ok: false, error: run.refused }, 503);
  const totals = { erase: 0, wait: 0, skip: 0, byReason: {} as Record<string, number> };
  for (const it of run.items) {
    totals[it.action]++;
    if (it.reason) totals.byReason[it.reason] = (totals.byReason[it.reason] ?? 0) + 1;
  }
  const { mode, limit: runLimit, socUploads, paceMs } = run.summary;
  return c.json({
    ok: true,
    data: {
      mode,
      limit: runLimit,
      totals,
      socUploads,
      paceMs,
      estimatedSeconds: Math.round((Math.max(0, totals.erase - 1) * paceMs) / 1000),
      items: run.items,
    },
  });
});

/**
 * POST /api/ops/attendee-batch/retention/run - body `{ by, limit? }`. A run now
 * in the configured mode: dry-run decides and erases nothing; live erases up to
 * `limit` due orders (default ORDER_RETENTION_LIMIT), oldest first, through the
 * same erase as a request. First live run: limit 1, on an order the preview
 * shows first, then check it reads erased before raising the limit.
 */
ops.post("/attendee-batch/retention/run", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { by?: string; limit?: unknown } | null;
  const by = (body?.by || "").trim().slice(0, 100);
  if (!by) return c.json({ ok: false, error: "`by` is required" }, 400);
  const limit = retentionLimit(body?.limit === undefined ? undefined : String(body.limit));
  if (limit === null) return c.json({ ok: false, error: `\`limit\` must be an integer from 1 to ${RETENTION_MAX_LIMIT}` }, 400);
  console.log(`[ops] order retention run by ${by} (limit ${limit ?? "default"})`);
  const run = await runOrderRetention(limit === undefined ? {} : { limit });
  if (run.refused !== null) return c.json({ ok: false, error: run.refused }, run.why === "stores" ? 503 : 409);
  return c.json({ ok: true, data: { summary: run.summary, due: run.items.filter((it) => it.daysOverdue !== null) } });
});

/** undefined = use the configured limit; null = not a valid limit. */
function retentionLimit(raw: string | undefined): number | undefined | null {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= RETENTION_MAX_LIMIT ? n : null;
}

/**
 * POST /api/ops/attendee-batch/lookup — body `{ email }` or `{ emailHash }`.
 * One person's attendee orders, for an access or erasure request (#546): every
 * ledger record under their email hash, any state, plus paid orders still held
 * for storage and ticket-receipt boxes not yet stored (`receipts`). POST so an
 * address never sits in a URL or an access log; only the hash comes back. Feed
 * each `root` to `.../orders/:root/burn` to erase.
 */
ops.post("/attendee-batch/lookup", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { email?: unknown; emailHash?: unknown } | null;
  const emailHash =
    typeof body?.emailHash === "string"
      ? body.emailHash.trim().toLowerCase()
      : typeof body?.email === "string" && body.email.trim()
        ? hashEmail(body.email)
        : "";
  if (!/^[0-9a-f]{64}$/.test(emailHash)) {
    return c.json({ ok: false, error: "Give `email`, or `emailHash` as 64 hex characters" }, 400);
  }
  // "No orders" from a store we cannot read would be a false answer to a data subject.
  if (!ledgerReadable() || heldOrdersHealth().unreadable || holdingStoreUnreadable()) {
    return c.json({ ok: false, error: "The attendee ledger, held orders or ticket receipts are unreadable - see /api/health; no answer until restored" }, 503);
  }
  const row = (root: string, record: OrderRecord, resentTo: boolean) => ({
    root,
    state: record.state,
    kind: record.kind,
    eventId: record.eventId ?? null,
    organiser: record.organiser ?? null,
    createdAt: record.createdAt,
    burnedAt: record.burnedAt ?? null,
    resentTo,
  });
  const orders = ordersForEmailHash(emailHash).map(({ root, record }) => row(root, record, false));
  // A ticket an organiser resent to this address (#983): its order was bought under the
  // address typed at checkout, so it is found through the sale, never by its own hash.
  const known = new Set(orders.map((o) => o.root));
  for (const sale of salesResentTo(emailHash)) {
    const root = sale.orderRef;
    const record = root ? getOrderRecord(root) : null;
    if (!root || !record || known.has(root)) continue;
    known.add(root);
    orders.push(row(root, record, true));
  }
  const held = paidUnstored()
    .filter((o) => o.emailHash === emailHash)
    .map((o) => ({ root: o.root, eventId: o.eventId ?? null, paidAt: o.paidAt ?? null }));
  // Ticket-receipt boxes not on the ledger yet (their store has not started): they live
  // only in `.data/holding-receipts/`. A stored one is already in `orders` (kind "holding").
  const receipts = holdingsForEmailHash(emailHash)
    .filter((r) => !known.has(r.issued!.boxRoot) && !getOrderRecord(r.issued!.boxRoot))
    .map((r) => ({ root: r.issued!.boxRoot, kind: "holding" as const, eventId: r.eventId, issuedAt: r.issued!.issuedAt }));
  return c.json({ ok: true, data: { emailHash, orders, held, receipts } });
});

export { ops };
