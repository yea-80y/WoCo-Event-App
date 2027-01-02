# Data Inventory — UK GDPR Article 30 Record of Processing Activities

**Status:** verified against source, 2026-07-26; citations re-verified and fee model corrected
2026-08-01; storage, sealing, social and processor entries re-verified 2026-10-05; allocated-seating entries added 2026-11-09. **Not** a draft from memory — every claim below cites the file that makes it true.
Re-verify before each material release.

This is the evidence base. The Privacy Policy, DPA and Organiser Terms all derive from it and must
never claim more (or less) than this document supports.

> **Verification rule:** if you change a data path, change this file in the same commit. A privacy
> policy that describes an architecture we do not have is a misrepresentation to data subjects and
> to the ICO, and is worse than having no policy.

---

## 1. Controller / processor determination

WoCo is **not** a single role. Claiming "we hold no data" across the board would be false and would
not survive scrutiny. The accurate split:

| Processing activity | WoCo's role | Basis |
|---|---|---|
| Attendee order-form answers (name, phone, dietary, custom fields) | **Processor** for the organiser | Organiser defines the fields (`OrderField[]`, set at event creation) and is the only party able to read them. WoCo cannot decrypt — see §4. |
| Attendee email address for ticket delivery | **Processor** for the organiser | Organiser's event, organiser's attendee relationship. WoCo transmits and does not persist plaintext — see §3.2. |
| Organiser's own account data (wallet address, Stripe account link, sub-ENS name, sites) | **Controller** | WoCo determines purposes: operating the platform, billing, abuse prevention. |
| Marketing suppression list (`marketing-suppression.json`) | **Controller** (independent) | WoCo determines it must exist and enforces it *against* organisers. This is deliberate: it is the guarantee that an unsubscribe survives an organiser re-uploading a CSV. |
| Server logs, rate-limit counters, IP addresses | **Controller** | Security and abuse prevention, WoCo's own legitimate interest. |
| Likes / follows (public signed statements on the user's own Swarm feed; server index `social-participants.json`) | **Controller** | WoCo's platform feature; the statements are public. Not onchain - EAS is removed (#475, #476). |
| Referral scheme (issuer-signed confirmations and badges on Swarm; payout journal `referral-payout-journal.json`) | **Controller** | WoCo's own scheme (ToS §9); basis contract. Confirmations and badges name accounts by address only and are permanent (version-0 SOCs). The journal holds referrer address, amounts, network, txHash; kept 6 years as accounting evidence. `docs/REFERRAL_EARNINGS.md` |
| Private ticket receipts (a buyer's proof of purchase, sealed so only the buyer opens it; `holding-receipts/`, `holding` boxes on the attendee batch) | **Controller** | WoCo's own feature for the buyer, not the organiser's order: never filed under the organiser. Kept 12 months after the event's onchain end, or until the buyer erases our copy. Behind `FEATURES.holdingReceiptsAllowed`. woco-ops/spec-receipt-note-20261123.md |
| Card payment data | **Neither** — never touches WoCo | Direct charges on the organiser's Stripe account; card data goes buyer → Stripe. See §5.1. |

**Consequence:** WoCo needs a Privacy Policy (controller-facing), *and* a DPA offered to organisers
(processor-facing). Both. One does not substitute for the other.

### How the incumbents split it

| Platform | Posture |
|---|---|
| **Eventbrite** | Organiser is controller for attendee data, Eventbrite is processor; Eventbrite is controller for organiser accounts and platform analytics. Explicit dual role. |
| **Fatsoma** | Promoter is controller (expressly so for imported lists), Fatsoma is processor for those; "may act as either… depending on the circumstances". Also runs an attendee-first line: *"an attendee's privacy and right to not be spammed will always take priority over an organiser's promotions."* |
| **Skiddle** | **Different model** — Skiddle Ltd is the controller. Buyer data reaches the promoter only on opt-in, and remains "jointly owned by Skiddle Ltd at all times". |

**WoCo follows the Eventbrite/Fatsoma model, not Skiddle's.** Skiddle's posture requires the
platform to read and own the data, which we architecturally cannot do and do not want to.

Our position is *stronger* than all three: they assert a processor role contractually while retaining
technical ability to read everything. We cannot read it (§4). That is a real differentiator and it
should be stated plainly — but only for order-form data, never as a blanket claim.

---

## 2. Collection surfaces — all four

Personal data enters WoCo through **four** distinct front ends. Each needs its own point-of-collection
notice; a policy link in the main app does not cover the other three.

| # | Surface | Code | Collects | Notice status (2026-10-05; organiser notice added 2026-10-11) |
|---|---|---|---|---|
| 1 | Main app checkout | `apps/web/src/lib/attendee/events/claim/OrderForm.svelte` | email, order-form fields | **Compliant** (since `8ed69ec`) — the `consent-block` above the action buttons carries `TRANSACTIONAL_EMAIL_NOTICE`, the marketing control (`MarketingControl.svelte`), `CHECKOUT_PRIVACY_SUMMARY` and a Privacy Policy link. Since 2026-10-14 the control is in the mode the organiser's CONFIRMED notice sets (claim-status `marketingMode`): consent mode's unticked opt-in, or own-events mode's sentence and unticked "Don't email me" (PECR soft opt-in); create-checkout refuses a page that showed the other mode (`MARKETING_MODE_CHANGED`). Wording is shared with the server via `packages/shared/src/legal/consent.ts` so the stored Art. 7(1) evidence cannot drift from what was shown. Since 2026-10-11 the line also links the ORGANISER's privacy notice (`CheckoutNoticeLinks.svelte`), and the no-order-form pay panel (`StripePayPanel.svelte`), which collects an email and had no notice at all, now carries `PAY_PANEL_PRIVACY_SUMMARY` and both links - deliberately NOT the "encrypted in your browser" summary, since that email is not client-sealed (§4). Since 2026-10-14 the pay panel also carries the marketing control, so no checkout takes an email without offering the choice |
| 2 | Embed widget on organiser's own domain | `packages/embed/src/components/woco-tickets.ts` | email | **Compliant** - `renderConsent` shows the same shared `TRANSACTIONAL_EMAIL_NOTICE`, the marketing control in the claim-status mode (as row 1, since 2026-10-14), `CHECKOUT_PRIVACY_SUMMARY` and a Privacy Policy link, and since 2026-10-11 the organiser's notice (`#/privacy-notice/{eventId}` on the app) ahead of it |
| 3 | Organiser site deployed via WoCo | `apps/web/src/MultiSiteApp.svelte`, `contactForm` section (`packages/shared/src/site/types.ts:192`) | name, email, message | The contact form carries a notice naming the organiser as responsible and linking WoCo's Privacy Policy (`ContactFormSection.svelte`); the site footer links it too. Since 2026-10-11 the site has the organiser's own notice as a page (`#/privacy-notice`, site-wide; `#/privacy-notice/{eventId}` per event), linked from the footer, the contact form and every event page |
| 4 | Direct event page link | routes into surface 1 | as surface 1 | as surface 1 |

Surface 3 is the sharpest risk: WoCo generates a website that collects personal data and ships it
with no organiser privacy policy page, on the organiser's own domain. The organiser is the controller for that
data and is very unlikely to realise they have an obligation.

---

## 3. What WoCo's server actually holds

### 3.1 Persisted stores (`.data/*.json`, on the VM)

Enumerated from source, not assumed:

| File | Personal data? | Content |
|---|---|---|
| `marketing-suppression.json` | **Yes** (pseudonymous) | HMAC-SHA256 email hashes + timestamp + source. Never plaintext — `suppression-store.ts` |
| `marketing-lists.json` | **Yes** (pseudonymous) | `emailHashes: string[]` only — `list-store.ts:17` |
| `marketing-consent.json` | **Yes** (pseudonymous) | Art. 7(1) evidence: email hash → `{ts, source, eventId, notice, control?, basis, version, surface, keptFields?}`, where `notice` (and, for a soft opt-in, `control`, the box label) is the VERBATIM wording shown at collection, looked up server-side by mode and version. `basis` is `consent` or `soft-opt-in` (2026-10-14; absent on older records = consent), fixed when the choice is made. `keptFields` (2026-10-15) holds the ids of the questions the checkout named as kept; the list import copies only those, for that record's event. `/api/marketing/check` returns a consent's `ts` to the organiser who holds it, for addresses they sent, so a contact they deleted is re-added only on a later "Email me". No plaintext — `consent-store.ts`. Losing it loses the lawful basis for every opt-in and soft opt-in it records |
| `event-attendees.json` | **Yes** (pseudonymous) | Event id → HMAC-SHA256 email hashes of ticket-holders — `attendee-index.ts`. Written at Stripe fulfilment from the verified purchase email, for every buyer who supplied one, INDEPENDENTLY of any marketing choice: it records the contract relationship (this person bought a ticket), not a consent. Lawful basis Art. 6(1)(b) — it is what proves a broadcast recipient is an attendee, so without it an organiser cannot tell ticket-holders their event was cancelled. Never plaintext. Not erasable via the marketing path: erasure here is governed by the ticket record, not the marketing consent record |
| `marketing-domains.json`, `marketing-send-log.json` | Indirect | Organiser sending domains; send counts for rate caps |
| `stripe-accounts.json` | **Yes** | Organiser wallet address ↔ Stripe account id |
| `referral-payout-journal.json` | **Yes** | Referral payouts made (referrer address = the address paid, currency, amount, network, asset, txHash, the sales covered by session id) + withholds and lifts (an address or session id, a reason, who). Append-only; no attendee identifier. Earnings themselves are derived, never stored (`earnings-journal.ts`) |
| `stripe-payout-ledger.json` | **Yes** | Organiser wallet address + Stripe account/session/PaymentIntent ids, event id, sale and net amounts, release dates. Financial record of the organiser, not the buyer — no attendee identifier. Retained as accounting evidence (§5.2, `payout-ledger.ts`) |
| `attendee-gate-bindings.json` | **Yes** (pseudonymous) | Ticket ↔ attendee binding |
| `social-participants.json` | **Yes** | Per public statement subject (likes, follows, credits), the feed-owner addresses known to have written about it, so an indexer knows whose feeds to read. Encrypted payloads refused. A rebuildable cache - `lib/social/participants.ts` |
| `profile-names.json` | **Yes** | Account address ↔ which sub-ENS name is its profile name, and its rename clock - `lib/profile/name-ledger.ts` |
| `reservations/` (one file per hold) | **Yes** (pseudonymous) | `X-Client-Key` browser identifier and source IP (per-IP seat cap). A hold lasts ~10 min; its file is removed within about a minute after it ends (a seat hold's about an hour after). A hold on allocated seating (`docs/SEATING.md`) also names its seats, the plan they were checked on, each seat's label, price band and price as shown to the buyer, and the Stripe Checkout Session paying for it. It lasts while that checkout is open (at most three checkouts of about 32 minutes each, plus 5 minutes) and up to 20 minutes more while the ticket is minted. Seat numbers identify no one on their own - `lib/event/reservation-store.ts` |
| `storage-ledger.json` | Indirect | Bytes uploaded per owner address |
| `revoked-sessions.json`, `consumed-*.json` | Indirect | Session nonces, tx hashes, Stripe session ids, Resend and SES event ids — replay prevention |
| `ticket-sales.json` | **Yes** (pseudonymous) | Stripe session ↔ payment intent, ticket price, minted ticket slots and the address each was issued to, order reference, refund and dispute state - what voids a refunded ticket at the door - whether the sale was fulfilled and, where an operator closed one by hand, who, when and why, and each time the organiser resent an undelivered ticket (when, who, and the HMAC of the address, #983). Where the organiser corrected the buyer's address: its HMAC, and the address sealed to the organiser's order key, which WoCo cannot open and which is deleted when the order is erased; the readable address is kept in the Stripe payment's metadata, beside the one the buyer paid with, and in the `email-failures.json` entry when the first ticket email failed (its own 90 days) (`lib/ticket-hold/contact.ts`). For allocated seating, the seat each ticket was sold in; where it sits now is read from the ledger. With ticket receipts on, each slot's receipt DIGEST (an opaque hash, no buyer value) - what the signed void list names. No readable email - `lib/stripe/ticket-sales.ts` |
| `paid-orders/` | **Yes** (pseudonymous) | One file per paid order: Stripe session, order reference, the one-off address and seat of each ticket, and the signed transactions that mint them, kept so an interrupted order is never issued twice or refunded by mistake. No email, name, key or ticket code; nothing the sale record and the public chain do not hold. Deleted a day after the order closes, once a final block shows how it ended - `lib/stripe/paid-orders.ts` |
| `event-cancellations.json` | **Yes** (pseudonymous) | Cancelled events and one refund row per sale, keyed by Stripe session - `lib/event/cancellations.ts` |
| `pending-refunds.json` | **Yes** (pseudonymous) | Automatic refunds Stripe refused to create, by Stripe session and payment intent, kept until retried. No email - `lib/stripe/pending-refunds.ts` |
| `held-orders/{root}.json` | **Yes** (encrypted) | One file per order sealed in the buyer's browser, held as ciphertext from checkout until paid and stored on Swarm (unpaid: deleted after 24 h; paid but never stored: erased by the retention sweep like a stored order, #547) - `lib/attendee-batch/held-orders.ts` |
| `attendee-slots.json` | **Yes** (pseudonymous) | Which storage slot of the attendee batch holds each chunk of each order, and its erasure state - what makes one order erasable (§6). Since #797 each record also holds the buyer's HMAC-SHA256 email hash and the organiser, so an access or erasure request can find that person's orders (`ordersForEmailHash`). Rotating `EMAIL_HASH_SECRET` blinds this lookup. Since #547 each record also holds `retainMonths` (the period in the organiser's notice at the time of sale) and, once erased, who erased it (`request` or `retention`) and the rule the sweep carried out. Retention: the order is erased 6 months after the event's onchain end, the period in the organiser's notice at the time of sale (one period, never asked, since 2026-10-22) (`lib/attendee-batch/retention.ts`); the record stays as evidence of the erasure. A record of kind `holding` is a buyer's sealed ticket-receipt box (WoCo controller, never filed under the organiser), kept 12 months after the event's onchain end. No plaintext - `lib/attendee-batch/ledger.ts` |
| `door-passes.json`, `checkins/`, `checkin-rosters/`, `checkin-door-entries/` | **Yes** (pseudonymous / encrypted) | Active door pass per event; check-in records (ticket number, time, random device id); the door guest list as ciphertext the server cannot open; and, for each ticket sold after the door pass was made, the buyer's email and the name on their card, sealed at the sale so only the organiser's door devices can open them. Both are deleted 2 days after the event's onchain end (kept while no onchain end is known); an entry is also deleted when its order is erased, and all of them when the organiser makes a new door pass. Door devices delete their copy once the pass has expired (24 hours after the event ends), the next time the scanner is opened - `lib/checkin/store.ts`, `door-entries.ts`, `roster-retention.ts` |
| `event-feed-signers.json` | **Yes** | Event id → the organiser's content-feed signer and verified creator address, pinned at create - `lib/event/feed-signer-record.ts` |
| `device-grants.json` | Indirect | An account's added passkeys (#746): each one's key address and a hash of its credential id, the account owner's signed grant and any signed removal, and every nonce used. No names, no device or password-manager details. Must survive restarts (losing it signs added passkeys out) |
| `etherna-relay-ledger/` | **Yes** (pseudonymous) | The Etherna failover (#912), one file per entry: each signed chunk this server sent to Etherna and has not yet seen on the network, each signed chunk it stamped on the WoCo batch while Etherna could not take it (its Swarm address, signing key address and identifier), and each uploaded file, image or published page part it stamped there instead (its Swarm address only) - with the account that saved it, or none when two accounts saved the same item. Never the content. Nothing is recorded while the failover is off. An entry goes once the chunk is on the network or back on Etherna, usually within minutes; at most 10,000 - `lib/etherna/relay-ledger.ts` |
| `event-listing-state.json`, `etherna-batches.json`, `onchain-events.json`, `pending-registrations.json`, `domains.json`, `manifest.json`, `shop-*.json` | Mostly not | Operational state; shop stores contain wallet addresses |
| `holding-receipts/` | **Yes** (pseudonymous / encrypted) | One file per sale with ticket receipts, keyed by its Stripe Checkout Session. The order's PUBLIC values (per-ticket key addresses, a count-once commitment, the pickup id, signer and X-Wing public key), the slots and the attendee-batch root of the sealed receipt box; a signed-in buyer's file also holds their account address and their order secret SEALED to their own account key. The sealed box itself only until it is on the attendee batch. WoCo cannot open the box or the sealed secret; a guest's secret is never stored (it is only in their ticket email's link). When the buyer erases our copy (signed with a key from their order secret, no account), the box (here and on the attendee batch), the sealed secret, the account address and the email hash go at once; the public values stay until the event's onchain end, so a replacement ticket can be re-signed for the same receipt, then the file goes. Otherwise deleted 12 months after the event's onchain end (on the file's own clock, whatever happened to the attendee batch), when an erasure request by email reaches it (the whole file, stored box or not), or after 48 h for a checkout never paid. Mode 0600; must survive restarts (losing it loses the buyer's way to find their receipt) - `lib/holding/store.ts`, `lib/holding/keep.ts`, `routes/holdings.ts` |
| `resales/` | **Yes** | One file per ticket sold on: the two orders' Stripe Checkout Session and payment ids, the ticket's number, the amounts, the refund's Stripe id and times. No name, email or card number, and nothing about the card (a limit on how many tickets one card may resell is built but off; switched on, a one-way code of the card would be kept here while it counts, different at each event). Never deleted today, like the sale record it belongs to: it is how a refund is later known to be a resale's |
| `ticket-moves/` | **Yes** | One file per ticket given a new code by its organiser (an email typed wrong). While the replacement is under way it holds the new ticket and the email address and optional name it goes to, normally for seconds; all are removed from the file when the ticket is sent, and from one that got stuck when the order is erased or 2 days after the event. What stays is pseudonymous: the ticket's onchain addresses, the order's Stripe Checkout Session id and times |
| `resale-listings/` | **Yes** (pseudonymous) | One file per ticket its holder put up for resale (not live yet: resale is switched off). Holds the ticket's onchain address, its order's Stripe Checkout Session id, what was paid for it, times, and the WoCo account address when the ticket is saved to one. No email address or name: the purchase address is read from Stripe when an email is sent. Deleted 90 days after the listing ends |
| `ticket-holds/` | **Yes** (pseudonymous / encrypted) | One file per sale, keyed by its Stripe Checkout Session: each emailed ticket's QR, sealed at the sale to the organiser's order key so the organiser can send the same ticket again if its email bounces (#983). WoCo cannot open it; beside each box it keeps a SHA-256 of that QR in the clear, so a resend can be checked against the ticket emailed without opening anything. No email address or name is in it. Deleted 2 days after the event's onchain end (kept while no onchain end is known), and with the order when it is erased. Mode 0600; must survive restarts (losing it leaves those tickets reissue-only) - `lib/ticket-hold/store.ts`, `roster-retention.ts`, `attendee-batch/erase.ts` |
| `email-failures.json` | **Yes — plaintext, transactional only** | Ledger of email the platform failed to deliver — either after every retry, or because the provider accepted it and then bounced it - a hard bounce, or a soft one SES stopped retrying, such as a full mailbox (`routes/ses-webhook.ts`). `transactional` entries store the buyer's plaintext address - and, once the organiser resends an undelivered ticket, the address the buyer gave them for it (#983, so an access or erasure request for that address reaches the entry): it is the only copy on disk (`event-attendees.json` stores only its hash) and exists solely to deliver the ticket already paid for — Art. 6(1)(b). `marketing` entries store the HMAC hash only. Mode 0600, 90-day retention. A 1,000-entry cap bounds the file, but UNRESOLVED transactional entries are exempt from it and bounded by retention alone — a size cap that discarded evidence of a paid-but-undelivered ticket would defeat the store's purpose. Disclosed under Art. 15 and redacted under Art. 17 by the §6 procedure. The stored provider diagnostic is scrubbed of email-shaped text before it is written or logged, so the address exists in exactly one field per entry — the one erasure knows how to remove — rather than in a second, unreachable copy inside the error string — `failure-ledger.ts` |
| `content-reports/{id}.json` | **Yes - plaintext** | One file per report or complaint from the public form (`routes/reports.ts`, Online Safety Act s.20-21): what was reported, the reason, the reporter's own words, their email address if they gave one, and the decision. No IP address. Free text, so it can name anyone and can describe an offence or a sexual image. WoCo is controller; basis = legal obligation. Emailed to our support inbox when it arrives. Deleted 12 months after it is closed (`lib/report/store.ts`) |
| `no-backup/help-requests/{id}.json` | **Yes - plaintext** | A "Need a hand?" request (`routes/help.ts`) between being sent and being emailed to our support inbox, normally for seconds: phone number and/or email address, the name, a good time to ring and what they wrote if they gave them, and the secret that opens the website they sent along. No IP address. The file is deleted once the email has left; the inbox copy is deleted by hand 6 months after the last contact. WoCo is controller; basis = legitimate interests. Never in a backup. Mode 0600 - `lib/help/outbox.ts` |
| `no-backup/sent-sites/{id}/` | **Yes** (encrypted) | A finished website on its way to somebody as a link (`routes/sent-sites.ts`): who sent it (account address), when, and the design and photos sealed in the sender's browser. WoCo cannot open it. One that came with a request for help has no account address, and our inbox holds the link that opens it; whoever of us opens it has a copy in their own browser, deleted by hand once the person is helped. Deleted after 30 days, when the sender turns the link off, or after 2 hours (help) or a day when it was never finished. Never in a backup. Mode 0600 - `lib/sent-site/store.ts` |
| `nca-reports/{report reference}.json` | **Yes** (pseudonymous) | One file per report about the sexual abuse of a child: which event, website or account it was about, the number the National Crime Agency gave our report and its date, or why none was sent, and who at WoCo decided. Nothing of the person who told us and nothing they wrote. WoCo is controller; basis = legal obligation. Mode 0600. Deleted 5 years after its last entry (`lib/report/nca-record.ts`) |
| `takedowns/` | **Yes** (pseudonymous; staff) | One file per event, website, account or file WoCo has hidden (`lib/takedown/store.ts`): which one, the reason and our own note, the reference of the report it answers, who at WoCo decided and when, the account that made it, and the addresses our gateway must not serve. When a report of a child or a private sexual image is deleted after its 12 months, only which of the two it was stays here. Nothing a reporter wrote, and no address of theirs. WoCo is controller; basis = legal obligation. Mode 0600. Kept while it is hidden; once put back, the record moves to `restored/` and is kept for an appeal |
| `desk-trail.json` | **Yes** (staff, and ids) | The last 1,000 changes made at the safety desk (`lib/desk/trail.ts`): when, which member of staff (their work email address), and what in our own words - the id of the event, website or account and the report's reference. Never what a reporter or a member of staff typed. Each is emailed to our support inbox so that a change nobody made is noticed. WoCo is controller; basis = legitimate interests (security). Mode 0600. The oldest goes when the thousand is full |
| `broadcast-jobs/{jobId}.json` | **Yes** (pseudonymous) | One file per background broadcast. HMAC `emailHash`es of everyone it delivered to, plus counters, subject and the organiser's own message body. **No plaintext addresses, ever.** Purpose: send-once accounting — it is what lets a broadcast killed by a restart be resumed without mailing anyone twice. Mode 0600. Retention **7 days** from the job's end (the resume window), and at most 20 records per organiser — except a record of a job killed by a restart that nobody has resumed, which is kept the full 7 days regardless of the cap: it is the `/api/health` alarm and the resume path, and evicting it would clear the alarm while the broadcast is still half-sent. Disclosed under Art. 15 (`broadcastsContaining`, surfaced by the §6 procedure). **Deliberately NOT erased under Art. 17**: removing a hash would make a resumed broadcast mail the person who asked to be forgotten. Erasure is effective by the suppression mark instead, which the send path re-checks per recipient — so a request stops a *live* job immediately — and the record itself expires in 7 days. `broadcast-jobs.ts` |
| `broadcast-chunks/*.bin` | **Yes — plaintext, encrypted at rest** | The recipients of a broadcast that has not finished sending. Contact lists are sealed to the organiser client-side (`sealed-box.ts`), so the server cannot enumerate one; the client posting plaintext addresses is the only way a bulk send can happen, and a background job holds them while it drains. A first send to contacts new to the platform is **paced** (`lib/sender-pacing/`, #619), so the hold lasts as long as the pacing schedule: the same day for about 1,000 new contacts, up to about five days for a first-time sender's full 20,000. **AES-256-GCM under a key generated per job, held only in process memory and never written to disk**; the key is discarded the moment the job ends, so a file that outlives its job is unreadable by anyone, including us, and a backup, VM snapshot or disk image captures ciphertext for which no key exists anywhere. Each chunk is bound to its job, sequence and slot by authenticated data. Contacts new to the platform are stored in chunks of 100 and each chunk is deleted the moment it is sent, so a new contact is on disk only until their own batch goes; contacts already proven deliverable drain first, in chunks of 500, deleted the same way. A hard bound destroys whatever remains whether or not the job finished: for a paced send, the planned schedule plus 24 hours, never more than **7 days**; for an unpaced send, twice the expected drain, at least 15 minutes and at most 4 hours; an abandoned half-uploaded job is destroyed after 15 minutes idle. A restart destroys every held payload permanently, by design, and the organiser resumes with one press, skipping everyone already reached. Mode 0600. Basis: processor acting on the organiser's documented instruction (Art. 28(3)(a)) — same data, same purpose as the former in-request handling, bounded in time (§6 of `docs/SES_MIGRATION_HANDOVER.md`). Art. 15/17: individual records inside a live chunk are not separately addressable; erasure takes effect through the suppression re-check at send time. `broadcast-jobs.ts` |
| `sender-pacing/{sender}.json`, `sender-pacing/_platform.json` | **Yes** (pseudonymous) | Per sender (today: organiser wallet): HMAC hashes of contacts to whom a marketing message has been delivered through the platform without a hard bounce (the "proven" set, which exempts them from paced sending), per-batch counts of hard bounces and complaints keyed by batch id, the sender's paused / stopped state and an operator lift log; `_platform.json` holds daily totals only. **No plaintext.** Basis Art. 6(1)(f): protecting the shared sending reputation every organiser depends on (#619). The proven set is kept while the contact remains in the sender's stored list (pruned at each import), disclosed under Art. 15 and **erased under Art. 17** — unlike `broadcast-jobs`, it has no send-once role, and suppression is what keeps an erased subject from being mailed. Batch counters 7 days; lift log 90 days. Must survive restarts: losing it forgets a stop. `lib/sender-pacing/index.ts` |

**Plaintext email addresses on disk — the complete list, verified by inspection:**

1. `email-failures.json` — the recipient of an undelivered *transactional* email, until remediated
   or 90 days, whichever is sooner. Readable at rest.
2. `broadcast-chunks/*.bin` — the recipients of an in-flight broadcast, **encrypted under a
   per-job key held only in process memory**, deleted per chunk as it drains and destroyed by a
   hard bound regardless (7 days at most, for a paced first send). Not readable at rest, not
   readable once the job ends, and not recoverable after a restart.

3. `content-reports/{id}.json` - the address a reporter chose to leave so we can answer. Readable at
   rest, and copied to our support inbox, until 12 months after the report is closed. The inbox copy
   is deleted by hand on the same clock.

4. `no-backup/help-requests/{id}.json` - the address (or phone number) somebody left so we can help
   them, until the email to our support inbox has left, normally within seconds. Readable at rest.

There are no others.

**What changed, and why it is not the thing §2 of `PRICING_AND_EMAIL.md` rejected.** That section
refused Resend Broadcasts for "converting transient exposure into a durable **third-party** copy" of
the contact list. Item 2 is a **first-party** copy, held by the processor the organiser already
instructed, for the same purpose, for the life of the send — hours, or days for a paced first send
— rather than indefinitely, under a key that does not survive the job. The distinction is the one the objection actually turned on. It is
recorded here because it is a real change to what the platform holds, and an inventory that still
claimed "no plaintext store but one" would be false on merge.

### 3.2 Transient (in memory, not persisted)

- **Plaintext attendee email.** Arrives in the checkout request body or from Stripe, is used to (a) send
  the ticket via the active ESP and (b) compute `hashEmail()`. Not written to disk in plaintext,
  **except** when every delivery attempt fails — see `email-failures.json` (§3.1).
  `hashEmail()` = HMAC-SHA256 keyed on `EMAIL_HASH_SECRET` — `claim-service.ts`.
- **Plaintext marketing emails** transit `/api/marketing/import|check` bodies because the client
  cannot compute a server-secret HMAC. Hashed and discarded.
- **Broadcast recipients are NO LONGER transient.** They arrive at
  `/api/broadcasts/jobs/:id/chunk` and are held — encrypted — until the send drains. See
  `broadcast-chunks/*.bin` in §3.1. This is the one place the "hashed-and-discarded" description
  above stopped being true, and it is stated here rather than left to be inferred.
- **Linking another device (#746).** `/api/pairing` holds, for at most 10 minutes and in memory
  only, the few messages two of a person's devices exchange while linking. Each is sealed under a
  key from a code the devices share by QR or typing, which WoCo never sees, so the server cannot
  read them; the account keys inside are sealed again to a key that exists only on the device being
  linked. A restart discards them. `lib/auth/pairing-mailbox.ts`
- **Seat-change email (allocated seating).** After an organiser moves a ticket to another seat, their
  browser sends the buyer's address to `/api/events/:id/seat-moved`. The server sends only if the
  address's HMAC matches that sale's own buyer and the order is not erased, then discards the address:
  it is never stored or logged. It keeps in memory, for 24 hours, which sale, ticket and seat it
  mailed (no address), plus per-account and per-event send counters. `lib/seating/seat-moved.ts`
- **Seats being moved.** While an organiser's seat move is relayed, the target seats are claimed for
  3 minutes in memory so no buyer can take them meanwhile. Event, ticket type and seat numbers only.
  `claimRelaySeats` in `lib/event/reservation-store.ts`

### 3.2a Kept on the user's device only (never sent to WoCo)

For passkey accounts (#746): the account seed locked under the passkey
(`woco:auth:identity-seed-locked:*`); after an unlock, a copy that opens without it for about
two hours and is then deleted (`woco:auth:identity-seed-window:*`); the key that signs the
account's own posts, which opens nothing else (`woco:auth:feed-signer-cache:*`, deleted at
sign-out); the account's public content-feed address (`woco:auth:public-keys:*`); which account an added passkey belongs to
(`woco:auth:device-kernel`); and, on the device that added a passkey, which password
manager holds it (`woco:auth:passkey-meta:*`). The password manager is never sent to the
server or written to Swarm. While linking another device, that device keeps the id of the
passkey it made for this tab only (`woco:pairing-credential`, session storage), so a reload
reuses it; a newly linked device keeps a flag (`woco:linked-envelope:*`) until its passkey's own
portability envelope is written.

Private ticket receipts opened from a ticket email's Keep link (`woco:holding:device:*`, behind
`FEATURES.holdingReceiptsAllowed`): the order's secret from the link, and once shown the checked
receipts and the event's name, under the device key, for anyone using that browser (a guest has no
account). All deleted at every sign-out on that browser, the person's or a forced one (a revoked
session, a removed device); those already saved to an account, and any that no longer open, also go
when an expired session is cleared - together with the browser's notes of where the account's saved
receipt copies are (`woco:cfv:*:woco/holding/v1/*`). The secret leaves the address bar as the page opens.

### 3.3 IP addresses

Read for rate limiting and abuse prevention in `reservations.ts`, `campaign.ts`, `events.ts`,
`stripe.ts`, `swarm.ts`, `agent.ts`, `shops.ts` and other routes (all via the shared `clientIp()`
helper in `lib/http/client-ip.ts`, reading `cf-connecting-ip` only). Held in in-memory counters,
not persisted to `.data/` - except the source IP on a hold (`reservations/`, removed within about a
minute after the hold ends, a seat hold's about an hour after).
Also present in host and container logs, kept 30 days (journald, #547; see §8 item 3), and in
Cloudflare's logs under Cloudflare's own retention as our sub-processor.
Which logs (checked on the VM 2026-11-24): the API server (`woco-server`) writes no client address
to its logs. On the receipt routes, the receipt store, the storage relay and the middleware every
request passes, a test keeps it that way: no log line there names an address, an account, a pickup
id or an email, or reads the request (`apps/server/test/holding-routes-no-logging.test.ts`). The
one exception is a REFUSED sign-in: it logs the session key's address and the path, and a refused
wallet or smart-wallet sign-in the account address it claimed (each line reviewed in that test). The gateway (`bee-proxy`, separate repo)
logs every request it serves with its time, path and client address - so a read such as
`GET /bytes/{root}` names what was read and from where, for 30 days. That includes the Keep page
fetching a receipt box by its root; it does not include the account, which only the API server sees.

---

## 4. Client-side encryption — what we can and cannot claim

**Verified claim:** WoCo's server can encrypt order data but has no code path to decrypt it.

- Sealing and opening live in `packages/shared/src/crypto/sealed-box.ts`: HPKE (RFC 9180) with
  X-Wing key encapsulation (ML-KEM-768 with X25519, `xwing-hpke.ts`), HKDF-SHA256 and AES-256-GCM:
  `sealBox`, `openBox`, `sealBoxJson`, `openBoxJson`. `crypto/ecies.ts` is deleted.
- `apps/server` imports **`sealBoxJson` only** (`lib/stripe/fulfilment.ts`, the fallback below). It
  never imports `openBox` or `openBoxJson`. Grep-verified.
- The only callers of the open functions on orders and lists are in the organiser's browser:
  `Dashboard.svelte` (orders), `AudienceScreen.svelte` (contact list), `audience-sync.svelte.ts`
  (orders and list, for the automatic add of opted-in buyers) and `keyring/rotate-live.ts` (the
  list, to re-seal it to the new key after a passkey removal, #186), all `openBoxJson`.
- The decryption key is derived in the organiser's browser from their account seed
  (`deriveXWingKeypairFromSeed`, `packages/shared/src/crypto/xwing.ts`). For a passkey account the
  seed comes from the passkey and is kept on the device locked under it: it opens once the
  organiser confirms it's them with their passkey, and then stays open for two hours, across
  reloads (`apps/web/src/lib/auth/seed-unlock-policy.ts`, `identity-seed.ts`). It leaves the browser only sealed: to the account's
  own linked passkeys (each passkey's own portability envelope). A passkey account cannot add an
  email or wallet backup (#746 step 5). Email-login accounts keep their recovery backups, sealed to
  the backup.

**Precise wording that is true:** *"Order-form answers are encrypted in your browser to a key only
the event organiser holds. WoCo's servers store the encrypted result and have no ability to read it."*

**Two carve-outs that must not be glossed:**

1. **Stripe fallback path.** `lib/stripe/fulfilment.ts` (search `Fallback minimal seal`) — when no
   client-sealed order was pre-uploaded, the server seals a minimal record
   `{seriesId, claimerEmail, claimerAddress}` itself. The server therefore momentarily holds that
   email in memory (it came from Stripe) and performs the encryption. It still cannot re-open the
   result. Do **not** write "all data is encrypted before it reaches our servers" — it is not true
   on this path.
2. **Email delivery.** The attendee's email address is necessarily in plaintext to send the ticket.
   It is not part of the sealed blob's protection.
3. **Stripe holds the buyer's email regardless.** It is passed as `customer_email` (for the
   checkout prefill) and stamped into session metadata so the webhook can identify the buyer. That
   copy lives in Stripe under their retention, not ours, and no amount of client-side sealing
   changes it. Listed here because "encrypted to the organiser" is otherwise read as "nobody else
   has it".

**On the key:** there is no ed25519 identity key any more (#518). Sealing uses an **X-Wing** keypair
derived from the account seed, `HKDF(seed, "woco/encryption/xwing/v1")` (`xwing.ts`), in HPKE with
HKDF-SHA256 and AES-256-GCM (`sealed-box.ts`). The signing keys (issuing key, content-feed signer)
and the encryption key are different keys from one seed.

---

## 5. Third parties (sub-processors) — actually called, not aspirational

| Party | Purpose | Personal data shared | Location |
|---|---|---|---|
| **Stripe** | Card payments, organiser onboarding/KYC | Buyer email + card data (direct to Stripe, never via WoCo), organiser identity documents | US / IE |
| **Amazon SES (AWS)** | Transactional ticket email + marketing sends — the LIVE provider since 2026-07-31 | Recipient email, name, message content, and per-message tags (below) | UK (eu-west-2, London) |
| **Resend** | Not active. Held only as the operator rollback lever (`EMAIL_PROVIDER=resend`); automatic failover deleted (`send.ts`); scheduled for deletion | Recipient email, name, message content - only if the lever is pulled | US |
| **Cloudflare** | CDN / tunnel for `events-api.woco-net.com` and `gateway.woco-net.com` | IP address, request metadata | Global |
| **Hetzner** | VM hosting (server + bee node) | Everything in §3 at rest | Germany (EU) |
| **Swarm network** | Decentralised storage | See §6 | **Global, uncontrolled** |
| **Etherna** | Alternative Swarm gateway/batch routing | As Swarm | IT / EU |
| **Photon (Komoot)** | Address geocoding at event creation | Organiser IP + typed venue address | DE |
| **Web3Auth** | Social/email login → wallet | Email, OAuth identifiers | US |
| **ZeroDev** | Account-abstraction bundler/paymaster for passkey wallets | Wallet address, operation data | US |
| **Arbitrum** | Onchain event registration and ticket ledger (`WoCoTicketLedger`) | Each ticket's single-use address and order reference, and for allocated seating its seat and every organiser-signed change of seat - **public, permanent** | Global |
| **exchangerate-api.com**, **CoinGecko** | FX and ETH pricing | None (no user data) | US |

Crypto payment rails are **off** at launch (`FEATURES.cryptoPaymentsAllowed`), so on-chain payment
processing is not currently live — but event registration and the ticket ledger on Arbitrum **are**.

**Per-message tags sent to SES.** Every outbound message carries a small set of
name/value tags (`lib/email/message-tags.ts`), which SES stores with the send and
echoes back on its delivery events. They are:

| Tag | Value | Why it leaves our systems |
|---|---|---|
| `woco_kind` | `transactional` or `marketing` | Tells an async bounce apart from a marketing one. Without it the ledger cannot honour the plaintext split in §3.1 and would have to guess |
| `woco_ctx_stripeSessionId` | Stripe Checkout Session id | Ties a bounce that arrives minutes after acceptance back to the order that paid. It is what makes an undelivered paid ticket findable |
| `woco_ctx_eventId` | Event UUID | Same |
| `woco_ctx_siteId`, `woco_ctx_organiser` | Site id / organiser wallet address | Same, for site and marketing sends |
| `woco_ctx_job` | Broadcast job id, a random UUID | Attributes a bounce or complaint that arrives after acceptance to the send it came from, so a sender's paced sending can pause on it (#619). Random, derived from no person |
| `woco_ctx_batch` | `p` for contacts already proven deliverable, or `u<n>` for the n-th batch of new contacts | Lets a bounce or complaint be counted against the right denominator — the new-contacts check judges new contacts on their own. Carries no identifier |

These are pseudonymous identifiers of a natural person (the buyer's order, the
organiser's wallet) that previously stayed in our own ledger. No new controller or
processor is involved — SES already handles the recipient's address and the full
message body, which is strictly more — but it is a real change to what leaves the
platform, so it is recorded rather than assumed harmless. The builder **refuses** to
emit any value containing an `@` or shaped like an email hash, so no recipient
identifier can reach a tag; the ceiling is ten tags per message. Basis: Art. 6(1)(f)
— establishing that a paid-for ticket was not delivered, and (for the job and batch tags)
protecting the shared sending reputation. Tags are read back on hard bounces and, since #619,
on complaints too.

### 5.1 Stripe charge model — CORRECTED

`apps/server/src/routes/stripe.ts:680` creates the Checkout Session with
`{ stripeAccount: organiserRecord.stripeAccountId }`, with `application_fee_amount` set and
**no `transfer_data`**. That is a Stripe **direct charge**, not a destination charge.

Consequences:
- The **organiser is the merchant of record**. Their business name appears at checkout and on the
  buyer's card statement.
- The **organiser bears chargeback and dispute liability**, not WoCo.
- WoCo is a **disclosed agent / platform intermediary**. Fee model (RESOLVED 2026-08-01,
  `lib/stripe/checkout-fees.ts` + `checkout-fees.test.ts`): the organiser chooses per series
  a booking fee - its own % (`buyerFeePercent`, the default, 10%, floor 4.5%), "Buyer pays
  fees" (`coverFees`) or none - and the buyer's total includes it; `application_fee_amount` = **1.5% of the ticket subtotal** (`PLATFORM_FEE_BP`), 0.9% for an account's first three months (`LAUNCH_RATE_FEE_BP`, Organiser Terms §6);
  Stripe's processing fee is charged to the connected account (`fees.payer = "account"`,
  `account-params.ts:40`). Confirmed against Stripe's direct-charge docs: connected account nets
  charge − processing fee − application fee. `ORGANISER_TERMS.md` §6 carries the worked example.
- Card data never touches WoCo infrastructure.

> ⚠️ **Two dated caveats.** (1) Between 2026-04-26 (`26394b8`) and 2026-08-01 the card path
> charged a flat 10% buyer fee regardless of the organiser's setting, with
> `application_fee = min(estimated Stripe cost, buyer fee)` — sales in that window followed those
> figures, not §6. (2) `stripe.ts:783` handles "legacy destination-charge sessions" — any orders
> created under that model had WoCo as merchant of record and carry different liability. Confirm
> whether any exist in production before relying on the agent model retrospectively.

### 5.2 Payout timing — a control, not a custody arrangement

Connected accounts are created on a **manual payout schedule** and each event's takings are
released after the event by a server-side job. Mechanism, constants and Stripe's own limits:
`docs/PAYOUTS.md`.

What matters for the legal documents:

- **WoCo never holds organiser funds.** They settle into the organiser's own Stripe balance. We
  control the timing of release and nothing else. Stripe is explicit that this is not escrow —
  *"Escrow has a precise legal definition, and Stripe doesn't provide escrow services or support
  escrow accounts."* No document may describe it as escrow, a client account, or funds we hold.
- **The hold cannot be promised unconditionally.** Stripe requires payout within 90 days of the
  charge for UK businesses (10 days Thailand, 2 years US), measured **per sale, not per event**, so
  tickets sold more than ~90 days ahead are released to the organiser before their event.
- **On a manual schedule, only the platform can move funds - provided payouts are switched off
  in organisers' Stripe Dashboards.** Since #645 organisers have the full Stripe Dashboard, where
  one-off payouts exist unless the platform's Connect settings turn them (and API access) off
  (`PAYOUTS.md` §4.1). That setting is a launch prerequisite; until it is verified on a real
  account, this line is a requirement, not a fact.

`TERMS_OF_SERVICE.md` §4 and `ORGANISER_TERMS.md` §6 are written to these limits.

> **Liability under Managed Risk (issue #90).** Accounts are created with controller properties
> and `controller.losses.payments = "stripe"` (`PAYOUTS.md` §4): a refund or dispute debits the
> organiser's connected balance first, and the unrecoverable remainder falls on **Stripe**, not
> WoCo. Delayed payouts still matter — they keep attendees refundable for sales within ~90 days
> of the event; for earlier sales the liability configuration is the only control.

---

## 6. Swarm — the hard problem

### What goes onto the public network

Written via `writeFeedPage` / `uploadToBytes`, stamped with a postage batch, replicated to
independent nodes worldwide:

| Item | Form | Personal data? |
|---|---|---|
| v1 claim feeds (claimers, claims, editions, pending-claims) | No longer written - the v1 claim rail is deleted (#207). A ticket is now a slot on the onchain `WoCoTicketLedger`, held by a single-use address generated at the sale | No |
| Order blob | X-Wing sealed box of the order answers, on the attendee batch, paid orders only (§6 below). Its Swarm reference is also recorded onchain as the slot's `orderRef`, which is public and permanent | **Yes**, encrypted |
| Seating plan (`woco.seatplan.v1`) | The organiser's seating plan for an allocated-seating ticket type: sections, rows, seat labels and price bands. Fixed at publish and committed onchain through the ticket type's manifest | No |
| Seat state (`woco/event/{eventId}/seats/{seriesId}`, `woco.seatstate.v1`) | Seats the organiser holds back, by a fixed kind (house, guest, press, access, unavailable, other - never free text), and seats confirmed back on sale. Signed by the organiser's content-feed signer. Names no buyer | No |
| Like / follow statements | Public signed statements on the user's own feed (`packages/shared/src/social/`); a retraction is a new version, not a deletion | **Yes**, and intentionally public |
| The buyer's own ticket-receipt copies (`holding` family, `packages/shared/src/holding/copy.ts`) | Written by the buyer's app only: each order's secret and receipts, and a list of the orders, X-Wing sealed to the buyer's account key, owned by a key of their own derived for this (not the one that owns their public profile), at topics salted from their account secret. Nobody else can look one up, open it, or tie it to an order. What a save still shows: WoCo's relay pays for the storage, so our server sees that the account stored sealed data, how much and when, and a save that succeeds writes none of it - nor the address - to its logs (test-guarded; a refused sign-in is logged, §3.3); Cloudflare sees the address as our network provider; Etherna and any node holding a chunk see the owning key, sizes and times, not whose account it is. Re-sealed under new keys when a passkey is removed or the account upgrades to a passkey. Like every chunk, cannot be deleted from Swarm; lasts while the batch pays. Behind `FEATURES.holdingReceiptsAllowed` | **Yes** (pseudonymous), encrypted to the buyer |
| Profile feeds | display name, avatar, bio — organiser-published | **Yes**, and intentionally public |
| Organiser privacy notice (`woco/legal/privacy-notice/{account}`, `woco.privacy-notice.v2`) | The organiser's name, privacy contact email, optional postal address and ICO number, and their choices (who else sees attendee details, months order-form answers are kept, whether they email only about their own events, plus optional "anything else" lines), signed by their content-feed signer and published when they press "Publish". The public notice pages read it through `GET /api/privacy-notice/*`, which picks the account and signer from server records only (`routes/privacy-notice.ts`); the server stores none of it. Earlier versions stay retrievable after an edit - Organiser Terms §4 says so, and the editor asks for business, not personal, details | **Yes** (the organiser's own details), and intentionally public |
| Marketing contact list blob (email, name and every other order-form answer except a sensitive one (UK GDPR Art. 9 or Art. 10) or one about another person - the same for a ticked "Email me" and a soft opt-in. The checkout names each one before the buyer agrees, and the buyer's consent record holds the ids of those questions, which are all the import copies, for that record's event only (2026-10-15); plus one tombstone per contact the organiser deleted: a hash of the organiser's address and the email, and the date of the deletion - not the address). Buyers with a checkout record (opt-in or soft opt-in) are added automatically, in the organiser's browser, whenever they use WoCo; an unsubscribed, declined, bounced or suppressed address never is, and a deleted one only on an "Email me" ticked after the deletion (2026-10-14) | X-Wing sealed box, sealed to organiser | **Yes**, encrypted |

**Which batch stamps it.** User content (profiles, privacy notices, likes and follows, event and site
edits, backups, recovery, a buyer's own ticket-receipt copies) is stamped on Etherna (§5). While Etherna cannot take a save and the
failover is on (`ETHERNA_FAILOVER`, #912), the same signed chunk is stamped on the WoCo batch instead
and posted to Etherna again once it answers. The WoCo copy is not removed: it lasts while the WoCo
batch pays for it. Content and readers are unchanged - both are the public Swarm network. Attendee
order blobs never fail over: they stay on the attendee batch.

**Pseudonymised ≠ anonymous.** HMAC email hashes and wallet addresses are personal data under UK
GDPR because WoCo holds the key / can re-link them. The policy must treat them as personal data.

### Erasure — the mechanism we actually have

Swarm chunks are **immutable and cannot be individually deleted**, with the one exception below.

> **UPDATED 2026-09-27 (#546) - attendee order blobs are the exception.** From that change on, every
> order blob is stamped on its own attendee batch by a key WoCo holds, and the slot of each chunk is
> recorded (`.data/attendee-slots.json`). Erasure overwrites those slots with newer stamps, which
> evicts the chunks from every storer that receives the overwrite (`lib/attendee-batch/burn.ts`), and
> WoCo stops serving the order. Since #965 a stored order's sealed blob is readable by its reference
> through WoCo's gateway, as on any Swarm gateway (the reference is onchain already), so the
> organiser's browser can fetch it; erasure takes it off the gateway before the first chunk is
> burned, and an hourly reconcile from the ledger keeps the two in step
> (`lib/attendee-batch/order-gateway.ts`). It runs on request through an operator route (`routes/ops.ts`), and
> on schedule through the daily retention sweep (#547, below). Not reached: copies someone else stored under their own stamp, and retrieval
> caches. Blobs written before the change, and every other data type here, are unchanged.
>
> **Only PAID orders reach Swarm.** Until the Stripe payment confirms, the sealed box is held on the
> server (`.data/held-orders/`, one file per order, once the buyer heads to checkout; memory only before that) as
> ciphertext the server cannot open. Unpaid holds are deleted after 24 hours; paid ones as soon as
> they are stored. Server backups of `.data` keep copies for their own retention period.

> ⚠️ **CORRECTED 2026-08-01 after Fable review.** This section previously claimed crypto-erasure —
> "destroy or rotate the decryption key" — as mechanism 1. **That capability does not exist.** The
> order-sealing key is HKDF-derived from the account seed, derived client-side from the organiser's
> wallet signature or passkey (`packages/shared/src/crypto/xwing.ts`,
> `apps/web/src/lib/auth/identity-seed.ts`). WoCo never holds it, no key-destruction code
> exists, and it is deterministically re-derivable on any device — so it cannot be destroyed at all.
> There is also only ONE static encryption key per organiser, so it could never erase a single
> attendee's record. Do not reintroduce this claim anywhere.

1. **Removal from the platform (immediate).** The record stops being served or used — organiser
   dashboard, feeds, ticket lookups. This is what a data subject actually experiences on the day.
   Note this is removal from *use*, not from the network.
2. **Postage-batch expiry.** Swarm chunks persist only while a postage batch pays for them. Stop
   re-stamping a chunk and nodes garbage-collect it — protocol-defined: chunks with expired stamps
   cannot be used as proof in the redistribution game, so storers stop being rewarded and drop them.
   The hash manifest built for batch migration is the enumeration mechanism: migrate the hashes to
   keep, omit the hashes to erase, let the old batch die.

> ⚠️ **Mechanism 2 is not a per-subject mechanism.** Letting a shared batch lapse destroys
> everything stamped on it, not one person's record. Per-subject erasure of an attendee order is the
> slot overwrite on the separate attendee batch (#546, above). No published document may describe
> per-subject storage expiry.

**What we may honestly claim:** we cease to store the data and remove it from the platform
immediately, and, for an attendee order, we overwrite every chunk of it in its storage slot so
storers replace it, within the stated window.

**What we must NOT claim:** that the data is provably destroyed everywhere. Swarm is a public
network; a third party may have retrieved, cached or pinned a chunk before erasure. The overwrite
does not reach a copy stored under someone else's stamp, or retrieval caches. This limitation must
be disclosed *at the point of collection*, not buried.

### Servicing a request — the actual procedure

`apps/server/scripts/data-subject-request.ts`, run on the VM with the production
`EMAIL_HASH_SECRET` and cwd set to the server working directory (the stores are keyed by HMAC hash,
so the wrong secret reports "no data" for someone who has plenty).

    npx tsx scripts/data-subject-request.ts --email <addr>                      # Art. 15 report
    npx tsx scripts/data-subject-request.ts --email <addr> --erase              # Art. 17, all organisers
    npx tsx scripts/data-subject-request.ts --email <addr> --erase --organiser 0x…   # scoped to one controller

A ticket an organiser resent (#983) went to an address the buyer gave them, not the one typed at
checkout. That address is on the ledger row in `email-failures.json` for 90 days and, as an HMAC,
in `ticket-sales.json` `resends[].toHash` after; the report lists those sales (`ticketResends`), and
the ops lookup returns their orders (`resentTo: true`) - the order itself is filed under the
address typed at checkout.

It is a script, not an admin HTTP route: there is no admin identity in this system, and inventing an
admin bearer token guarding bulk erasure would be a worse attack surface than the problem it solves.
SSH is already the admin boundary.

**Suppression marks are never erased.** Under Art. 17(3)(b) the record of an objection is precisely
what lets the controller keep honouring it — deleting it would re-expose the person to the
organiser's next contact upload. The script therefore records a suppression mark *before* erasing
anything, so a crash between the two steps over-suppresses rather than under-protects.

**Three things the script cannot reach**, and which must be relayed to the subject:

1. The organiser's **sealed contact blob** on Swarm is encrypted to them; only they can rewrite it.
   They are the controller for their own list — forward the request. Deleting the contact there
   leaves a sealed tombstone (a hash of the organiser's address and the email, and the date), so
   the automatic buyer add does not restore it - the same reason suppression marks are kept. Removing the member from
   WoCo's list index makes them unsendable immediately (`/api/marketing/broadcast` rejects any
   recipient not in the index), and the suppression mark holds even if the organiser re-uploads.
2. **Order blobs on Swarm** - the script does not erase them; the operator burn route does
   (`routes/ops.ts`, see above). The order reference recorded onchain stays public.
3. **Stripe** holds its own payment records under its own retention obligations. That includes a
   corrected buyer's address: WoCo writes it to the payment on the organiser's Stripe account, erasing
   the order does not remove it, and it stays as long as the payment does.
4. **Copies the organiser downloaded** - exported CSVs (#798). Erasing the order also deletes WoCo's
   sealed door entry and held ticket copy for each of its tickets and removes them from the organiser's
   door scanners. For
   exported CSVs, tell the organiser of each affected event, naming the order, so they delete it from
   their copies (PRIVACY_POLICY §8 promises this; ORGANISER_TERMS §4 item 8 and DPA §3 item 5 oblige
   them). The organiser's contact is the email on their Stripe connected account.

**An erasure confirmation must not promise "no further contact".** If an erased buyer's event is
later cancelled, WoCo emails them that their refund is on its way, at the address they paid with or
the one the organiser corrected it to, read from Stripe at send time (#798, PR #801). PRIVACY_POLICY §5 and §9 say so.

### International transfers

Swarm nodes are worldwide with no controllable location. This is a restricted transfer under UK GDPR
Chapter V with **no adequacy decision and no possibility of Standard Contractual Clauses** — there is
no counterparty to contract with. The mitigating argument is that all sensitive payload is encrypted
client-side to a key held only in the EU/UK-based organiser's browser, so what leaves the jurisdiction
is ciphertext plus pseudonymous identifiers. The transfer is stated plainly to data subjects in
PRIVACY_POLICY §8. We revisit the position as guidance on decentralised storage develops.

---

## 7. Retention — proposal requiring a decision

> **UPDATED 2026-10-14 (#547) - attendee order answers now expire.** Each order is erased at the
> event's onchain end plus the period in the organiser's notice at the time of sale (6 UTC
> calendar months; 12 was also offered until 2026-10-22), by a daily sweep through the same erase as a request
> (`lib/attendee-batch/retention.ts`; standing instruction in DPA Annex 3). Anything it cannot be
> sure of is kept and counted on `/api/health` `orderRetention`. `ORDER_RETENTION_SWEEP` ships as
> `dry-run`; the period is kept only once it is `live`. The proposal below is history.
>
> **The "onchain end" is the event's end as the ORGANISER sets it.** On ledger2 the organiser can
> move an event's sales cutoff later by signature (a postponement) - at most two years ahead per
> move, and the move can be repeated. Every retention clock above that counts from the onchain
> end (order answers, door lists, held tickets) follows it, re-read within a minute. That is the
> controller's decision about its own event, not a bound WoCo holds.

A stated retention policy is mandatory (Art. 13(2)(a)) and cannot be "indefinite".

### Recommended: separate postage batch for attendee data

Attendee personal data must sit on a **different batch** from frontend assets, site content and
profiles. Reasons:

1. **Different retention needs.** App bundles and site content should be long-lived. Attendee data
   must be expirable. One batch cannot do both.
2. **Blast radius.** The platform batch already stamps recovery data, tickets, profiles and site
   pointers (`project_woco_batch_blast_radius`). Putting a short TTL on that is catastrophic — a
   missed top-up destroys the platform, not just old orders. There is already precedent: an expired
   batch killed a test site's feed manifest.
3. **Legal.** "We can delete attendee data on request" is only true if attendee data sits on
   something that can be allowed to expire independently.

### On the 14-day TTL idea

A 14-day TTL with continuous top-ups gives a ≤14-day erasure window — comfortably inside 30 days —
but it is **operationally dangerous**. One failed top-up and every live ticket dies. Recommend:

- **TTL floor of ~60 days** on the attendee batch, re-stamped on a rolling basis. Erasure is driven
  by **omitting a hash from the migration manifest**, not by the batch TTL being short. The TTL is
  the safety margin; the manifest is the delete mechanism.
- Retention clock tied to **event date**, not claim date. A ticket must survive until the event plus
  a dispute window. Proposal: **event date + 90 days**, then the hash drops out of the manifest.
- Erasure on request: removed from the platform immediately (access ends same-day), hash omitted
  from the next migration, chunk garbage-collected **within 30 days**.

### Stated erasure window: 90 days (owner decision, 2026-07-26)

UK GDPR Art. 12(3) requires a *response* without undue delay and within one month; it does not
require the technical erasure to complete in that window, provided the response explains the
timeline. **We state 90 days**, matching Eventbrite. Rationale: a shorter public commitment buys no
commercial advantage and removes operational headroom on a batch-migration mechanism that has
already failed once in testing. Removal from the platform happens immediately regardless, which is
the part a data subject actually feels.

Publishing 90 does not stop the practical window being shorter — it usually will be.

### Tickets are the holder's own record — a separate retention class

Attendee data splits into two things that must not share a retention rule:

| | Organiser's attendee record | Holder's ticket / POD |
|---|---|---|
| What | Order-form answers, contact details, purchase history | The signed ticket itself — proof of attendance |
| Whose purpose | The organiser's | **The holder's own** |
| Retention | Event date + 90 days, then dropped from the manifest | **Indefinite by default** — it is the holder's digital record |
| Erasure | On request, or automatically at the retention limit | Only on the holder's own request |

Storage limitation (Art. 5(1)(e)) constrains a controller keeping data for *its* purposes. A ticket
retained for the holder's benefit, at the holder's choice, is a different case — the same reason a
bank does not delete your statements on a storage-limitation theory. Indefinite retention is
defensible here **provided** it is disclosed and the holder can still erase on request.

This also resolves cleanly once per-user postage batches land: the holder's tickets move onto the
holder's own batch, and they control renewal directly. At that point WoCo is not the retainer at
all. Until then they sit on the platform batch and WoCo must honour erasure on request.

### Retention floor — cannot be deleted on request

Transaction records must be kept **6 years** (Companies Act 2006 s.388; HMRC VAT record-keeping).
This is an Art. 17(3)(b) exemption. Those records live in Stripe, which is correct — they are the
organiser's and Stripe's obligation, not something WoCo needs to hold separately.

---

## 8. Open items before launch

| # | Item | Owner |
|---|---|---|
| 1 | ~~Correct `CLAUDE.md` + `stripe.ts:5` — charges are **direct**, not destination~~ **Done 2026-08-01** — both now say direct charges | Claude |
| 2 | Confirm whether legacy destination-charge orders exist in production | user |
| 3 | ~~Configure log retention to match the 30 days stated in PRIVACY_POLICY §10~~ **Done 2026-10-06 (#547)** - journald MaxRetentionSec=30day; system logs rotate daily, keep 30; woco-server and bee-proxy container logs in journald. The bee-node container stays on json-file until its next restart (owner to OK) | user |
| 4 | ~~Decide + implement the separate attendee postage batch and manifest-driven erasure~~ **Done 2026-09-27 (#546)** - separate attendee batch; erasure is a per-order slot overwrite rather than manifest omission (§6) | Fable |
| 5 | ~~Settle the Swarm international-transfer position (§6)~~ **Done 2026-10-06** - stated plainly in PRIVACY_POLICY §8; sensitive payload encrypted client-side | user |
| 6 | ~~ICO registration (data protection fee) before processing begins~~ **Done 2026-10-06** - WoCo Network Ltd, registration number ZC266841, fee by direct debit; stated in PRIVACY_POLICY §2 | user |
| 7 | ~~Point-of-collection notices on all four surfaces (§2)~~ **Done** - all four carry one (§2); the generated-site policy page is item 8 | Claude |
| 8 | ~~Generated organiser sites need a privacy policy page~~ **Done 2026-10-11** - the organiser's privacy notice (`packages/shared/src/legal/organiser-notice.ts`), pre-filled from these documents and confirmed by the organiser, is a page of every site and single-event page, and linked from every checkout and the embed | Claude |
| 9 | **Organiser privacy contact.** `privacy@woco-net.com` is WoCo's contact *as controller* and stays WoCo's — it is not an organiser-facing setting. But §3 tells the attendee their order-form rights are exercised against the ORGANISER, and today the only identification of that organiser is their display name at checkout. They need a reachable contact of their own. Deliberately not built yet: it wants a verified address, which is the same problem SES domain verification solves (PRICING_AND_EMAIL §6 forbids onboarding organiser domains on Resend). Slot it in as an organiser-profile field once SES lands — the point-of-collection notice and the generated-site policy page (item 8) both read it. **Partly done 2026-10-11**: the organiser's notice carries a contact email they enter (pre-filled from their Stripe support email). It is NOT verified; until it is, the notice also tells attendees they can write to privacy@woco-net.com to be passed on, and an organiser with no contact shows only that | Claude, after SES |
| 10 | ~~Retention periods stated in PRIVACY_POLICY §10 that nothing enforced~~ **Done 2026-10-07** - the organiser's copy of order details is kept at the organiser's direction and erased on request (the row now says so; it never auto-expired); account data is deleted within 90 days of a request; marketing consent records expire as stated once #794 deploys (#547); logs are item 3 | Claude |
