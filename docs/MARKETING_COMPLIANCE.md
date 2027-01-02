# Marketing Audience / Email Compliance

Moved out of `CLAUDE.md` (2026-07-27) to keep the always-loaded context small.
Established 2026-07-18. Organiser marketing lists (CSV import from Skiddle/Fatsoma/RA)
+ broadcasts.

**Status (2026-10-05):** Amazon SES is the live provider (Resend stays as the
`EMAIL_PROVIDER` rollback lever); paced first send to new contacts is live (#619, #623); lists
are sealed with X-Wing (#729); organiser sending domains are off (`organiserSendingDomains`).

**GDPR posture: organiser = data controller, WoCo = processor.**

Fee/pricing arithmetic lives in `docs/PRICING_AND_EMAIL.md`. Legal surface lives in
`docs/legal/DATA_INVENTORY.md` and `docs/legal/PRIVACY_POLICY.md`.

---

## Load-bearing facts

- **SUPPRESSION IS THE GUARANTEE**: server-side list keyed by `hashEmail()` HMAC, checked
  inside `sendMarketingBatch` on EVERY non-transactional send — survives CSV re-uploads.
  Per-organiser scope (default) + global (opt-all / bounce / complaint). Swarm deletion is
  hygiene, never the enforcement layer.
- `sendMarketingBatch` (`lib/email/marketing-send.ts`) is the ONLY allowed non-transactional
  send path: suppression + RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post` headers +
  footer (provenance + unsub link + postal address) + a `text/plain` alternative part are
  unconditional. **Ticket emails are transactional — NO unsubscribe on them, ever.**
  Marketing broadcasts (`/api/broadcasts/jobs`, `kind: "marketing"`; the old
  `/api/marketing/broadcast` now answers 410) also hash-check every recipient against the stored list (the
  import wizard's consent warranty, or the buyer's own checkout record, is the only path to a
  sendable address); footer insertion
  only honours a document-final `</body>` (a mid-doc `</body>` can't hide it).
- **FAILS CLOSED on misconfiguration**: refuses to send if `PUBLIC_API_BASE` (unsub links) or
  `MARKETING_POSTAL_ADDRESS` (CAN-SPAM §7704(a)(5)) is unset. Sending non-compliant mail is
  worse than not sending — both are legal breaches that also burn reputation permanently.
- The footer builder (`lib/email/marketing-footer.ts`) is pure and unit-tested
  (`test/marketing-footer.test.ts`). It **HTML-escapes the organiser display name**: unescaped,
  a 60-char name fits `<div style=display:none>` (24 chars, no quotes needed) and would hide
  the unsubscribe link itself, defeating the whole control.
- **REPUTATION SPLIT**: marketing must not share a sending domain with ticket email. Mailbox
  providers score reputation per domain and Gmail/Yahoo cap complaints at 0.3% per domain, so
  one bad campaign puts *ticket* email in spam on event day. `EMAIL_FROM_MARKETING` is the
  seam (`RESEND_FROM_MARKETING` is the legacy alias); it must point at a separate subdomain.
  **It fails closed (#96)**: unset, empty or whitespace refuses platform marketing sends with
  503 rather than falling back to the transactional address, and `/api/health` →
  `email.marketingSender.ok` reports it. The old fallback silently put imported cold lists on
  the ticket domain, which is the exact outcome this rule exists to prevent.
- `/u/:token` = public unsubscribe page (one-click POST tolerant of empty body).
  Token `mu1.*` = HMAC(`EMAIL_HASH_SECRET`-derived key) over `{emailHash, org}`; **NO expiry**
  (an expired unsub link = spam complaint). Rotating `EMAIL_HASH_SECRET` invalidates all
  outstanding unsub links AND changes every emailHash.
- Contact list: sealed CLIENT-SIDE to the organiser's X-Wing key (HPKE sealed box,
  `packages/shared/src/crypto/sealed-box.ts`, bound to the owner by `listSealContext`; same
  box as orders, #729/#730), blob on Swarm
  via `uploadToBytes` `RedundancyLevel.STRONG` (first erasure-coding use), pointer feed
  `woco/marketing/list/{addr}`. Server keeps only emailHashes. Plaintext emails transit
  import/check/broadcast bodies transiently (the client can't compute the server-secret HMAC)
  — hashed-and-discarded.
- **THE SEALED LIST IS GZIPPED BEFORE SEALING** (`sealBoxJsonCompressed` / `openBoxJson`,
  formerly `sealJsonCompressed` / `openJsonAuto`; measured 2026-07-27). Uncompressed, a 20k-contact list is ~4MB of JSON → ~8MB of hex
  ciphertext, which **exceeds `MAX_SEALED_JSON` (6MB) — i.e. a max-size list was
  unstorable**. Gzip puts it near 1MB even with every optional field set. `openBoxJson`
  sniffs the gzip magic number rather than a version field (framing must be decided before
  the payload parses; JSON can never start with `0x1f8b`), so a box sealed uncompressed (no
  `CompressionStream`) still opens — do not replace that sniff with a version check. Columnar encoding was measured and
  rejected: it buys ~6% once gzip has already collapsed the repeated keys.
- The whole list is re-sealed and re-uploaded on EVERY change (`commitList`, and the buyer
  sync below). That is fine at the 20k cap - one ~1MB atomic write, one owner, two writers in
  their browser - and is deliberately NOT the paged/append-only shape the public events
  directory needs. Different problem: one private blob rewritten by its owner vs. a
  many-writer public index. The two writers share a tab lock, and the sync merges onto a
  fresh re-read (below).
- **OPTED-IN BUYERS JOIN THE LIST AUTOMATICALLY** (2026-10-14, replaced the manual "Add from
  your events"). In the organiser's browser - the buyer's email exists only in their sealed
  order, which the retention sweep deletes months after the event (#547), so it runs whenever
  the organiser uses WoCo: on the Audience screen (open + "Check now") and in the background on
  organiser home and event pages, at most once an hour per device (the last start is kept in
  localStorage), only on an account already unlocked with a session - a background run never
  prompts; a "Check now" tap may ask the organiser to confirm it's them. `audience-sync.ts`
  (rules, pure + tested) / `audience-sync.svelte.ts` (wiring).
  - **Cost** (Fable sign-off 2026-10-14): events that ended more than 13 months ago (longest
    retention + 1) are skipped with no request; each other event costs one call to
    `/api/events/:id/orders/count` (a ledger read per series), and `/orders` is read only when
    that count moved. An order that will not open on the device is remembered in the
    per-organiser watermark, not retried every run.
  - Only buyers with a checkout record (consent or soft opt-in), and **never an address in
    `/check`'s `suppressed`** (unsubscribed, declined, bounced, complained, manual), even one
    that also holds a record. Kept answers only, never a health answer (`attendee-drain.ts`).
  - **Deleted contacts stay deleted**: every delete, with or without "also unsubscribe", adds a
    tombstone to the sealed payload's `removed` - `{ h, at }`, `h` = SHA-256 over the organiser's
    address and the lowercased email (not a plain email hash; the address itself is not kept),
    `at` = when it was deleted. The sync re-adds a deleted contact only on an "Email me" consent
    recorded AFTER the deletion (`/check`'s `consentedAt`), which clears the tombstone; a soft
    opt-in after it does not (Fable sign-off 2026-10-14 recommendation). A CSV import clears it
    for the addresses it adds back. No automatic pruning. Sealed with the list, never sent to the
    server. Absent on older lists = none.
  - **Read-merge-write**: the list is re-read and opened just before the write and merged onto
    that; no re-read, no write. Who said yes is asked again after the re-read, and only an address
    both answers clear is added. The write carries the re-read list's `updatedAt` and the server
    refuses it if the list moved since (`ifUpdatedAt`, 409 `LIST_CHANGED`), so a delete in another
    tab or device is never undone; refused once, it retries once from a fresh re-read. The seal
    key is taken at write time and, before the upload, re-confirmed against a fresh read of the
    key-ring anchor (#186). Nothing changed, nothing written.
  - **The Audience screen's own saves** use the same compare-and-swap: each edit (add, change,
    delete) is applied to the list as re-read inside the lock, never to the tab's own copy, so a
    stale tab cannot bring back a deleted contact or wipe a tombstone; refused, the screen reloads
    and says so.
- CSV IMPORT: no source platform (Skiddle/Fatsoma/RA/Eventbrite) publishes an export column
  schema — RA's is promoter-selected per export, so there is no fixed shape at all. Header
  auto-mapping in `csv-import.ts` is therefore a scored GUESS and the wizard always lets a
  human correct it; decoy headers ("Email Opt In") are scored out so a flag can never be
  imported as an address. Logic is pure + unit-tested (`apps/web/test/csv-import.test.ts`);
  the fixtures are representative, not authoritative — a real export is still worth testing.
  `MARKETING_MAX_LIST_EMAILS` (20k, shared) caps a stored list; `/check` is client-batched.
- Mapping step is COLUMN-FIRST (`ColumnMapper.svelte`): the organiser's own columns are the
  objects, each showing real sample values, and a tap assigns a role. Tap, not drag —
  drag targets are unreliable on touch and a `<button>` + listbox gets a11y for free.
  Sample values are the point: a column named "Contact" holding phone numbers is obvious
  from the data and invisible from the header.
- `fullName` is a MAPPING-ONLY pseudo-field — it splits into firstName/lastName at build
  time and never reaches `MarketingContact`. `splitFullName` is deliberately conservative
  (particle-aware surnames, comma form inverted, titles/suffixes stripped); an unreadable
  shape goes wholly to firstName, because a mail addressed to a full name reads fine and an
  invented surname does not.
- **CONSENT COLUMN GATES THE IMPORT**: a row whose mapped consent column reads an explicit
  negative is EXCLUDED and counted in its own manifest bucket, ahead of the dupe checks.
  Blank/unrecognised is `unknown`, NOT refusal — most exports omit the column and treating
  silence as refusal would reject whole legitimate files. The consent warranty on the review
  step remains the legal basis. `consent` is the one field exempt from the shared decoy
  regex (a consent column is supposed to look like a flag) and carries its own guard so a
  consent DATE is not mistaken for the flag.
- Organiser sending domains (OFF: `organiserSendingDomains = false`, routes answer 403
  `FEATURE_OFF`): Resend Domains API, verify-on-demand (no poller);
  `resolveMarketingFrom`: verified org domain → `EMAIL_FROM_MARKETING` → **null** (refuse).
  Only the event-broadcast lane falls back to `EMAIL_FROM`, spelled out at its call site in
  `routes/broadcast-jobs.ts`: those recipients consented by buying a ticket, and "the event
  is cancelled" must be sendable whatever state the platform's email config is in.
  From-domain never bypasses suppression/headers.
- SES webhook `/api/ses/webhook` (SNS, the live path): SNS signature verify UNCONDITIONAL
  (`lib/email/sns-verify.ts`). `Permanent` bounce and complaint → GLOBAL suppression;
  `Transient`/`Undetermined` never suppress. A `not-spam` feedback report is the opposite of
  a complaint and never suppresses (#621, #628). Also feeds the undelivered-ticket ledger and
  pacing counts.
- Resend webhook `/api/resend/webhook` (rollback provider): bounce/complaint → GLOBAL suppression; SDK-bundled
  svix verify UNCONDITIONAL (no `NODE_ENV` gate — a forged bounce = targeted email denial);
  secret unset → acknowledge-and-drop; `svix-id` dedupe.
- **ESP SEAM**: sending lives in `lib/email/` (`send.ts` chokepoint; `ses-provider.ts` and
  the Resend client behind `EMAIL_PROVIDER`). Exception: the switched-off sending-domain routes
  call the Resend Domains API from `routes/marketing.ts`.
- **RESEND APPROVED THE MODEL IN WRITING** (email, 2026-07-29): *"As long as you're
  properly adding Unsubscribe headers, and sending emails that are opted into via the
  email API, this is okay on the transactional plan."* Marketing over `POST /emails` with
  our own compliance layer is sanctioned — the residual policy risk from
  `docs/PRICING_AND_EMAIL.md` §2/§9 is closed. Their two conditions are exactly what
  `sendMarketingBatch` enforces unconditionally (RFC 8058 headers; suppression + consent).
  Note their tiers: Free = **1 sending domain** (verified 2026-07-29 — the "10 on Free"
  figure previously in PRICING_AND_EMAIL §2 was wrong; 10 is Pro), so the marketing
  subdomain split requires the $20/mo Pro plan when an imported list makes it mandatory.
- Marketing caps: 2 broadcasts/hr + `MARKETING_DAILY_CAP` (rolling 24h, default 2000, floored
  at the organiser's stored list size) per organiser; explicit 429, never a silent trim.
- **PACED FIRST SEND (#619)** — `lib/sender-pacing/` (sender-agnostic: a sender, a batch, a hash)
  + numbers in `packages/shared/src/marketing/pacing.ts`. Contacts the organiser has never reached
  through WoCo (no delivery without a hard bounce, no checkout opt-in to them) go in hourly
  batches on Resend's existing-domain warm-up table, per sender: 100/h and 1,000/day on the first
  sending day up to 2,000/h and 10,000/day, last row forever. Proven contacts go at once. The
  server HOLDS the unsent recipients (per-job in-memory key, ≤7 days) so the organiser presses
  Send once. Checks over the last 7 days, on all sends AND on new contacts alone (so proven
  volume cannot dilute a dead import): HOLD at Resend's 4% bounce / 0.08% complaint (floors 4 /
  2), lifts itself; STOP at SES's 10% / 0.5% (floors 10 / 5), sticky until
  `POST /api/ops/sender-pacing/:sender/lift` (`{by, reason}`), which resets the evidence
  baseline. A bounce hold pauses new contacts only; an all-sends complaint hold pauses
  everything. Counted from tagged SES events only (`woco_ctx_job` + `woco_ctx_batch`); complaints
  with a `complaintSubType` (never sent) and `not-spam` never count. Attendee (event) broadcasts
  are never paced. Alarm: `/api/health` `email.senderPacing.ok` (also false when `tagging` is
  false — SES active with no `SES_CONFIGURATION_SET`, so nothing can be counted). A
  new-contacts hold cannot be diluted (no new contacts go while it stands), so it lasts until the
  bad batch leaves the 7-day window; the same operator `lift` clears a HOLD too, and is the remedy
  when a week is too long. Known consequences, deliberately not built yet: proof never expires
  except by re-import, and sending days never decay, so a sender who ramped a year ago starts at
  the top rung.
- ABUSE GATE (#59): marketing broadcast jobs, `/broadcast/test` and `/domain` (create) require
  `isVerifiedOrganiser` (Stripe `charges_enabled`, same as paid events / free hosting) → 403
  `STRIPE_VERIFICATION_REQUIRED`. Adding contacts (`POST /list`, unless the save only removes)
  needs it too since 2026-10-02 (#757): every save stores the list on platform storage.
  Removing, reading, `/check` and suppress stay open; **event broadcasts are
  deliberately ungated** (attendee-relationship mail must not depend on Stripe). UI
  pre-checks via `StripeVerifyGate` in `AudienceScreen`.
- **EVENT BROADCASTS ARE ATTENDEE-ONLY** (2026-07-27; membership source replaced 2026-08-24, #387):
  every recipient is HMAC-hashed and must appear in the event's ATTENDEE INDEX
  (`lib/event/attendee-index.ts`), appended at Stripe fulfilment from the verified purchase
  email. This is what makes the two exemptions above defensible; without it the endpoint reached
  arbitrary addresses outside the consent warranty. Rejections report a COUNT, never the
  addresses (otherwise the error is an oracle for "does this person hold a ticket").
  - The index REPLACED a read of the v1 claimers feeds. Those feeds were deleted with the v1
    rail (#207), which left `getAttendeeEmailHashes` returning an empty set — so for a month
    the check was vacuous in BOTH directions: a Stripe-verified organiser was waved through to
    any address at all (`allowUnproven` → `() => true`), while an unverified organiser matched
    nobody and so could not send "your event is cancelled" to a single attendee, which is the
    exact harm the "deliberately ungated" line above exists to prevent.
  - `allowUnproven` IS DELETED. There is no "cannot prove membership, allow anyway" path, and
    `isVerifiedOrganiser` is deliberately NOT consulted on the event lane: it is an abuse gate
    for mailing strangers, and there are no strangers left to mail.
  - Tickets sold before the index existed are not in it, and cannot be — the plaintext address
    is never stored. `hasUnverifiableSeries` selects honest wording for that case and grants
    nothing.
- **SERVICE NOTICES CROSS A MARKETING UNSUBSCRIBE — CONSENT MARKS ONLY** (#60 item 1). The one
  class of message that reaches a suppressed address on the marketing path. Rationale: WoCo
  already does this for transactional mail (ticket confirmations never consult suppression, see
  above), and the `/u` page tells the person so — *"Stop marketing emails from this organiser…
  Ticket confirmations for events you book are not affected."* The gap was arbitrary: we would
  tell an unsubscribed buyer their ticket exists but not that the event was cancelled.
  - **Crossable (consent facts): `unsub`, `unsub_all`, `declined`.** `unsub_all` included — its
    checkbox says "block all **marketing** email sent via WoCo", so the booking channel was
    explicitly reserved.
  - **Never crossed: `bounce`, `complaint`, `manual`.** The first two are DELIVERABILITY facts,
    not consent — mailing them informs nobody and burns the sending reputation shared by every
    organiser. `manual` is refused because it is OVERLOADED: written both by the organiser's own
    suppress endpoint and by an Art. 17 erasure (`subject-request.ts`). If that ever bites, split
    the source label; do NOT widen the set. Rule lives in `lib/email/service-notice-crossing.ts`
    and fails closed on any source not named there.
  - **The organiser cannot declare a message operational.** They pick one of three fixed
    categories (`cancelled` / `rescheduled` / `venue_changed` — `packages/shared/.../service-notice.ts`)
    and write a plain-text note. The PLATFORM composes the subject and the whole document
    (`lib/email/service-notice-email.ts`), injecting "You're receiving this because you hold a
    ticket for X. This is a service notice about your booking, not marketing." above the note.
    There is deliberately no `other` category — a catch-all is a free-pick flag in a taxonomy's
    clothes. Unlike every other broadcast, `htmlBody` from the client is NOT accepted here.
  - **Three types and no more.** The line is a change that costs the attendee money or sends them
    to the wrong place at the wrong time. A lineup or doors-time change is an ordinary broadcast.
  - **Every crossing is counted**, per job, as `crossed` — never folded into `sent` — and surfaced
    on the job view. A crossing that nobody recorded is not answerable to the person, the mailbox
    provider or a regulator.
  - Service notices still carry the footer, postal address and RFC 8058 one-click unsubscribe.
    The link governs marketing; re-marking an already-marked address is idempotent.
  - **Recipients must be proven ticket-holders** (#387). This is load-bearing: with the event lane
    accepting arbitrary addresses, the crossing would be an unsubscribe-bypass rather than a
    service. Do not decouple these two.
- **TWO CHECKOUT MODES, BUILT AND WIRED ON EVERY SURFACE (2026-10-14).** The organiser's CONFIRMED
  notice sets the mode (`marketingBasis: "own-events"`, absent = consent): consent mode's unticked
  "Email me", or own-events mode's sentence + unticked "Don't email me" (PECR reg. 22(3) soft
  opt-in). claim-status returns `marketingMode`; OrderForm, StripePayPanel and the embed render it
  and send `marketing: { mode, ticked, version, surface }` (the old `marketingConsent` field is
  gone); create-checkout refuses a mode the notice no longer sets (409 `MARKETING_MODE_CHANGED`),
  before anything is held or charged. Wording + versions live in
  `packages/shared/src/legal/consent.ts` (`MARKETING_WORDING`); the server stores the entry for the
  mode + version the page sent, never page text. Never pre-ticked (Planet49, C-673/17). The choice
  rides in tagged session metadata (`marketingMode/Ticked/Version/Surface`) and is recorded at
  fulfilment (`lib/stripe/fulfilment.ts` → `lib/marketing/consent-capture.ts`), only once a ticket
  has landed. Consent → record + lift a `declined`; soft opt-in → a `soft-opt-in` record that never
  lifts any suppression and never replaces a consent record; no → `suppressOrg("declined")`; no keys
  → nothing.
- FOUR CONSENT STATES: `contactConsentState` in `packages/shared/src/marketing/types.ts`
  (`opted-in` | `soft-opt-in` | `imported` | `unsubscribed`), suppression outranking everything,
  consent outranking soft opt-in. `imported` is the one that matters — mailable only on the
  strength of the import warranty, with no per-person evidence. `/check` returns `consented` and
  `softOptIn` (the basis per address); own organiser scope only, so it cannot probe anyone else's.
  A soft-opt-in recipient's footer says they bought a ticket and did not opt out.

---

## Key files

```
apps/server/src/lib/email/marketing-send.ts   # THE non-transactional send path
apps/server/src/lib/email/marketing-footer.ts # pure compliance block + text/plain part
apps/server/src/lib/email/ses-provider.ts     # live provider
apps/server/src/lib/marketing/{suppression-store,consent-store,consent-capture,unsub-token,
                               list-store,send-cap,sending-domain-store,consumed-webhook-events}.ts
apps/server/src/lib/sender-pacing/            # paced first send (#619)
apps/server/src/lib/event/attendee-emails.ts  # who may receive an EVENT broadcast
apps/server/src/routes/{marketing,broadcast,broadcast-jobs,unsubscribe,ses-webhook,resend-webhook}.ts
apps/web/src/lib/creator/audience/{AudienceScreen,CsvImportWizard,ColumnMapper,ConsentLedger,
                                   ContactSearch,ContactDetail,MarketingComposer,
                                   SendingDomainPanel}.svelte
packages/shared/src/legal/consent.ts          # the wording, versioned — single source of truth
apps/web/src/lib/creator/audience/csv-import.ts # PURE: header scoring, name split, consent,
                                                # manifest. All import logic lives here.
apps/web/src/lib/creator/audience/audience-sync.ts # PURE: the automatic buyer add's rules
apps/web/src/lib/creator/audience/audience-sync.svelte.ts # its wiring: syncAudience(), the tab lock
apps/web/src/lib/api/marketing.ts             # client wrappers
packages/shared/src/marketing/types.ts        # MarketingContact, list payload, domain types
packages/shared/src/crypto/compress.ts        # gzip over CompressionStream (no deps)
```

## Emails written in a link

An organiser's own AI can write an email as a link (docs/AI_LINKS.md). It only fills in the composer: who gets it, the
unsubscribe line, the address and the send gates are the same as for one written by hand, and the link's author never sees the
list. What is being written is kept in that browser until it is sent, and nowhere else.

## Gotchas

**The production `RESEND_API_KEY` is send-only** (`restricted_api_key`, verified against the
live API 2026-07-27). Moot while `organiserSendingDomains` is off. `/api/marketing/domain` create/verify calls `domains.create` and will
401 → the route returns 502 and `SendingDomainPanel` is dead in production. Either issue a
full-access key or keep organiser sending domains switched off until SES (which
`docs/PRICING_AND_EMAIL.md` §6 says is the plan anyway — do not onboard organiser domains on
Resend, the DNS re-do is migration debt).

These `.data` stores MUST survive server restarts:

- `.data/marketing-suppression.json` — **losing it = emailing people who unsubscribed, a
  legal breach**
- `.data/marketing-consent.json` — **losing it = no evidence for any checkout opt-in or soft opt-in.
  The contacts survive in the organiser's sealed list; the proof they agreed does not**
- `.data/marketing-lists.json` — each organiser's sealed-list ref, plus the batch it was stamped
  on. A list whose blob can't be found is answered `sealedList: null` with a storage verdict;
  only the organiser's "Start a new list" replaces it, nothing automatic (#1007)
- `.data/marketing-domains.json`
- `.data/marketing-send-log.json`
- `.data/sender-pacing/` — **losing it forgets a stop and resets every sender's ramp**
- `.data/consumed-resend-events.json`
- `.data/consumed-sns-events.json`

---

## Verification gate: fail-open on a Stripe outage

`isVerifiedOrganiser` (`lib/stripe/verification.ts`) falls back to the cached
`onboardingComplete` flag when the Stripe API is unreachable, rather than refusing the send.
That is a deliberate availability choice, documented in the file itself but previously not
here — an organiser mid-event should not lose the ability to mail their own attendees because
Stripe is having a bad afternoon.

The exposure is bounded: the fallback can only re-affirm an account that already completed
onboarding at some point. It cannot admit an organiser who was never verified, and it cannot
bypass suppression, which is re-checked per recipient inside `sendMarketingBatch` regardless.

## Data-subject requests

Art. 15 / Art. 17 servicing is `apps/server/scripts/data-subject-request.ts`
(policy + tests in `lib/marketing/subject-request.ts`). Procedure and the three things
outside its reach: `docs/legal/DATA_INVENTORY.md` §6.

**Suppression marks are never erased** — Art. 17(3)(b): the record of an objection is what
lets the controller keep honouring it. Erasing it would re-expose the person to the
organiser's next contact upload.

## Store durability

`marketing-suppression.json`, `marketing-consent.json` and `marketing-lists.json` are written
through `lib/marketing/persist.ts` — temp-file + fsync + atomic rename, so a crash or full disk
cannot leave a truncated file that the loaders would silently read as "no data". A store that
stops persisting is reported on `GET /api/health` as `compliancePersistence`; alarm on it the
same way as on `payoutSweep.stale`.
