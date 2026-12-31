/**
 * /api/broadcasts — the chunked job API that replaced inline broadcast sending.
 *
 * WHY CHUNKED. The organiser's contact list is sealed to their own key and
 * decrypted in their browser, so the recipients can only ever arrive from the
 * client. Taking them as one array in one request is what capped a broadcast at
 * whatever fits in an HTTP timeout. Against a job id
 * (`POST /jobs` → `POST /jobs/:id/chunk` → `POST /jobs/:id/start`) there is no
 * per-request ceiling, and the same shape works unchanged if sealed lists later
 * arrive in pages — so it does not force the list-cap decision (#101) either
 * way.
 *
 * ONE SURFACE, TWO KINDS. `marketing` mails an imported audience;
 * `event` mails the attendees of one event. They differ only in who may be
 * mailed and what bounds it, and both end up in the same worker through the
 * same compliance path (`sendMarketingBatch` — suppression, RFC 8058 headers,
 * provenance footer, postal address, all unconditional).
 *
 * WHERE THE GATES RUN. Per-RECIPIENT gates run per chunk, at upload:
 * membership of the imported list, or of the event's attendee snapshot.
 * Per-BROADCAST gates — the hourly rate window and the daily send cap — run at
 * `start`, under the organiser mutex, because that is the last moment before
 * anything is sent and the first at which the total is known.
 *
 * THE DRAIN NEVER TAKES THAT MUTEX. `withOrgLock` is a promise chain: anything
 * queued behind a 28-minute occupant waits 28 minutes. Holding it across a
 * drain would hang the organiser's own list, suppress and check calls until
 * Cloudflare killed them. It is held for gate-check + reserve + state-flip only.
 *
 * PACING (#619), marketing only. Each recipient is classified at upload as a
 * contact the organiser has already reached through us, or one new to the
 * platform; the new ones are released in hourly batches by the worker. The
 * route's part is the classification, the start gate (a stopped or fully
 * paused sender cannot start), and the hold bound on the payload.
 */

import { Hono } from "hono";
import { eventRefusal } from "../lib/takedown/gate.js";
import { MAILABLE_EMAIL_RE } from "@woco/shared";
import type { AppEnv } from "../types.js";
import { requireAuth, requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { hashEmail } from "../lib/event/claim-service.js";
import { getEventForOwner } from "../lib/event/service.js";
import { getAttendeeEmailHashes } from "../lib/event/attendee-emails.js";
import { isVerifiedOrganiser } from "../lib/stripe/verification.js";
import { isServiceNoticeType, serviceNoticeSubject, SERVICE_NOTICE_TYPES } from "@woco/shared";
import { buildServiceNoticeHtml } from "../lib/email/service-notice-email.js";
import { getList, withOrgLock } from "../lib/marketing/list-store.js";
import {
  holdUntil,
  pacingState,
  pacingWindow,
  position as pacingPosition,
} from "../lib/sender-pacing/index.js";
import { pacingNotice } from "../lib/email/pacing-copy.js";
import { pacingStartRefusal, reachedBefore } from "../lib/email/broadcast-pacing.js";
import { batchAllowance } from "@woco/shared";
import { capRemaining, reserveSend } from "../lib/marketing/send-cap.js";
import {
  MARKETING_SENDER_UNCONFIGURED,
  MARKETING_SENDER_UNCONFIGURED_CODE,
  resolveMarketingFrom,
} from "../lib/marketing/sending-domain-store.js";
import { getFromAddress } from "../lib/email/client.js";
import { RateWindow } from "../lib/marketing/rate-window.js";
import { checkEmailProviderConfig } from "../lib/email/send.js";
import { kickDrainWorker, settleReservation } from "../lib/email/drain-worker.js";
import {
  appendChunk,
  attendeeSnapshot,
  BroadcastJobError,
  cancelJob,
  createJob,
  getJob,
  isTerminal,
  listJobsForOrg,
  markReserved,
  MAX_CHUNK_RECIPIENTS,
  MAX_JOB_RECIPIENTS,
  sealAndQueue,
  withJobLock,
  type BroadcastJob,
  type BroadcastJobKind,
  type JobRecipient,
} from "../lib/email/broadcast-jobs.js";

const broadcastJobs = new Hono<AppEnv>();

/** Unchanged from the inline routes: 2 marketing / 5 attendee broadcasts an hour. */
const MARKETING_PER_HOUR = 2;
const EVENT_PER_HOUR = 5;
const RATE_WINDOW_MS = 3_600_000;
const marketingRate = new RateWindow(MARKETING_PER_HOUR, RATE_WINDOW_MS);
const eventRate = new RateWindow(EVENT_PER_HOUR, RATE_WINDOW_MS);

// The former per-request caps (1,000 marketing, 500 attendee) existed only
// because the send ran inside the request; with a queue they measure nothing.
// What bounds a broadcast now is who may be mailed — the attendee snapshot, or
// the organiser's own stored list — and MAX_JOB_RECIPIENTS, which the job store
// derives from the single list-cap constant rather than inventing a second one.

/** What the organiser is shown. No plaintext, and no `html` — they wrote it. */
function jobView(job: BroadcastJob) {
  return {
    jobId: job.id,
    kind: job.kind,
    ...(job.eventId ? { eventId: job.eventId } : {}),
    state: job.state,
    subject: job.subject,
    createdAt: job.createdAt,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    expiresAt: job.expiresAt,
    accepted: job.accepted,
    sent: job.sent,
    suppressed: job.suppressed,
    failed: job.failed,
    skipped: job.skipped,
    ...(job.serviceType ? { serviceType: job.serviceType } : {}),
    /**
     * How many recipients carrying an active suppression mark were ADMITTED to
     * this send, which only a service notice can do (#60 item 1). Not a subset
     * of `sent` and does not reconcile against it: the count is taken at the
     * gate, so a crossing whose message then failed is still counted (#391).
     * Surfaced per job rather than only counted internally because this is the
     * number that has to be answerable afterwards — to the recipient, to a
     * mailbox provider, or to a regulator asking why someone who unsubscribed
     * was mailed. Present only when it happened, so it reads as an event rather
     * than a metric.
     */
    ...(job.crossed ? { crossed: job.crossed } : {}),
    remaining: Math.max(0, job.accepted - job.sent - job.suppressed - job.failed),
    chunkCount: job.state === "draft" ? job.chunkCount : job.pChunks + job.uChunks,
    drainedChunks: job.nextP + job.nextU,
    // The paced split (#619): who went straight away and who goes in batches.
    proven: job.proven,
    unproven: job.unproven,
    sentProven: job.sentProven,
    sentUnproven: job.sentUnproven,
    ...(job.waiting ? { waiting: job.waiting } : {}),
    ...(job.reason ? { reason: job.reason } : {}),
    ...(job.resumeOf ? { resumeOf: job.resumeOf } : {}),
    ...(job.errors.length ? { errors: job.errors.slice(0, 10) } : {}),
    /**
     * Failed recipients are absent from `sentHashes`, so resuming this job
     * retries exactly the remainder. That is the remediation path — the stored
     * errors are hash-prefixed and tell the organiser nothing they can act on
     * directly, by design.
     */
    resumable: isTerminal(job) && job.state !== "cancelled" && job.sent < job.accepted,
  };
}

/** Ownership is checked here, never inferred from the job id. */
function ownedJob(id: string, org: string): BroadcastJob | null {
  const job = getJob(id);
  return job && job.org === org.toLowerCase() ? job : null;
}

function jobErrorStatus(code: string): 400 | 404 | 409 {
  if (code === "NOT_FOUND") return 404;
  if (code === "INCOMPLETE" || code === "NOT_DRAFT") return 409;
  return 400;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

broadcastJobs.post("/jobs", requireAuth, async (c) => {
  const org = c.get("parentAddress").toLowerCase();
  const body = c.get("body") as Record<string, unknown>;

  // The ACTIVE provider's config, not Resend's. Post-cutover, checking for
  // RESEND_API_KEY would 500 every broadcast while SES sends perfectly well.
  const providerConfig = checkEmailProviderConfig();
  if (!providerConfig.ok) {
    return c.json(
      { ok: false, error: `Email is not configured (${providerConfig.missing.join(", ")})` },
      500,
    );
  }

  const kind = body.kind as BroadcastJobKind;
  if (kind !== "marketing" && kind !== "event") {
    return c.json({ ok: false, error: "kind must be 'marketing' or 'event'" }, 400);
  }

  // A resume inherits the prior job's delivered set, so it must be the SAME
  // organiser's job — otherwise a stranger's job id would seed one broadcast's
  // skip list from another's, which is both a leak and a way to silently
  // suppress recipients.
  const resumeOf = typeof body.resumeOf === "string" ? body.resumeOf : undefined;
  let prior: BroadcastJob | null = null;
  if (resumeOf) {
    prior = ownedJob(resumeOf, org);
    if (!prior) return c.json({ ok: false, error: "No such broadcast to resume" }, 404);
    if (!isTerminal(prior)) {
      return c.json({ ok: false, error: "That broadcast is still running" }, 409);
    }
    if (prior.kind !== kind) {
      return c.json({ ok: false, error: "Cannot resume a broadcast of a different kind" }, 400);
    }
  }

  // A resume is the SAME message, always: the content comes from the job being
  // resumed and anything supplied is ignored. Two reasons. The client cleared
  // its compose box the moment the first job queued — it has nothing left to
  // send — and, more importantly, a resume carries the prior job's delivered
  // set as a skip list. Letting a different body ride that skip list would be a
  // way to send a message while silently excluding chosen recipients.
  // A service notice is the one message allowed past a marketing unsubscribe
  // (#60 item 1), so the organiser chooses a CATEGORY from a fixed list and
  // writes a note — nothing more. Subject and body are composed below from the
  // event's own title; an unknown category is refused rather than ignored,
  // because ignoring it would silently downgrade a cancellation to an ordinary
  // broadcast that the people who most need it never receive.
  const serviceType = prior
    ? prior.serviceType
    : isServiceNoticeType(body.serviceType)
      ? body.serviceType
      : undefined;
  if (!prior && body.serviceType !== undefined && !serviceType) {
    return c.json(
      { ok: false, error: `Unknown notice type. Must be one of: ${SERVICE_NOTICE_TYPES.join(", ")}` },
      400,
    );
  }
  if (serviceType && kind !== "event") {
    return c.json({ ok: false, error: "Only event broadcasts can be sent as a service notice" }, 400);
  }

  const note = typeof body.note === "string" ? body.note.trim() : "";
  let subject = prior ? prior.subject : typeof body.subject === "string" ? body.subject.trim() : "";
  let htmlBody = prior ? prior.html : typeof body.htmlBody === "string" ? body.htmlBody : "";

  if (serviceType && !prior) {
    if (!note || note.length > 5_000) {
      return c.json({ ok: false, error: "A note is required (max 5000 chars)" }, 400);
    }
  } else {
    if (!subject || subject.length > 200) {
      return c.json({ ok: false, error: "Subject required (max 200 chars)" }, 400);
    }
    if (!htmlBody || htmlBody.length > 50_000) {
      return c.json({ ok: false, error: "Body required (max 50KB)" }, 400);
    }
  }

  let fromDisplayName: string;
  let job: BroadcastJob;

  if (kind === "marketing") {
    // Sending on WoCo's reputation requires a Stripe-verified organiser (#59).
    // Attendee mail is deliberately NOT gated this way — see the event branch.
    if (!(await isVerifiedOrganiser(org))) {
      return c.json(
        {
          ok: false,
          error:
            "Connect and verify a Stripe account to send marketing (free — it verifies your identity and protects everyone's deliverability)",
          code: "STRIPE_VERIFICATION_REQUIRED",
        },
        403,
      );
    }
    // A stopped or fully paused sender has nothing that could go, so refuse
    // before the client uploads a single recipient. `start` checks again: the
    // state can change while the upload runs.
    const refusal = pacingStartRefusal(org);
    if (refusal) {
      return c.json({ ok: false, error: refusal.message, code: refusal.code }, refusal.status);
    }
    fromDisplayName = prior
      ? prior.fromDisplayName
      : typeof body.fromName === "string" ? body.fromName.trim() : "";
    if (!fromDisplayName || fromDisplayName.length > 100) {
      return c.json({ ok: false, error: "fromName required (max 100 chars)" }, 400);
    }
    if (!getList(org)) {
      return c.json({ ok: false, error: "Import an audience before broadcasting" }, 400);
    }
    // FAIL CLOSED (#96). An imported list is cold mail — its complaint and
    // bounce rates are exactly what burns a sending domain — so it must never
    // ride the transactional address that delivers everyone's tickets. Refuse
    // BEFORE createJob so no draft, no reservation and no chunk state is minted
    // for a send that cannot legitimately happen.
    const marketingFrom = resolveMarketingFrom(org);
    if (!marketingFrom) {
      return c.json(
        { ok: false, error: MARKETING_SENDER_UNCONFIGURED, code: MARKETING_SENDER_UNCONFIGURED_CODE },
        503,
      );
    }
    job = createJob({
      org,
      kind,
      subject,
      html: htmlBody,
      fromDisplayName,
      fromAddress: marketingFrom,
      ...(resumeOf ? { resumeOf } : {}),
    });
  } else {
    const eventId = typeof body.eventId === "string" ? body.eventId : "";
    if (!eventId) return c.json({ ok: false, error: "eventId required" }, 400);
    // What the organiser writes is what was stopped. WoCo's own notices (a cancellation, a refund) still go.
    const removed = eventRefusal(eventId);
    if (removed) return c.json(removed.body, removed.status);

    const event = await getEventForOwner(eventId, org);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    if (event.creatorAddress.toLowerCase() !== org) {
      return c.json({ ok: false, error: "Only the event organiser can send broadcasts" }, 403);
    }

    // Membership is proven against the attendee index, appended at Stripe
    // fulfilment from the verified purchase email (#387). Stripe verification
    // is deliberately NOT consulted here: it is an abuse gate for mailing
    // STRANGERS, and after the index there are no strangers to mail — every
    // recipient is either a proven ticket-holder or rejected. Gating attendee
    // mail on it would deny an unverified organiser the ability to say "your
    // event is cancelled", which is the attendee harm MARKETING_COMPLIANCE.md
    // promises not to cause.
    const { hashes, unverifiableSeries } = getAttendeeEmailHashes(event, eventId);

    if (serviceType && !prior) {
      // Composed HERE, from the event's own title — the organiser controls the
      // note and nothing that frames it. See lib/email/service-notice-email.ts.
      subject = serviceNoticeSubject(serviceType, event.title);
      htmlBody = buildServiceNoticeHtml({
        type: serviceType,
        eventTitle: event.title,
        heading: subject,
        note,
      });
    }

    fromDisplayName = event.title;
    // The event lane KEEPS the transactional fallback that the marketing lane
    // above refuses, and the asymmetry is deliberate. These recipients consented
    // by buying a ticket, so complaint risk is near zero; and the message this
    // path carries is "the venue moved" or "the event is cancelled", which an
    // organiser must be able to send whatever state WoCo's marketing env is in.
    // Refusing here would turn a platform config gap into attendee harm.
    //
    // Consequence worth knowing when EMAIL_FROM_MARKETING is first set: attendee
    // mail moves off the ticket domain onto the marketing subdomain the same
    // day. That is the right lane, but it means the least-warmed identity starts
    // carrying the mail that most needs to land — so warm the subdomain on event
    // broadcasts deliberately before any imported list touches it.
    job = createJob({
      org,
      kind,
      eventId,
      subject,
      html: htmlBody,
      fromDisplayName,
      fromAddress: resolveMarketingFrom(org) ?? getFromAddress(),
      attendees: { hashes, hasUnverifiableSeries: unverifiableSeries > 0 },
      ...(serviceType ? { serviceType } : {}),
      ...(resumeOf ? { resumeOf } : {}),
    });
  }

  return c.json({
    ok: true,
    data: { ...jobView(job), maxChunkRecipients: MAX_CHUNK_RECIPIENTS },
  });
});

// ---------------------------------------------------------------------------
// Chunk upload
// ---------------------------------------------------------------------------

broadcastJobs.post("/jobs/:id/chunk", requireAuth, async (c) => {
  const org = c.get("parentAddress").toLowerCase();
  const body = c.get("body") as Record<string, unknown>;
  const job = ownedJob(c.req.param("id"), org);
  if (!job) return c.json({ ok: false, error: "No such broadcast" }, 404);
  const removed = job.eventId ? eventRefusal(job.eventId) : null;
  if (removed) return c.json(removed.body, removed.status);
  // State BEFORE membership. A job killed by a restart would otherwise fall
  // through to the membership check — whose snapshot died with it — and be told
  // its recipients are strangers, which is both false and unactionable.
  if (job.state !== "draft") {
    return c.json(
      {
        ok: false,
        error:
          job.state === "died"
            ? "This broadcast was interrupted before it started. Start a new one."
            : `This broadcast is ${job.state} and is no longer taking recipients.`,
        code: "NOT_DRAFT",
      },
      409,
    );
  }

  const raw = body.recipients;
  if (!Array.isArray(raw) || raw.length === 0) {
    return c.json({ ok: false, error: "At least one recipient required" }, 400);
  }
  if (raw.length > MAX_CHUNK_RECIPIENTS) {
    return c.json(
      { ok: false, error: `Maximum ${MAX_CHUNK_RECIPIENTS} recipients per chunk` },
      400,
    );
  }

  const recipients: JobRecipient[] = [];
  for (const r of raw as Array<{ email?: unknown; name?: unknown }>) {
    const email = typeof r?.email === "string" ? r.email.trim() : "";
    if (!email || !MAILABLE_EMAIL_RE.test(email)) {
      return c.json({ ok: false, error: `Invalid email: ${String(r?.email)}` }, 400);
    }
    recipients.push({ email, ...(typeof r.name === "string" ? { name: r.name } : {}) });
  }

  if (job.accepted + recipients.length > MAX_JOB_RECIPIENTS) {
    return c.json(
      { ok: false, error: `A single broadcast cannot exceed ${MAX_JOB_RECIPIENTS} recipients` },
      400,
    );
  }

  // Membership. Rejecting the whole chunk rather than skipping the strangers in
  // it is deliberate: a silent skip would move a consent boundary into a number
  // nobody reads. The count is echoed, never the addresses — that would turn a
  // rejection into an oracle for "does this person hold a ticket".
  //
  // Only the marketing lane is paced; attendee mail goes to proven ticket-holders.
  //
  // The predicate is built ONCE per chunk. Resolving the member set per
  // recipient rebuilds a 20,000-entry Set five hundred times per request.
  const isMember = memberTest(job);
  const unproven = recipients.filter((r) => !isMember(r.email));
  if (unproven.length > 0) {
    return job.kind === "marketing"
      ? c.json(
          {
            ok: false,
            error: `${unproven.length} recipient(s) are not in your imported audience — import them first`,
            code: "RECIPIENTS_NOT_IN_AUDIENCE",
          },
          403,
        )
      : attendeeSnapshot(job.id)?.hasUnverifiableSeries
        ? c.json(
            {
              ok: false,
              error:
                `${unproven.length} of ${recipients.length} recipients are not in our attendee ` +
                `records for this event. Tickets sold before we began recording attendees are not ` +
                `covered — for those, use your marketing audience.`,
              code: "RECIPIENTS_NOT_ATTENDEES",
            },
            403,
          )
        : c.json(
            {
              ok: false,
              error:
                `${unproven.length} of ${recipients.length} recipients have not claimed a ticket for ` +
                `this event. Event broadcasts can only go to your attendees — use your marketing ` +
                `audience for everyone else.`,
              code: "RECIPIENTS_NOT_ATTENDEES",
            },
            403,
          );
  }

  try {
    // Under the job lock: chunk indices are server-assigned and the AES-GCM AAD
    // binds a chunk to its index, so two concurrent uploads racing the numbering
    // would have one silently overwrite the other's recipients.
    const classify = job.kind === "marketing" ? (h: string) => reachedBefore(job.org, h) : undefined;
    const result = await withJobLock(job.id, () => appendChunk(job.id, recipients, hashEmail, classify));
    return c.json({ ok: true, data: result });
  } catch (err) {
    if (err instanceof BroadcastJobError) {
      return c.json({ ok: false, error: err.message, code: err.code }, jobErrorStatus(err.code));
    }
    throw err;
  }
});

/**
 * Who this job may mail. Resolved once, then applied per recipient.
 *
 * Marketing reads the organiser's stored list index; event reads the attendee
 * snapshot taken when the job was created. Both are point-in-time by design —
 * the organiser is mailing the audience as it stood when they pressed send.
 */
function memberTest(job: BroadcastJob): (email: string) => boolean {
  if (job.kind === "marketing") {
    const members = new Set(getList(job.org)?.emailHashes ?? []);
    return (email) => members.has(hashEmail(email));
  }
  const snapshot = attendeeSnapshot(job.id);
  // Snapshot lost to a restart. The job is dead and the guard above has already
  // said so, but fail closed rather than waving recipients through.
  if (!snapshot) return () => false;
  return (email) => snapshot.hashes.has(hashEmail(email));
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

broadcastJobs.post("/jobs/:id/start", requireAuth, async (c) => {
  const org = c.get("parentAddress").toLowerCase();
  const body = c.get("body") as Record<string, unknown>;
  const job = ownedJob(c.req.param("id"), org);
  if (!job) return c.json({ ok: false, error: "No such broadcast" }, 404);
  const removed = job.eventId ? eventRefusal(job.eventId) : null;
  if (removed) return c.json(removed.body, removed.status);

  // The client states what it uploaded and we refuse on mismatch. Without this
  // a lost chunk POST — a flaky connection, a closed tab — produces a job that
  // drains, completes and reports success while a whole chunk of people were
  // never mailed. "Told 'sent' for mail that never went" is the failure this
  // work exists to eliminate; it would be a poor showing to rebuild it here.
  const chunkCount = Number(body.chunkCount);
  const totalRecipients = Number(body.totalRecipients);
  if (!Number.isInteger(chunkCount) || !Number.isInteger(totalRecipients)) {
    return c.json(
      { ok: false, error: "chunkCount and totalRecipients are required to start a broadcast" },
      400,
    );
  }

  const rate = job.kind === "marketing" ? marketingRate : eventRate;
  const perHour = job.kind === "marketing" ? MARKETING_PER_HOUR : EVENT_PER_HOUR;

  try {
    // Rate window, daily cap and the state flip together, so two concurrent
    // starts cannot both pass a check the other invalidates. Nothing slow runs
    // in here — the drain happens on the worker, outside the lock.
    const outcome = await withOrgLock(org, () => {
      // Pacing first, so a sender with nothing that could go does not spend the
      // hourly window or the daily cap on it (see `pacingStartRefusal`).
      if (job.kind === "marketing" && job.state === "draft") {
        const refusal = pacingStartRefusal(org);
        if (refusal) return { rejected: refusal.message, status: refusal.status, code: refusal.code } as const;
      }

      if (rate.isLimited(org)) {
        return { rejected: `Rate limit exceeded (${perHour} broadcasts per hour)`, status: 429 } as const;
      }

      if (job.kind === "marketing") {
        // The cap has to bind BEFORE a half-hour send begins, so the whole
        // accepted count is reserved up front and corrected to what actually
        // went out when the job finishes (see reserveSend).
        const listSize = getList(org)?.emailHashes.length ?? 0;
        const remaining = capRemaining(org, listSize);
        if (job.accepted > remaining) {
          return {
            rejected: `Daily marketing send cap reached (${remaining} of your daily allowance remaining). Try a smaller batch or wait.`,
            status: 429,
          } as const;
        }
      }

      // `sealAndQueue` is idempotent, but everything after it is not: a client
      // retry after a lost response — or a second tab — would otherwise burn
      // the hourly window again AND append a second reservation under the same
      // jobId, only the first of which `reconcileReservation` can find. Do the
      // side effects only on the transition.
      const wasDraft = job.state === "draft";
      const queued = sealAndQueue(
        job.id,
        { chunkCount, totalRecipients },
        job.kind === "marketing" && job.unproven > 0 ? { holdUntil: holdUntil(org, job.unproven) } : {},
      );
      if (wasDraft) {
        rate.record(org);
        if (queued.kind === "marketing") {
          reserveSend(org, queued.accepted, queued.id);
          markReserved(queued, queued.accepted);
        }
      }
      return { queued } as const;
    });

    if ("rejected" in outcome) {
      return c.json(
        { ok: false, error: outcome.rejected, ...("code" in outcome ? { code: outcome.code } : {}) },
        outcome.status,
      );
    }

    // Start draining now rather than on the next tick — an organiser watching
    // the progress bar should see it move immediately.
    kickDrainWorker();
    console.log(
      `[broadcasts] queued job=${outcome.queued.id} kind=${outcome.queued.kind} ` +
        `org=${org} recipients=${outcome.queued.accepted}`,
    );
    return c.json({ ok: true, data: jobView(outcome.queued) });
  } catch (err) {
    if (err instanceof BroadcastJobError) {
      return c.json({ ok: false, error: err.message, code: err.code }, jobErrorStatus(err.code));
    }
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Status / cancel
// ---------------------------------------------------------------------------

/**
 * Where the caller stands on the pacing ladder, for the composer's estimate
 * ("your 1,000 new contacts go out over about 10 hours") and its notice when
 * sending is paused. Counts and times only.
 */
broadcastJobs.get("/pacing", requireAuthEvenIfBlocked, (c) => {
  const org = c.get("parentAddress").toLowerCase();
  const now = Date.now();
  const state = pacingState(org, now);
  const pos = pacingPosition(org, now);
  const allowance = batchAllowance(pos);
  const notice = pacingNotice(state, pacingWindow(org, now));
  return c.json({
    ok: true,
    data: {
      state: state.kind,
      ...(state.kind === "held" ? { scope: state.scope } : {}),
      ...(notice ? { notice } : {}),
      position: pos,
      rung: allowance.rung,
      batchSize: allowance.size,
      dayRemaining: allowance.dayRemaining,
    },
  });
});

broadcastJobs.get("/jobs", requireAuthEvenIfBlocked, (c) => {
  const org = c.get("parentAddress").toLowerCase();
  return c.json({ ok: true, data: { jobs: listJobsForOrg(org).map(jobView) } });
});

broadcastJobs.get("/jobs/:id", requireAuthEvenIfBlocked, (c) => {
  const job = ownedJob(c.req.param("id"), c.get("parentAddress"));
  if (!job) return c.json({ ok: false, error: "No such broadcast" }, 404);
  return c.json({ ok: true, data: jobView(job) });
});

broadcastJobs.post("/jobs/:id/cancel", requireAuthEvenIfBlocked, (c) => {
  const job = ownedJob(c.req.param("id"), c.get("parentAddress"));
  if (!job) return c.json({ ok: false, error: "No such broadcast" }, 404);
  if (isTerminal(job)) return c.json({ ok: true, data: jobView(job) });

  // Stops what has not been sent. Mail already handed to SES cannot be
  // recalled, and the response says so rather than implying otherwise.
  cancelJob(job);
  // And hands back the unspent allowance. Without this a cancel at 5% leaves
  // the full reservation standing for 24 hours and every later broadcast is
  // refused — the organiser punished for stopping a send they got wrong, which
  // is the same "accounting blocks its own remedy" trap the died/expired paths
  // already close.
  settleReservation(job);
  return c.json({
    ok: true,
    data: {
      ...jobView(job),
      note: `${job.sent} message(s) had already been sent and cannot be recalled.`,
    },
  });
});

export { broadcastJobs };
