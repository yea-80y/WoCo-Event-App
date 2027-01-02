# Ticketing

A ticket's whole life: how an organiser issues a series, how a buyer gets one, what makes it
genuine, and what happens at the door.

Stripe mechanics live in [PAYMENTS_INTEGRATION.md](./PAYMENTS_INTEGRATION.md); fee arithmetic
**only** in [PRICING_AND_EMAIL.md](./PRICING_AND_EMAIL.md) §7 / §15–§17; payout policy **only**
in [PAYOUTS.md](./PAYOUTS.md). This document is the lifecycle and the cryptography.

**Verified against `main` (94364b56) on 2026-10-05.**

---

## 1. The vocabulary

| Term | What it is |
|---|---|
| **Event** | An organiser's event. Content lives in a client-signed Swarm chunk; identity on chain is a `bytes32` event id from `registerEvent`. |
| **Series** | A ticket type within an event — supply, price, metadata, image. |
| **Edition** | One individual ticket: `woco.edition.v1`. 1-indexed, `1..totalSupply`. |
| **Manifest** | `woco.manifest.v2` — one signed object per series, committing to a Merkle root over every edition. |
| **Slot** | The on-chain record of one sold ticket: `slotOwner(eventId, edition-1)` on the ledger contract. |
| **Burner** | A single-use keypair generated at fulfilment. Its address becomes the slot owner. |

The naming is deliberately narrower than it used to be: "edition" replaced the older nouns as the
body noun, because **one shape now serves both** the ticket rail and standalone badge or
collectible issuance (the latter off for launch, `badgesAllowed = false`).

---

## 2. Issuance: one signature for a whole series

The single most counter-intuitive fact about WoCo tickets: **nothing signs an individual
ticket.**

```
for each edition 1..N:
    body_n  = { format: "woco.edition.v1", seriesId, edition: n, metadata, issuer }
    leaf_n  = keccak256( 0x00 || u32be(n) || dagCbor(body_n) )

tree        = OZ SimpleMerkleTree over the leaves, sortLeaves: false
                (leaves verbatim; internal nodes keccak256(sort(L, R)))
root        = tree.root

manifest    = { format: "woco.manifest.v2", totalSupply: N, issuer,
                metadataRoot: root, encoding: "cbor-v1", treeScheme: "oz-simple-v1" }
digest      = keccak256( dagCbor(manifest) )
signature   = personal_sign( "woco-manifest-v2\n0x" + hex(digest) )   ← ISSUING key
```

A ticket's authenticity therefore comes from **the manifest signature plus a Merkle membership
proof**, not from a per-ticket signature. Every constant above is pinned by golden vectors in
`packages/shared/test/edition/`; changing any of them is a format version bump.

Four details each defend against a specific attack or defect:

- **`sortLeaves: false`** keeps leaf index mapping 1:1 to `edition - 1`, so a proof's position is
  meaningful.
- **`u32be(edition)` inside the leaf** is the edition-swap / second-preimage defence: two
  editions with identical metadata still hash differently.
- **The `0x00` domain byte** separates leaves from OpenZeppelin's internal nodes.
- **`buildEditionTree` asserts `edition === index + 1` before anything is signed.** Defence in
  depth, before the signature rather than after.

`signManifestV2` **refuses** a key whose address is not `body.issuer`. A manifest signed by the
wrong key of a multi-key organiser verifies against nothing — and would be discovered at a door,
which is the worst possible place. Refuse at signing time.

`eventId` is deliberately **absent** from both body shapes. It never matched the on-chain event
id, could not join a manifest to its registration, and had zero production readers. The chain
binding is `manifestRef` alone.

### The verifier's contract

```ts
verifyManifestV2(value)                        // schema → digest → recover → compare issuer
verifyEditionInclusion(body, proof, root)      // recompute leaf → walk proof → check root
```

Both return `false` on any failure and never throw. Both **dispatch-refuse** the v1 formats:
schema validation runs first and a `woco.manifest.v1` or `woco.ticket.v2` object fails it whole,
before any cryptography runs. There is no compatibility branch — the v1 formats are deleted, and
pre-launch there is nothing to migrate.

And the rule that is easy to miss: **a valid signature does not prove this is the manifest the
organiser registered.** A trust-bearing path must *also* compare `manifestV2Digest(body)` against
the chain's `manifestRef`.

---

## 3. Sale and mint

Card is the only live rail (`cryptoPaymentsAllowed = false`, `freeEventsAllowed = false`). A
ticket costs at least `MIN_TICKET_PRICE` (one unit of its currency, `features.ts`, #694), checked
in the editor, at publish and by the server.

```
 1. RESERVE   POST /api/events/:id/series/:sid/reserve
              An atomic 10-minute hold. `available` is physical remaining;
              /reserve subtracts held seats when it allocates. A hold on a
              payment page lasts past its ten minutes only until somebody
              else wants the ticket: the page is closed at Stripe first, and
              one already paid keeps it.

 1b. SEAL     While the buyer fills in the form, their browser seals it to the
              organiser's X-Wing key and sends the box to
              POST /api/stripe/prepare-order. The server HOLDS it (not on
              Swarm) and returns its ref plus a token (#546, #661). The box
              declares the key it was sealed to; one sealed to a key the
              organiser has since replaced (a passkey removal, #186) is
              refused ORDER_KEY_STALE naming the current key, and the page
              re-seals once - here and again at checkout.

 2. CHECKOUT  POST /api/stripe/create-checkout → Stripe Checkout, a DIRECT
              charge on the organiser's connected account. The server stamps
              eventId, seriesId and the VALIDATED on-chain event id into the
              session metadata, and an HMAC over everything fulfilment acts on
              into `client_reference_id`. A buyer who comes without a hold is
              given one here, by the same rules. Refused for a cancelled event,
              or when the sponsor's hourly mint cap cannot cover the order.

 3. WEBHOOK   Stripe → fulfilment (apps/server/src/lib/stripe/fulfilment.ts),
              only for a session whose provenance (OUR application fee) and
              integrity tag verify (lib/stripe/checkout-provenance.ts):
              a. mark the held box paid. With none, the server seals a minimal
                 order itself (ticket type, buyer email and address)
              b. one ephemeral BURNER keypair per ticket
              c. batchClaimFor(onChainEventId, burnerAddresses, orderRef)
                 as the platform sponsor, chunked
              d. each burner signs its own ticket message — then the key is
                 DISCARDED. It never touches disk or any store.
              e. store the paid box on the attendee batch (a retry worker
                 finishes it if this step fails)
              f. email the ticket: a composite PNG plus a /ticket.html#… link
```

**Why the metadata can be trusted.** Organisers now have their own Stripe Dashboard
(`stripe_dashboard.type = full`, #645), so they can create sessions and edit metadata. The webhook
therefore trusts a session only when it carries an application fee this platform can read (proof
we created it) and its `client_reference_id` tag verifies (proof nothing changed since). A foreign
session is ignored and never refunded; a tampered one is refunded and alarmed. When the dashboard
type was `none`, the organiser simply could not write metadata - that reasoning is superseded.

**Which on-chain event to mint against comes from server state only, never from the event feed.**
That used to be re-read from the feed at mint time — and for a client-signed event, that feed is
the *creator's* chunk. So every check performed at checkout held at charge time and not at mint:
re-signing the chunk in between re-pointed the mint, with the money already taken. The mint
target is now the id validated into the Stripe session at checkout, falling back to this server's
own registration record — and **if both exist and disagree, the sale is refunded rather than
minted against either.** The validated id is a registration the server no longer stands behind;
the record may have moved under an in-flight session and could drain the wrong event's supply.
Refund is the only outcome that does neither (`fulfilment.ts`, the #426 tripwire).

**Which signer an event's feed is read under comes from server state only, never from a request.**
The money path (`getEvent`) asks, in order: the record pinned at create
(`.data/event-feed-signers.json`, #670), then the public directory, then the platform feed for
legacy events. The record is what lets an UNLISTED event sell at all; before it, such an event
sold only for the 10 minutes its create primed the cache. A recorded event whose feed names a
different `creatorAddress` than the one recorded reads as not found, because that field decides
which Stripe account is paid.

Two more properties of that path:

- **The event feed is fenced.** A Swarm hiccup while fulfilling degrades the ticket *email* — a
  title, a series name — not the sale. It used to degrade to "no v2 path" and refund.
- **Any failure after the charge triggers an automatic refund.** Refunds Stripe refuses to create
  land in `.data/pending-refunds.json` and raise a `/api/health` alarm, because the alternative
  is a buyer charged with no ticket and no alarm.
- **A mint that may have been sent is read from the chain before it is refunded (#994).** A
  failure before the raw send (estimate, a contract refusal) refunds at once. After it (a send
  timeout, "already known", an RPC blip while waiting) the server reads the receipt and the
  `SlotClaimed` logs of the sale's own burners for up to 10 minutes and delivers the tickets if
  the mint landed (`lib/chain/mint-resolve.ts`). Only a mint still unknown at the bound is
  refunded, logged as `[mint-unresolved]` with its hash and burners: a slot that lands after its
  burner key is gone cannot be signed, and version 1 of the ledger has no `reissue`.

`registerEvent` is **not idempotent** — it derives the event id from a sponsor-nonce counter, not
from the manifest — so registering the same series twice creates two events. That is why
`register-once.ts` and `.data/onchain-events.json` exist, and why losing that file stops sales.

**Which contract** (#563, #665) is part of the same record: each registration names the chain,
address and version it was made on, and the mint, every pre-charge read, the door pack and
delete-safety follow it (`registrationContractFor`). A successor contract therefore runs beside
the old one — only new registrations go to the env-selected contract. A charge, though, mints
only on the ACTIVE chain (`saleContractFor`): after a `WOCO_EVENT_CHAIN_ID` flip a record on the
old chain still verifies at the door, but create-checkout refuses it and fulfilment refunds a
session paid across the flip. Records from before #563 carry no contract and resolve to
today's env contract, or to the chain's V2 once env selects the ledger (`legacyEventContract`).

**The ledger's hourly mint cap** (#662, #665): create-checkout refuses a sale the sponsor's
`sponsorMintAllowance` cannot mint (read uncached), and names a retry time only when waiting
helps — never for cap 0 (the Safe's stop), never for an order bigger than the whole cap.
`/api/health` `ticketMinting` alarms below `TICKET_MINT_ALLOWANCE_MIN`, and when a busy hour uses
more than `TICKET_MINT_ALARM_PCT` of the cap (#672). The gate is a read, not a
reservation: it does not net out open holds or concurrent checkouts, so several passing against
the same headroom can all be charged and the ones the cap then refuses are refunded.

### Why a burner, and not the buyer's address

Because most buyers do not have one. A card buyer who never touches a wallet still needs an
on-chain ticket, so the platform mints to a fresh address whose private key exists just long
enough to sign one message.

The consequences are worth being explicit about. The **on-chain slot owner is the trust root**
— it is the thing a verifier compares against, and it is public. The burner key is not custody:
it signs once and is gone, so there is nothing to steal and nothing to lose. Transferability and
resale are therefore *not* a property of the burner; they belong to the attendee-gate binding
layer ([ATTENDEE_GATE_RESALE_PLAN.md](./ATTENDEE_GATE_RESALE_PLAN.md)). `WoCoTicketLedger` does
have owner-authorised `transferSlot` and `transferSlotWithSignature` (gasless, EIP-712), but only
the current owner's key can call or sign them, a burner's key no longer exists, and no app flow
uses them today.

---

## 4. What makes a ticket genuine

Every ticket reduces to one canonical message — **locked format**, in
`packages/shared/src/ticket/canonical.ts`:

```
woco-ticket-v1\n
{onChainEventId}\n     lowercase 0x-prefixed bytes32
{seriesId}\n           verbatim
{edition}\n            decimal, unpadded, 1-indexed (slot + 1)
```

Signed EIP-191, so a verifier must use `verifyMessage` / `recoverAddress` **with** the
personal-sign prefix — not raw keccak256. Verification is one comparison:

> `ecrecover(ticketSig, canonicalMessage) == slotOwner[onChainEventId][edition - 1]`

The emailed link opens a **static page on the app origin**, not a server route:

> `https://woco.eth.limo/ticket.html#{eventId}/{seriesId}/{edition}/{sig}?t=…&d=…&l=…&n=…&i=…&g=…`

Everything after `#` is the URL fragment, which a browser never sends in a request, so the
signature reaches no server, CDN log or mail link scanner. The page draws the QR on the phone
and can save it as an image (canvas, `blob:` download), so it works with no signal. Its CSP pins
its one inline script by hash and sets `connect-src 'none'`; the only fetch is the event image,
from one of two content gateways (`g` indexes `TICKET_IMAGE_GATEWAYS`, so the link names no
host). One format, three users: `packages/shared/src/ticket/link.ts` (built by
the email, read by the page and by the scanner's `parseTicketQr`).

The page does **not** verify the ticket - the door does. The display fields after `?` are not
authenticated: anyone holding the link can edit them, as they could a screenshot. The retired
`/t/…/{sig}` route answers 410 and echoes nothing; it put the signature in the request path.

There was once a `woco-claimed-owner-v2` owner-binding attestation. It was **deleted**: an audit
found it was produced by nothing and verified by nothing, and an unverified signature field
sitting in a public blob invites someone to trust it later without noticing that nothing ever
checked it. Ownership that is actually enforced lives on chain and in the gate binding store.

---

## 5. At the door

The scanner is a standalone PWA (`dist-scanner/`, built from the same `apps/web` source) with no
auth stack, no external fonts and no Swarm reads. It is provisioned entirely by a **door-pass
URL**. Whether it can admit offline depends on the pass's door mode (below).

```
Organiser (session-authed):
  POST /api/events/:id/door-pass/challenge  a nonce sealed to the account's order key (120 s,
                                            one per account + event, 10/min 60/h per account)
  POST /api/events/:id/door-pass       issue or rotate the event's door pass AND register its
                                       door entries key - needs the order-key proof
  POST /api/events/:id/checkin-roster  store AES-GCM roster CIPHERTEXT — the key
                                       is never sent to the server
  GET  /api/events/:id/checkin-status  live counts for the dashboard

Scanner (X-Door-Pass + X-Scanner-Device headers):
  GET  /api/checkin/:eventId/pack      verification pack (binds a "single" pass)
  GET  /api/checkin/:eventId/entries   later sales' sealed email + card name, ?since=<cursor>
  POST /api/checkin/:eventId/claim     admit ONE ticket - first claim anywhere wins
  POST /api/checkin/:eventId/sync      merge this device's check-ins, get all (an expired
                                       pass: upload only, for 30 days, answered with an ack)
```

The pack holds only public or derivable data — on-chain slot owners, voided slots, the merged
check-in set, the door mode, and for allocated seating each slot's seat and its label (pack version 2,
`X-Scanner-Pack`; docs/SEATING.md "Door + tickets") — plus the roster ciphertext. An owner or seat
the server could not read is `null`: "couldn't confirm" at the door, never "no ticket". The pass URL fragment carries one **pass
secret P** and it never reaches the server: P = HKDF(account secret, `woco/door-pass/v2:{eventId}:{jti}`),
derived, never stored (#186), so any of the organiser's passkeys can show the pass or re-push the
roster. P is no key itself: the roster's AES-GCM key (`woco/door-pass/v2/roster-aead`) and an X-Wing
**door entries key** (`woco/door-pass/v2/entries-kem`) are both HKDF children (`shared/checkin/`). The
dashboard picks the jti, so it issues the pass and registers the door entries public key in one
request - after proving it holds the account's CURRENT order key (`lib/checkin/door-key.ts`): the
challenge seals 32 random bytes to that key (`woco/door-key-proof/v1`, AAD = event, account,
challenge id) and the pass request carries HMAC-SHA256(nonce, transcript of event, account,
challenge, jti, mode, door key ref), checked over the server's own event and account. The challenge
is single-use and dies with a restart (the page asks once more). Not the content-feed signer: it is
cached beside the session with no expiry, so it proves no unlock. So a stolen session alone issues
no pass and cannot choose who later buyers are sealed to, and a jti is never reused. A passkey
removal moves the account to a new secret, and the server revokes passes from the older generation.

**Door entries - the live attendee list.** After the ticket email, fulfilment seals each issued
ticket's email, Stripe card name and code (`woco/door-entry/v1`, AAD = event, jti, series, edition) to the
current, unexpired pass's door key and appends it to `.data/checkin-door-entries/` (`lib/checkin/
door-entries.ts`); scanners poll `/entries` after a cursor. No order answers (the server cannot read
them). An erased order deletes its sealed lines and logs a final removal that also hides the ticket's
roster entry on every online scanner; regenerating the pass replaces the log; it goes with the roster
2 days after the onchain end (an hourly sweep, `lib/checkin/roster-retention.ts`). A leaked link also
shows buyers who buy after the leak, until the pass is regenerated or expires.

On the scanner (`lib/scanner/door-entries.ts`, `store.svelte.ts`) each tab polls `/entries` on the
pack refresh tick, after the pack, and once after provisioning, following `more`. The list is kept
per event in `woco-scanner-v2` (a kv key, so no version bump), restored only under the pass it was
opened under, and started again by a new pass; a reply that lands after the tab moved to another pass
is dropped. The Attendees list is the organiser's roster first, then sales (their name tagged as the
card name); a removal hides both. Display only: no door decision reads door entries. A link whose
door key the server does not seal to shows a warning instead of silently opening nothing.

**After the event the phone deletes it.** When a pass has expired - its `exp` on the phone's clock,
or a server 401 `expired` (the clock may be wrong) - the phone deletes that event's roster, pack,
door entries and pass secret, at boot, on the refresh tick and when the tab comes back; a tab
showing it leaves for the provision screen. Check-ins (ticket, time, device id) stay while unsynced,
still counted, and so does the pass token (no personal data): the other-events sync keeps uploading
them with it. `/sync` takes an expired pass's upload for 30 days after its `exp`
(`EXPIRED_PASS_UPLOAD_MS`), only while it is still the event's active pass (same jti, key generation
not behind), and answers `{ acknowledged }` with no check-in set and no conflicts; `/pack`, `/claim`
and `/entries` refuse it. The event goes once nothing is unsynced, or 30 days after the pass ended. A
dead pass loses its token at once and uploads nothing; otherwise it is cleaned up the same way. Per
event, decided again inside one IndexedDB transaction, so a live pass - or one another tab has just
set up - is never touched (`events.ts` `endedEventAction`, `db.ts` `cleanUpEndedEvent`). Attendee
data is only ever written while the pass that fetched it is still the stored one, with its secret,
so a late reply cannot bring names back.

**A ticket is admitted once, across every scanner (#641).** Check-in is a capacity control, so a
second admission is a crowd-safety defect, never a statistic to reconcile afterwards. The organiser
picks a door mode when issuing the pass, and a pass without one is `several`:

- `single` - the server binds the pass to the first device that loads the pack
  (`bindSinglePassDevice`) and refuses every other with `409 wrong-device`. That device is the only
  door, so it admits from its own set and works with no signal; it syncs when it can.
  Regenerating the pass is how it moves phones, and a device that learns its pass is dead stops
  admitting. It learns that only from a server answer: a bound phone that is OFFLINE when the
  organiser regenerates keeps admitting until it next has signal, and the new pass's phone does
  not know those tickets. The dashboard tells the organiser to bring the old phone online and
  let it sync first; nothing can enforce it for a phone that cannot be reached.
- `several` - every admission is `POST /claim`: `claimCheckin` is synchronous, persists before it
  answers, and returns `admitted` to the first claim and `already-in` (with the holder's record)
  to every other. `/pack` refuses a scanner that sends no `X-Scanner-Device` in every mode: a
  bundle from before #641 ignores the door mode and would admit offline on a shared door. The scanner shows green ONLY on a confirmed `admitted` for that exact ticket.
  No signal, a timeout (4s), a 5xx or a malformed answer is a grey **couldn't confirm** - not
  admitted. A scan attempt carries a `claimId` kept until an answer arrives, so a retry after a
  lost response is the same attempt and reads `admitted`, not its own duplicate. The retry must
  come from the same device: claimIds reach every scanner on the pass, so one alone is replayable.

**A ticket that can be sold on is never let in from the phone's list alone.** Behind `FEATURES.resaleAllowed`. A `single`
phone is the one door that decides by itself, so its pack says which tickets it may not decide (`askFor`, pack version 3;
`lib/resale/door-list.ts`): `"all"` while a ticket of that event can still be put up for resale, then only the ones still
changing hands. For those the phone asks the server, as a `several` door does, and with no signal it says "couldn't confirm".
Before the server gives the second kind of list it records that the event's resale has stopped for good
(`.data/resale-stops/`, never undone): a phone holding that list may never connect again. It can from the organiser's closing
time, from a day before the start when resale is off, or from "stop resale" (`POST /api/events/:id/resale/stop`). Anyone
already paying still gets their ticket; it is one of those named. Anything the server cannot read is `"all"`. Events whose
tickets cannot be resold (allocated seats, ledger version 3) get the pack as it was.

On the phone (`lib/scanner/admission.ts` `mustAsk`) a scan is decided by the list its code was checked against, never by one that
landed meanwhile. A code that is not the ticket's gets one fresh list before it is refused: it may be the new holder's. Names
follow the ticket too: each entry of the organiser's list and each door entry carries the code the ticket had when it was that
person's (`RosterEntry.owner`). Once the ticket has another code the name leaves the list, and a check-in by name is asked for
under that person's code, so nobody gets in by name on a ticket they have sold. The organiser's list pairs the two correctly
because the orders are read through `lib/ticket-move/slot-orders.ts`: while a ticket is on its way to a buyer, the seller's order is
theirs only as long as the ledger still has their code.

A check-in set that exists but cannot be read fails closed (every claim refused), because reading
it as empty would admit everyone again. `/sync` still merges records, and a conflict (one ticket
recorded by two devices) is now a defect to investigate, not an expected outcome.

**Refunded tickets (#645).** A refunded or charged-back sale still verifies on chain (the contract
has no per-slot void), so the pack carries `voidSlots` per series from `.data/ticket-sales.json`,
keyed by (on-chain event, contract, slot) — never the orderRef. A refund in FULL voids once the
money is on its way back (`pending` or `succeeded`; a failed one lifts the void); a partial refund
voids nothing and raises an alarm, since which ticket it was for is unknowable. A chargeback, even
on part of an order, voids every slot of its sale and a won dispute lifts it; an inquiry voids
nothing (#696, #699, #700). The scanner checks it only AFTER the owner
and signature pass: a forged QR for a refunded slot still reads `invalid`, and a genuine one reads
`refunded`, consumes no check-in, and is refused on the roster too. A device learns of a refund on
its next pack refresh. The ticket page cannot say "refunded" — it makes no requests by design; the
organiser's orders view shows `Refunded` / `Part refunded`.

**Cancelling an event (#644; #703, #704).** The organiser types the event's name to confirm
(`POST /api/events/:id/cancel`); it is one-way. From then on checkout, holds and fulfilment refuse
the event (`.data/event-cancellations.json`, fail closed if unreadable), and a worker refunds every
sale in full from Stripe's current state. Each landed refund voids its tickets through the path
above, so the door does not wait for a webhook. Payouts for the event stay held until its refunds
settle ([PAYOUTS.md](./PAYOUTS.md)).

---

## 6. Certificates and badges

The same issuance machinery serves awarded credentials: `woco.cert.v1` plus
`woco.cert-challenge.v1`.

The two rails disagree about exactly one thing — how many bodies the Merkle root covers. On the
ticket rail a body is an **edition**, one per claimable slot, and the contract sells each one. On
the certificate rail a certificate **names its holder**, so there is one template body and
`totalSupply` is a declared cap no chain enforces. Everything downstream of that disagreement is
identical, which is what guarantees the two rails cannot drift into signing bytes that differ
from the bytes a verifier checks.

The certificate rail keeps **two** signing prefixes, because two different keys sign two
different objects: the issuer signs the certificate, the holder signs the possession challenge
that answers for it. One shared prefix would let a certificate's bytes be replayed as a challenge
answer, or the reverse.

The holder side is still **ed25519** — see
[IDENTITY_AND_KEYS.md](./IDENTITY_AND_KEYS.md#4-what-changed-in-the-issuer-curve-migration-443).

**Scope note:** the certificate rail is built and merged but sits **outside launch scope**, and
its supervised end-to-end sequence has not been run against a real holder.

---

## 7. The attendee gate (the account unlock)

Anything that costs the platform storage or sponsored gas needs an unlocked account: claiming a
sub-ENS name, saving a profile or photo, writing a like or follow, raw uploads, issuer
statements, an account's first device record, and every sponsored userOp the ZeroDev policy
webhook pays for (#753, #757, #758). Any one condition passes
(`apps/server/src/lib/gate/check.ts`, owner decision 2026-09-14, #575):

1. a **ticket binding** exists — the parent proved rightful possession of a purchased ticket;
2. the parent has **published events** — brands claim names without buying tickets (every
   publishable event already needs Stripe, so this is 3 by another route);
3. the parent completed **Stripe verification** — the stored flag, written only from Stripe's own
   answer; or
4. a **confirmed referral** — someone this account invited verified with Stripe.

A read that cannot answer refuses, never allows. A refusal is `403 ticket_required`, which the
client turns into the unlock popup. `ATTENDEE_GATE_DISABLED=1` is a rollout kill-switch; status is
still reported so the UI can be exercised with the gate off.

---

## 8. What has been removed — don't reintroduce it from older docs

| Gone | Why |
|---|---|
| **The v1 claim rail** | `POST /claim` allocated an edition by scanning a Swarm editions feed. The editions feed was retired first, so the route could not mint for anything created afterwards. Deleted; the events contract is the only ticket ledger. `claims.ts` now holds only `claim-status`. |
| **The organiser approval flow** | Routes, flags and UI all deleted with the v1 rail. Tracked for return on the v2 contract rail (#202). |
| **Any free-ticket path** | An accepted consequence of the above: there is no v2 mint path for a free ticket yet. `freeEventsAllowed = false`, so nothing live changes. |
| **`woco.manifest.v1` / `woco.ticket.v2` / the v1 cert format** | Deleted and dispatch-refused by every verifier. |
| **The server-rendered ticket page `/t/…`** | Put the signature in the request path. Replaced by the static `/ticket.html` page (#690); `/t` answers 410 and echoes nothing. |

## 9. Which contract

> **Which contract you are on is env-selected.** Production selects `WoCoTicketLedger` on
> Arbitrum One (since 2026-10-19) through `WOCO_EVENT_CHAIN_ID`, `WOCO_EVENT_VERSION_{chainId}` and - because
> `DEPLOYED_LEDGER` in `apps/server/src/lib/chain/event-contract.ts` is still an empty map -
> `WOCO_EVENT_ADDRESS_LEDGER_{chainId}`. Unset, the server defaults to chain `84532` (Base Sepolia)
> and version `v1` — a different contract entirely. None of these variables is in `.env.example`.
> `/api/health` `ticketMinting` reports the chain, contract and version actually in use.

`WoCoTicketLedger` replaced `WoCoEventV2` for new registrations. It stamps the **real organiser**
as owner of record (V2 stamped `msg.sender`, the sponsor), holds no funds, caps each sponsor's
mints per hour, and has owner-authorised slot transfers (§3). The same source is deployed on
Arbitrum One (2026-09-25); the server is not switched to it yet. Registrations made on V2 keep
verifying through their own recorded contract (#563). Addresses: [DEPLOYMENTS.md](./DEPLOYMENTS.md)
and the contracts repository's `deployments/*.json`.

**Version 2 (`ledger2`, #983) - deployed on Arbitrum One 2026-11-03 at
`0x5cD8394EF7A4E50403fF72d6aDDd4582332A6050` (block 520749813, WoCo-Contracts
`deployments/42161-ledger2.json`); new events register on it once the server selects it.** A successor
`WoCoTicketLedger` at a new address: `WOCO_EVENT_VERSION_{chainId}=ledger2` plus
`WOCO_EVENT_ADDRESS_LEDGER2_{chainId}`. Keep `WOCO_EVENT_ADDRESS_LEDGER_{chainId}` set - version-1
registrations keep minting and verifying on their recorded contract, and a record from before #563
stays on V2, never either ledger. What it adds: the registrant can change supply and move the cutoff
later; card sales mint **bearer** slots (`batchClaimBearer`, never `batchClaimFor`), which `reissue`
points at a new burner IN PLACE - same slot, so same edition (slot + 1, the manifest's leaf) and no
seat used - until a holder moves the slot (`held`); the owner can switch bearer mints off for good
(`disableBearerMints`) once holders keep their own keys (#298). The checkout reads that switch
before charging (`readBearerMintsOn`; `ticketMinting.checks.bearerMints` goes red when it is off).
After a reissue the old ticket's signature no longer recovers to the slot owner, so the door refuses
it once its pack refreshes. Raising supply does not extend the registered manifest, so it stays
unusable until a manifest-extension rule exists; lowering works. Rollback: an older build does not
know `ledger2` records - it keeps them on disk, serves none (those series stop selling) and raises
`unreadableRecords`.

Cutover order, so no event is ever registered that a passkey removal cannot find: (1) fill
`LEDGER2_DEPLOYMENTS` in `@woco/shared/ticket/ledger2` with the address and the deploy receipt's
block (Arbitrum's own block number, not the L1 one), merge; (2) deploy the frontend from that
main; (3) only then set `WOCO_EVENT_VERSION_42161=ledger2` on the server. A frontend without the
entry finds no ledger, so its removals move no event keys and count that work done. The server
refuses `ledger2` on any chain but the Kernel chain (42161): an event's organiser is the account's
Kernel, which exists only there. Before (3), set `LEDGER2_RELAY_PRIVATE_KEY` on the server and fund
it: from the moment a ledger2 is configured, `/api/health` `ledger2Relay` is red without it.

**Organiser changes on ledger2 (step 1 of the go-live).** The organiser holds an event's terms: its
ORGANISER KEY signs (`@woco/shared/ticket/ledger2-terms`, the ledger's own EIP-712 types) and WoCo's
relay key submits, paying the gas; it holds no role on the ledger, every signed path ignores
`msg.sender`. The browser reads every value it signs over from the chain and checks each digest
against the ledger's `*Digest` view before signing. One save is ONE Multicall3 transaction: seat
moves first and all-or-nothing, then terms writes, each allowed to fail alone (a terms write bumps
`termsNonces`, which every seat move commits to). The server pays only for its own ledger2
registrations of the signed-in organiser, recovers every signature locally first, simulates the
whole batch, and holds one relay per on-chain event at a time (`lib/event/ledger2-relay.ts`).
- Capacity: down to sold + held (a cut under live baskets is refused with the time they lapse), up
  to the registered supply. The feed's `totalSupply` stays the registered number.
- Sales end: the chain cutoff moves first, then the feed's `endDate` (`update-meta`). The end memo
  is 60 s on ledger2 and dropped when our relay extends it (#995); create-checkout and reserve read
  `getEventStatus` fresh there.
- Cancel: `POST /:id/cancel` takes the signed cancels, checks them BEFORE it writes the record,
  records (money stops, refunds start), then relays. A chain or relay failure leaves the record
  standing and the dashboard offers "Finish cancelling". A chain cancellation the server has not
  recorded refuses sales and turns `ledger2Relay` red until the organiser confirms it.
- "Cancel" on a change still saving is a revoke at the SAME nonce; whichever lands first wins and
  the browser reads the chain to say which. A revoke refused for a moved nonce (`nonce_moved`)
  means the change landed or was replaced.
- A batch that reverts on chain publishes its signatures; a request may carry "abort" revokes, sent
  only then, so a dependent seat rearrangement cannot be landed part-way (audit 1156 L-1).

**Version 3 (`ledger3`) - on Base at `0x8F5794FE12067930D7DE07Da5d0E71d5D98D30b8` (block 67082295).**
The app can read it, register, mint and sell on it, and relay its signed changes; no server is pointed
at it yet. A version this build could not mint on, or finish a stopped order on, is refused before any
charge (`mintBuilt`, `/api/health` `ticketMinting.checks.mintBuilt`). What a version does is ONE table,
`@woco/shared/ticket/ledger-traits`; nothing compares a version's name
(`packages/shared/test/no-ledger-version-literals.test.ts`). What differs from version 2:
- **One organiser key per account**, not per event. Until the account sets it (`setAccountKey`, in the
  same operation as a passkey removal) each event follows the key its registration named, and only one
  of those is ever recorded as spent. So the server registers every event of an account under the same
  key (`lib/event/account-key-rule.ts`): the account's key read at `safe` and `latest`, or, while none
  is set, the key our own earlier registrations gave it (`lib/chain/registration-keys.ts`). Until the
  account names its key onchain, one of its OWNERS must also sign for it (`organiserKeyBinding.ownerSig`,
  `buildOrganiserKeyOwnerMessage`, format FROZEN): that key holds the event's terms and tickets, and a
  signed-in session alone must not choose it. The browser asks for the owner's confirm at the publish
  tap and reads the event's key back from the chain after registering. Anything unreadable refuses. When the platform's sponsor key is replaced, its old address goes in
  `PAST_SPONSORS` there in the same change, or its events drop out of that check.
- **The registered end** is the organiser's own date or a refusal, on the chain's clock, at most 730
  days ahead (`lib/event/registration-end.ts`). Version 2 raises a passed end to an hour from now.
- **An ended event** can no longer be cancelled onchain by its organiser; WoCo's own cancellation and
  its refunds do not depend on that.
- Signed changes are valid for at most 6 hours (48 on version 2; the app signs for one), and the two
  signed seat moves are `reseatWithSignature` / `reseatBearerWithSignature`.
- Tickets are replaced by the organiser's signature, not by our sponsor (`reissue` is gone), so ticket
  moves and resale refuse there. Who holds a ticket is read from its slot, never from claim logs.
- **A ticket's one-off key can be made again until the ticket is delivered** (`lib/ledger3-mint/keys.ts`),
  because we could not replace a ticket whose key was lost between the mint and the email. Each order gets
  a random value in `.data/no-backup/ledger3-mint-seeds/`, written BEFORE any key exists; with
  `LEDGER3_MINT_SEED_SECRET` from the environment it makes the order's keys, and neither does alone. No
  value on disk = nothing is sent. The keys move nothing onchain: they sign the door code, which is then
  emailed. `apps/server/scripts/backup-data.sh` leaves `.data/no-backup/` out, always. `/api/health` `ticketKeys`.
- **An order the server stopped in the middle of is finished by the server** (`lib/ledger3-mint/finish.ts`:
  25 s after boot, then every two minutes, and every half hour for an order that has waited an hour; `redeliver`
  does one now). The chain is read, and the SAME
  fulfilment runs again with the same keys: minted = its tickets are signed and emailed (identical codes,
  should an email go twice); proved at a FINALISED block that it can never land = refunded; not known =
  the signed transaction is handed to the node again and the order waits. Once something is signed,
  nothing here refunds it earlier than that proof, a mint that failed in front of us included. The
  organiser can replace a ticket without this server hearing of it, so "its key holds nothing" is never
  read as "never minted": a ticket keeps the order reference it was minted with, and that is looked for
  (`look.ts`). Such an order, one whose keys cannot be made again, one whose refund was begun, one
  whose tickets got other numbers in a reorganisation and one whose event ended before its tickets went out are left to an operator, as is an order stopped before
  anything was signed.
- **The value its keys come from is deleted** once the sale is over and its tickets are at a `safe` block,
  or nothing of it can land; for an order with no tickets at the latest a day after its record closed; and
  always two days after the event. Tickets whose email failed and of which no copy is held keep it until then.
- **Every mint names a receipt fingerprint.** Ours is one fixed public value, `NO_RECEIPT_ROOT`
  (`@woco/shared/holding/no-receipt`), so anybody can see that the sale carried no receipt.
- **No sale on an end that is not known** (`lib/event/sale-end.ts`): the end is read fresh and must be 5
  minutes ahead; when it cannot be read, one read earlier must be 30 minutes ahead, else the buyer is
  asked to try again. Earlier versions let the sale go on when the read fails.

On every ledger version, a mint refused by the sponsor's hourly cap waits when the cap lifts while the
order may still be sent, instead of refunding.

> **Superseded (kept for the record).** Until 2026-09-24 the ledger was "written, reviewed and
> merged, and not deployed", and `DEPLOYED_LEDGER` was empty so that selecting it early failed
> loudly with "No WoCoEvent contract deployed". The map is still empty in code; production now
> supplies the address by env.
