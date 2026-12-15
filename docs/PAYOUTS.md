# Payouts — how organiser money moves

Authoritative for payout timing, the Stripe Connect configuration it depends on, and
the constraints Stripe imposes on it. Pricing/fee arithmetic lives in
`PRICING_AND_EMAIL.md` (§15-§18 are the current sections); this doc is the mechanism.

Built 2026-07-27. Every Stripe behaviour below is either quoted from their docs with a
link, or flagged **UNVERIFIED**. Nothing here is inferred.

**Status (2026-10-05):** live on Stripe test keys (pre-launch). New connected accounts get
the full Stripe Dashboard (§4.1, #650). Refunds, chargebacks and event cancellations now void
tickets and hold payouts (§2, "Refunds, voids and cancellations").

---

## 1. The model in one paragraph

Ticketing is future delivery: the buyer pays now for something delivered later. If an
organiser is paid immediately and the event is then cancelled, refunds hit an empty
balance and someone else absorbs the loss. So every connected account is created on a
**manual payout schedule** and its takings are released by a job after the event has
happened. This is Stripe's own recommended pattern for our vertical, not our invention —
their support, 2026-07-27:

> "This is the recommended pattern for future-delivery businesses like event ticketing,
> as it lets you hold organiser funds until after the event date and only release them
> when you're satisfied the event has taken place."

We deliberately do **not** use `delay_days`: self-serve caps it at 7 days, and going
beyond needs an account-team "backend extension". Manual has no such ceiling.

**Do not call this escrow.** Stripe, verbatim: *"Escrow has a precise legal definition,
and Stripe doesn't provide escrow services or support escrow accounts."* The funds sit in
the organiser's own Stripe balance throughout. We control *when they are released*, and
nothing more. The legal docs must use "delayed payouts", never "escrow" or "we hold your
money".

---

## 2. What was built

| File | Role |
|---|---|
| `lib/stripe/payout-policy.ts` | Every timing constant + Stripe's hold ceilings. The only place these numbers live. |
| `lib/stripe/payout-ledger.ts` | `.data/stripe-payout-ledger.json` — one entry per paid session, with its release date. |
| `lib/stripe/payout-intents.ts` | `.data/stripe-payout-intents.json` — write-ahead journal of in-flight payouts (see Crash safety). |
| `lib/stripe/payout-release.ts` | The sweep: decides what is due, pays it, marks it. Hourly. |
| `lib/stripe/payout-minimums.ts` | Stripe's minimum payout per account country (its local currency only), copied from Stripe's table. |
| `lib/stripe/payout-schedule.ts` | `ensureManualPayoutSchedule()` — sets `interval: "manual"`. |
| `scripts/payout-schedule-audit.ts` | Audits (and with `--fix`, corrects) the schedule on every existing account. |
| `GET /api/stripe/payouts` | Organiser's own held/released takings. Backs the terms' promise to tell them when funds release. |
| `lib/stripe/payout-view.ts` | Ledger → the organiser-facing response. `netIsFinal` + settlement-currency keying live here. |
| `POST /api/stripe/account-session` | Client secret for the Connect embedded components on the payouts screen (replaced the deleted Express `dashboard-link`). Minted per request, never stored. |
| `creator/payouts/PayoutsScreen.svelte` | The organiser's Payouts screen at `#/creator/payouts` (issue #93). |
| `creator/payouts/payouts-model.ts` | Pure grouping/totalling/labelling for that screen. |
| `lib/stripe/checkout-provenance.ts` | The webhook fulfils only Checkout Sessions we created, unaltered (#649, §4.1). |
| `lib/stripe/ticket-sales.ts` | `.data/ticket-sales.json` - the sale record: session → payment intent + minted slots + refunds. Voids go through it (#696). |
| `lib/stripe/sale-refunds.ts` | Refund and dispute webhooks → ticket voids. Reads Stripe, never issues a refund (#696, #700). |
| `lib/event/cancellations.ts` · `lib/stripe/cancellation-refunds.ts` | `.data/event-cancellations.json` - cancelled events + one refund row per sale (#703). |
| `test/payout-release.test.ts` · `test/payout-view.test.ts` | The failure modes below; the organiser-facing response. |

Wired into `routes/stripe.ts`: `interval: "manual"` at account creation; a self-healing
correction on `account.updated`; a ledger entry on every paid session (tickets **and**
shop orders - the shop rail is off, `shopAllowed`); a void on full auto-refund; refund and
dispute events (`charge.refunded`, `refund.updated`, `refund.failed`, `charge.dispute.*`) reconcile the sale
record. Sweep starts in `index.ts`.

### Why a per-sale ledger and not "pay out the balance"

A connected account has **one pooled balance across every event it has ever sold.** An
organiser with a gig next week and a festival in six months has both sets of takings in
the same pot. Paying out the available balance after the gig hands over the festival's
advance too. The ledger is what makes "release only what *this* event earned" expressible.

### Amounts are net, read from Stripe — fresh, every sweep

Released amounts come from the charge's **balance transaction** (`bt.net`), not from our
own arithmetic: gross − Stripe processing − our `application_fee_amount`, then minus each
refund's own (negative) balance transaction. Whether a refund returns the processing fee
varies by region, and whether it returns our application fee depends on
`refund_application_fee` — so we read what Stripe actually did rather than predict it.
The auto-refund in `lib/stripe/fulfilment.ts` (a sale WoCo itself could not fulfil) sets
`refund_application_fee: true` (#121): our fee goes back to the organiser in full on a full
refund, pro-rata on a partial. ORGANISER_TERMS §6 states it.

The ledger's `netAmount` is a **reporting cache only** — the sweep re-resolves from
Stripe on every run while an entry is held, because a refund can land between sweeps and a
trusted cache would pay out the pre-refund value. (The `charge.refunded` webhook, #645
part C, voids TICKETS; the money side never depends on it.) A refund that has not moved
money yet (`pending` with `insufficient_funds`, or `requires_action`: no balance transaction)
HOLDS the sale until it lands or fails, so its balance is never paid out from under it (#701).
A refund that FAILED after its debit posted is netted with its `failure_balance_transaction`
(the reversal); until the reversal posts it holds too, never a terminal void. While a dispute
is open the sale is likewise held (`held: "dispute"`).

**Disputes (#645 part C).** A disputed charge's disputes are read too. While one is open
(`needs_response`, `under_review`, or a `warning_*` inquiry) the sale is **held**:
never paid, never voided — `markVoid` is terminal and a won dispute gives the money back. Once
closed, each dispute's balance transactions (the withdrawal, and the reinstatement if won) are
netted like refunds, so a lost dispute takes the sale to ≤ 0 and the void branch retires it.

### Refunds, voids and cancellations (#645 part C, #644)

Tickets follow the money, so the door never admits a ticket whose payment went back.

- **Refunds.** Organisers refund from their own Stripe Dashboard. The webhook re-reads the
  charge and voids the refunded tickets (#696); a voided ticket is refused at the door and
  flagged to the organiser (#699). A chargeback voids every slot of the sale; a won dispute
  lifts it (#700). An organiser's own (non-WoCo) sale is recognised and ignored.
- **Cancel an event and refund everyone** (#703, #704). `POST /api/events/:id/cancel`
  persists the cancellation first; from then checkout, seat holds and fulfilment refuse the
  event, and a job refunds every sale. The organiser's window closes
  `ORGANISER_CANCEL_WINDOW_DAYS` after the event ends. An unreadable cancellations file
  refuses every sale (fail closed).
- **Payout hold.** A cancelled event's sales are held until each refund settles and are
  **never forced out by the §3.1 ceiling** - paying out a balance a buyer's refund is waiting
  on is worse than a late payout (`payout-release.ts`). A journalled intent that includes such
  a sale is not replayed.
- **Our fee.** The auto-refund for a sale we could not fulfil returns it (above). Cancellation
  refunds follow `CANCELLATION_RETURNS_PLATFORM_FEE` (false: kept, as `ORGANISER_TERMS.md` §6
  says, #695). Rates and policy: `PRICING_AND_EMAIL.md`.
- **Debts (#781).** Stripe never returns its processing fee on a refund, and a chargeback adds
  its own fee, so a refunded or charged-back sale nets BELOW zero - money already gone from the
  pooled balance. It is never voided (that dropped the debt and left every later payout on the
  account short, deferred for ever). It stays held and is netted into the account's next payout,
  debts first, then due sales oldest-first while they fit; it is released with that payout's id.
  Only a net of exactly 0 voids. A refund or dispute webhook flags the sale (`recheck`) so the
  sweep reads it at once, whatever its date; a cancelled event's settled sale is read at once (a
  positive remainder still keeps its date); and
  once a day, when something due does not fit, the sweep reads the not-yet-due sales as the
  backstop for a lost flag. A known debt that cannot be read holds that sweep's payout. Debts
  larger than everything due pay nothing and are counted (`payoutSweep.accountsOwing`, not an
  alarm: only new sales clear it); a due sale that has not fitted for 7 days alarms
  (`payoutSweep.balanceShort`). `POST /api/ops/payouts/:sessionId/reopen` puts a pre-#781 void
  back under the sweep.
- **The balance against the ledger (#781 part 2).** The ledger cannot see everything that moves
  a balance: a chargeback after the sale was paid out (the window opens on the event date), a
  debt Stripe recovers by debiting the organiser's bank (`debit_negative_balances` is on for our
  Managed Risk accounts, even on manual payouts), a dispute won after payout, a top-up, an
  organiser's own non-WoCo payment (#785). So each sweep measures `available + pending` against
  the held ledger (each held sale's last read net). Pending money is on both sides, so settlement
  timing never reads as either. A shortfall is netted from the next payout; a surplus is paid to
  the organiser once it has lasted `SURPLUS_SETTLE_DAYS` (7; the clock is
  `.data/stripe-payout-surplus.json` - losing it only restarts the wait). Either lands as a
  `kind: "reconciliation"` row released with its payout, so a payout always equals its rows.
  A sale never read is read once first, and a balance or sale that cannot be read pays nothing.
  An open dispute's posted withdrawal is netted at once; a positive sale is never paid while a
  dispute or refund on it is unsettled. Alarms: `surplusOverdue` (a surplus unpaid for 30 days).
  Failed payouts are #784.
- **A missed sale is not surplus (#805).** A WoCo sale whose webhook never landed (an outage past
  Stripe's retries, a wrong signing secret, a crash between consuming the session and recording it)
  has money in the balance and no ledger row, so it reads as surplus - and its buyer has no ticket.
  Each sweep first lists the PLATFORM's application fees (one call for every account; an
  organiser's own payment carries no fee of ours) and opens any charge, older than an hour and not
  refunded in full (Stripe's `amount_refunded`, never our own refund records), with no held or
  released ledger row. While one is open on an account, its
  surplus is held; due sales still pay. A scan that fails holds every surplus that sweep. It
  closes itself once the sale is ledgered or refunded in full; `GET /api/ops/payouts/unledgered`
  lists them, `POST .../unledgered/:chargeId/resolve { by, reason }` clears one the buyer was made
  whole on another way. Alarms: `payoutSweep.unledgeredSales`, `unledgeredScanStale`. State:
  `.data/stripe-unledgered-charges.json` (losing it = one full rescan; resolutions re-open).

The balance transaction is also where the **settlement currency** comes from: a charge
presented in a currency the account has no bank account for is converted to the
account's default currency (verified against Stripe's payouts doc). Such an entry gets
`settlementCurrency` recorded and regroups under it next sweep, so it releases from the
balance the money actually sits in — instead of polling an empty balance until it
breaches the hold ceiling.

### What the organiser sees (issue #93)

`#/creator/payouts`: held / next release / paid-out-to-date per currency, then
every sale grouped under the event that earned it. Three things it must keep
doing, because each is a promise about real money:

- **Held totals are labelled estimates** while any `netIsFinal` is false. A refund
  can still land before release, so a held figure is never stated as fact.
- **Ceiling-forced releases are visible**, badged "Released early" with the reason.
  §3.1 sales are where attendee protection does not hold; silence there is the
  failure mode.
- **A converted charge shows its settlement currency**, matching how the server
  keys `heldByCurrency` — otherwise the tiles stop equalling the rows.
- **Money under Stripe's minimum payout reads "carried to your next payout"**, never
  "releasing now" (`belowMinimum` on each sale the last sweep held back, and per currency in
  the response for the note above the list).

Amounts are integer minor units end to end, divided once at the formatting edge
(`formatMinor`). The copy says "delayed payouts", never "escrow" (§1).

### Crash safety — the intent journal

"Same selected set ⇒ same idempotency key" is not crash-safe on its own: if a new entry
becomes due between the crash and the next sweep, the re-selected set differs, the key
differs, and the original set is paid a second time. So the sweep **journals a payout
intent** (`.data/stripe-payout-intents.json` — exact set, amount, key) BEFORE calling
Stripe, tags the payout `metadata.woco_intent`, pays, then marks the whole set released
in ONE ledger write and clears the intent.

A pending intent must settle before anything new is paid for that account+currency:

1. **Confirm** — `payouts.list` finds `woco_intent` ⇒ the payout happened; mark the
   ORIGINAL set with its id.
2. **Replay** — provably absent and the intent is <20h old ⇒ re-send verbatim under the
   original key (Stripe prunes keys at 24h; 20h is the safety margin).
3. **Abandon** — provably absent and past the window ⇒ clear the intent; entries are
   still held and re-enter normal selection with freshly resolved nets.
4. **Freeze** — the lookup itself failed ⇒ do nothing for this group this sweep.

An entry is never released on a guess: an unresolvable net, an unreadable balance, or a
failed payout all leave it held.

### Stripe's minimum payout, and Stripe's "no" (2026-12-07)

The first live release was £0.87 against GB's £1.00 minimum. Stripe refused it
(`amount_too_small`, 400), the sweep replayed it every hour, re-made it after each 20 h
window, and `/api/health` stayed green. Now:

- **Under the minimum, nothing is asked.** `payout-minimums.ts` holds Stripe's per-country
  table ([docs.stripe.com/payouts#minimum-payout-amounts](https://docs.stripe.com/payouts#minimum-payout-amounts),
  GB also measured). A payout under it is not journalled or sent; every sale in it (debts
  too) stays held and joins the next payout. A journalled intent under it is not replayed;
  it waits out its window and is abandoned. Counted as `payoutSweep.belowMinimum`, not an
  alarm, and left out of `heldPastCeiling`: Stripe keeps a balance under its minimum.
- **The table is a floor, Stripe is the authority.** Only an account's local currency is
  listed. A multi-currency payout's minimum depends on the bank's country too (a UK account
  pays USD from $250), so it is not modelled: it is sent, and a refusal handles it.
- **A definite no is not replayed.** A no is a 400, 401, 402, 403 or 404 from
  `payouts.create`. stripe-node retries a dropped connection under the same key, so the no
  may answer a retry whose first attempt made the payout: the intent is cleared only after
  Stripe's payout list shows nothing under its key (found, or the list unreadable: it stays,
  as below). A "too small" no waits until more is due. Any other no (2026-12-07 also saw
  `cannot_create_connect_standard_payouts_through_api` until the platform confirmed in the
  Dashboard) is asked again once a day, never hourly: identical failing payout calls are a
  pattern Stripe's checks act on. A refusal ends only when Stripe pays the group (a payout
  made or found); no sale due, a sale under the minimum or a ledger-only settlement leaves
  it standing for the account's next payout. Refusals are in memory: a restart is "try
  again now".
  `payoutSweep.payoutsRefused` pages for each group the last sweep found waiting behind one
  (a "too small" for a payout our table said was enough pages too: the table is wrong). A
  group that owes is not waiting on the refusal and does not page; one whose sales or
  balance cannot be read this sweep keeps paging, so the alarm never resolves and re-fires.
- **Not a no:** no status (timeout), any other status (408, 409, 424, 429, 5xx), Stripe's
  `api_error`, `rate_limit`, `lock_timeout`, `idempotency_error`. The journal stays and
  replays as above; `payoutSweep.payoutsFailing` pages once a group has had a payout
  unconfirmed for 6 h, counted from its first failure even when the intent is abandoned and
  made again.
- **Per sale.** Only the sales held back for the minimum leave `heldPastCeiling` and read
  "carried" on the organiser's screen; another sale of the same account and currency held
  for its own reason (a dispute, a cancellation's refunds) counts and reads as before.

---

## 3. Stripe's hard limits

### 3.1 Maximum hold — 90 days in the UK

[docs.stripe.com/connect/manual-payouts](https://docs.stripe.com/connect/manual-payouts):
*"You must pay out the funds within the time period specified below, based on the
business's country."*

| Country | Limit |
|---|---|
| Thailand | 10 days |
| United States | 2 years |
| **All other countries (incl. UK)** | **90 days** |

**This runs from each charge, not from the event.** Consequences:

- Sales made **within ~90 days of the event** are fully covered by the hold.
- Sales made **earlier than that cannot be** — festival/early-bird money is released to
  the organiser *before* their event, by law of Stripe's ceiling, not by choice.
- `payout-policy.ts` subtracts a **7-day safety margin**, so a missed sweep or an API
  outage cannot push us past the deadline. Breaching it is a compliance problem.
- Ceiling-forced releases are flagged `forcedByCeiling` on the entry, logged as a
  warning, and tagged in the payout's Stripe metadata. Exception: a cancelled event's
  sales are never forced out (§2). These are the sales where our
  attendee-protection story does not hold, and they must be visible rather than silent.

**For that exposed tail, delayed payouts provide no protection.** Refunds still work —
Stripe debits the connected account's balance — but if the funds have gone the balance
goes negative, and who absorbs it is decided entirely by the Connect liability
configuration (§4). The remaining levers are product ones, not code: limit how far ahead
an unproven organiser may sell, hold a partial reserve, or require cancellation cover for
festival-scale on-sales. Those belong to the §7 tier decisions.

### 3.2 The manual schedule IS the lock for Express — confirmed 2026-07-29

> **Superseded for new accounts by #645 (2026-09-23).** This section is about Express
> and `none`. On `full`, the organiser's dashboard has payout controls, and the lock is
> the platform's Connect dashboard setting — see §4.1.

Earlier revisions of this section treated the platform-controls page's warning
("connected accounts can still make manual payouts…") as applying to us and called the
hold advisory. **Stripe support corrected this in writing (live chat, 2026-07-29):**

> "Express Dashboards has limited capabilities … Even if the payout plan is set to
> manual, it doesn't mean that they will have the ability to process or initiate payout
> from their Express Dashboard. Rather, the platform has to manually process the payout."

The [Express Dashboard doc](https://docs.stripe.com/connect/express-dashboard) squares the
two: schedule editing and self-payout exist for Express **only "if you've enabled it"** —
platform-configurable capabilities, and we have NOT enabled them. The stronger warning on
the platform-controls page concerns dashboards where those capabilities are on.

So for our accounts: on `interval: "manual"`, only the platform can move funds. No support
grant is needed. Defence-in-depth stays regardless: the `account.updated` self-heal
re-applies a manual schedule, and the sweep retries failed heals (#85) — a config drift
must correct itself, not wait to be noticed.

Support also confirmed (same chat): **payout schedules are unaffected by Managed Risk.**

---

## 4. Our Connect configuration — Managed Risk (shipped, issue #90)

Since #90, `POST /api/stripe/connect` creates every account with **controller
properties**, never `type` (`lib/stripe/account-params.ts`, pinned by
`test/account-params.test.ts`). Connect, onboarding and the account session need a
smart-account (passkey) organiser; a wallet account gets 403 `PASSKEY_ACCOUNT_REQUIRED`
(#768):

| | Value | Meaning |
|---|---|---|
| `controller.stripe_dashboard.type` | `full` | the organiser's own Stripe Dashboard (#645; was `none`, §4.1) |
| `controller.fees.payer` | `account` | organiser pays Stripe processing fees |
| `controller.losses.payments` | `stripe` | **Stripe** absorbs unrecoverable negative balances |
| `controller.requirement_collection` | `stripe` | Stripe-hosted onboarding collects KYC |
| Payout schedule | `manual` at creation | unaffected by Managed Risk (chat, 2026-07-29) |

The £2/monthly-active and 0.25%+10p payout fees fall away (`fees.payer=account`);
`application_fee_amount` (1.5%, or the 0.9% launch rate: PRICING_AND_EMAIL §7) continues — confirmed in writing, twice (§6.5).

The loss waterfall for a refund/dispute on an empty balance: the organiser's
connected account is debited first (they are merchant of record on direct
charges); the unrecoverable remainder is **Stripe's**, not WoCo's. The §3.1
finding is why this matters: for long-lead sales the payout hold cannot protect
anyone, so who carries the negative balance is the only real control.

**`type: "express"` is incompatible with Managed Risk** — it bakes in
`controller.losses.payments = "application"` permanently; such an account can
only be retired, never converted. `payout-schedule-audit.ts` flags any
platform-liable account; `retire-legacy-accounts.ts` deletes zero-balance ones
(pre-launch test accounts — the organiser re-onboards via /connect).

Everything in §2 is still required: an organiser paid before their event who
then cancels leaves attendees unrefundable regardless of who absorbs the
accounting loss.

### 4.1 The dashboard is now `full` (#645, 2026-09-23)

Owner decision 2026-08-25: organisers get the full Stripe Dashboard, so they can
refund, answer disputes and set up Radar themselves (#644). Shipped in #645:

- **Accepted by Stripe.** Sandbox 2026-09-23: `accounts.create` takes `full` with
  `losses.payments=stripe` (reported as `type: "standard"`); the manual schedule
  sticks and the platform can still set it; our Account Session components mint;
  Express login links still fail.
- **Who created a session is proven, not assumed.** An organiser can now create
  Checkout Sessions on their own account, and the webhook sees them. It fulfils
  only sessions carrying our application fee and an intact integrity tag
  (`checkout-provenance.ts`, #645 part A).
- 🔴 **Self-payout is off only if the platform turns it off.** A full dashboard
  has one-off payouts; platform schedule controls do not stop them. Before any
  real organiser: Stripe Dashboard → Settings → Connect → Stripe Dashboard →
  customise features → payouts OFF, API access OFF (Stripe said API keys would
  otherwise let an organiser move money), no extensions. Then check it on a
  sandbox account signed in as the organiser. Without it, the §2 hold is advice.
- **Retire older accounts.** The dashboard type is fixed at creation.
  `payout-schedule-audit.ts` flags `none` accounts as LEGACY-SHAPE and
  `retire-legacy-accounts.ts --delete` removes zero-balance ones. Name the
  owner's own accounts before running it.

The rest of this section is the `none` history, kept for its evidence.

#### The earlier move to `none` (2026-07-31)

At the time the code shipped `express`. That was wrong, and Stripe
said so: `stripe_dashboard.type = "express"` with `losses.payments = "stripe"`
is **rejected by `accounts.create`** ("your platform must collect fees and be
liable…", 2026-07-30), and the specialist's second email withdrew the recipe
that recommended it. The chosen replacement is `stripe_dashboard.type = "none"`
— structurally no self-payout, versus `full`, where platform schedule controls
do **not** stop one-off manual payouts.

Proven against a live sandbox account (`acct_1Tz5bc…`, 2026-07-31):

| Question | Answer |
|---|---|
| Does `accounts.create` accept `none` + `losses.payments=stripe`? | **Yes** — the identical block that `express` rejects |
| Do login links still work? | **No.** `createLoginLink` → "does not have access to the Express Dashboard". The Express door is closed, not deprecated |
| Do embedded components render on our origins? | **Yes**, on `gateway.woco-net.com` and `woco.eth.limo`. Neither sets a CSP or COOP that blocks them; no rule in EasyList, EasyPrivacy or the uBlock lists targets `connect-js.stripe.com` |
| Can we skip the Stripe sign-in? | **No.** `disable_stripe_user_authentication` is only accepted when `requirement_collection = "application"`; ours is `"stripe"`. Account details sit behind a Stripe sign-in and that is Stripe's gate, not ours |

The UI half shipped ahead of the flip: `POST /api/stripe/account-session`
replaces `POST /api/stripe/dashboard-link` (deleted), and `StripeAccountPanel`
mounts `notification-banner` + `account-management` on the payouts screen. Both
work for `express` accounts too, so the order is safe.

**FLIPPED 2026-07-31**, after Nice's third email confirmed the type=none plan
on all seven points (no enablement step needed — answer 6). One new empirical
fact from the flip: controller-created accounts **require `country` at
creation** (`type: "express"` used to default it; the block is rejected
without it). Country is immutable post-creation — `GB` is hardcoded, and
non-UK organisers are a product decision, not a payload tweak. Verified against
the sandbox (`acct_1TzHY2Rbv1SuWiuC`): create → controller block stored
verbatim → manual schedule → onboarding link mints. The Radar question
(answer 8, disputed — PRICING_AND_EMAIL.md §18) blocks onboarding REAL organisers, not the
sandbox e2e.

### 4.2 Requirements do not surface themselves

Stripe can raise a new requirement long after onboarding, and payouts stop when
it does. A legacy `none` account has no Stripe dashboard to check, and a `full`
organiser is not expected to watch one. So
`account.updated` chases them by email — deduplicated on the outstanding set
with a 72h cooldown, and recorded in `.data/stripe-requirement-nudges.json`
with a `firstDueAt` that survives a change of requirement. That file is the
liveness view: `listOutstanding()` answers "who is blocked, and since when".
An organiser with no email on file is recorded but cannot be chased — that is
the case needing a human.

---

## 5. Timing constants

All in `payout-policy.ts`. Changing them changes when real money moves.

| Constant | Value | Why |
|---|---|---|
| `POST_EVENT_RELEASE_DAYS` | 2 | Covers same-night no-show/refund requests after the event ends. |
| `SHOP_RELEASE_DAYS` | 7 | Shop/POS goods are delivered immediately — no event to wait for. Without this rule the manual schedule would freeze merchants' shop takings **forever**, since it holds the whole account balance, not just ticket money. (Shop rail off, `shopAllowed`.) |
| `FALLBACK_RELEASE_DAYS` | 14 | Event with no parseable date. Must neither strand funds nor dump them immediately. |
| `HOLD_CEILING_SAFETY_DAYS` | 7 | Margin inside Stripe's country limit. |
| Sweep interval | 1h | Payout timing is measured in days. No sweep at boot — a restart loop must not hammer Stripe. |

**If the sweep stops running, no organiser gets paid** and funds eventually breach §3.1.
Its absence is a production alarm, not a degraded feature.

---

## 6. RESOLVED with Stripe (chat + specialist email, 2026-07-29) — built as #90

Both halves of the old ask are answered; the code change shipped as issue #90
(§4 is the configuration record).

**Status of the remaining ops, as of 2026-07-31:** the legacy test accounts
were retired 2026-07-29. Radar platform controls for direct charges are
**parked, not enabled** — the dashboard warns that switching them on applies
Radar Pro pricing (£0.08/screened txn), which contradicts both the 2026-07-30
support chat ("no specific Radar plan required — Radar Lite satisfies it") and
the 2026-07-31 Radar repricing email. Per-transaction Radar pricing is close to
existential for the unit economics (see PRICING_AND_EMAIL.md §7), so this waits
for Nice. The fresh-account e2e still has not passed: the 2026-07-30 attempt
failed on `accounts.create`, and the fix is §4.1's controller change, which is
itself gated on the same reply.

1. **Self-payout restriction: not needed** (Express/`none` only; for `full` see §4.1).
   Express Dashboard cannot initiate payouts and
   we have not enabled schedule editing — §3.2 has the verbatim confirmation.
2. **Schedules survive Managed Risk: confirmed.** "Payout schedule is not affected by
   Managed Risk" (chat, 2026-07-29).
3. **The Managed Risk recipe (specialist email):** `type: "express"` is INCOMPATIBLE with
   Managed Risk (`controller.losses.payments = "application"` is baked in). Accounts must
   be CREATED with controller properties instead:
   `controller[stripe_dashboard][type]=express · controller[fees][payer]=account ·
   controller[losses][payments]=stripe · controller[requirement_collection]=stripe`,
   plus Radar configured on connected transactions. **Never onboard a real organiser on
   `type: "express"`** — such an account is permanently platform-liable.
   **SUPERSEDED 2026-07-30/31 — see §4.1.** The `stripe_dashboard=express` half of this
   recipe is wrong: `accounts.create` rejects it alongside `losses.payments=stripe`, and
   the specialist withdrew it in a second email. `none` is the shipped decision and is
   verified to be accepted. The rest of the row (fees, losses, requirement_collection)
   stands.
4. **Disputes** (same email): Stripe debits the connected account's balance first; with
   `losses.payments = "stripe"` the unrecoverable remainder is Stripe's. Express
   Dashboard has no dispute UI — Connect embedded components can provide it in our UI
   later; the platform can also respond via API.
5. **Application fee: confirmed in writing, twice** — continues "regardless of account
   type and if they are under Managed Risk or not" (chat, 2026-07-29; also §17).

**Refund window — RESOLVED (Stripe support, in writing, 2026-07-29):** there is **no
technical time limit** on issuing a refund via the API or dashboard. Reliability, not
permission, is the constraint:

> "We're confident that up to 90 days, any refund you issue will behave as expected.
> Refunds issued a little while after this — say, 100 or 120 days instead of 90 days —
> will very likely work fine. Refunds issued much longer after this — say, 6 months
> later — will have a sharply increased likelihood of experiencing some issue."

The common failure is a closed/changed customer account; banks often recover (some mail
the former cardholder a check), some don't. A refund can never be routed to a different
payment method. Stripe's guidance for old charges: check with the customer that the card
is still active first; if not, the merchant settles up directly (organiser bank transfer).
FAQ: support.stripe.com/questions/refunds-faq.

**What this means for us:** the reliable-refund window (~90 days from charge) aligns
exactly with the §3.1 payout hold — every sale the hold protects is also reliably
refundable. The exposed long-lead tail is exposed twice: those funds release to the
organiser pre-event AND their refunds get less reliable with age (materially so from
~6 months). Reinforces the §3.1 product levers on very long on-sale windows; organiser
out-of-band reimbursement is the documented fallback and is the organiser's obligation
either way (ORGANISER_TERMS §6).

---

## 7. Is this industry standard?

**Yes — post-event payout is the norm in ticketing, not an unusual restriction.** Stripe
calls it the recommended pattern for future-delivery businesses (§1), and the mainstream
platforms (Skiddle, Eventbrite, Fatsoma, DICE) all pay organisers after the event rather
than at point of sale. The outlier is Ticket Tailor, which puts organisers on their own
Stripe account with immediate settlement — the model `PRICING_AND_EMAIL.md` §7 already
identifies as carrying the attendee-protection gap.

`POST_EVENT_RELEASE_DAYS = 2` is when *we* initiate the payout; bank settlement adds 1–3
business days on top, so the organiser experience is "paid a few days after your event",
which is where the market sits.

> **UNVERIFIED:** the exact payout windows competitors advertise. Worth pinning down for
> pricing/positioning copy before we publish a comparison, rather than quoting from memory.

Standard practices this build does follow, and where they live:

| Practice | Where |
|---|---|
| Idempotent payout creation | key derived from the released set, `payout-release.ts` |
| Integer minor units throughout — never floats on money | ledger + policy |
| Amounts read from the provider, not re-derived locally | `resolveNet` via balance transactions |
| Never mix currencies in one payout | grouped by account+currency, tested |
| Reconcilable audit trail sale → payout | ledger entry + `payoutId` + Stripe payout metadata |
| Fail closed — no release on unknown state | unresolvable net / unreadable balance / failed payout all stay held |
| Liveness alarm on the money-moving job | `payoutSweepHealth()` on `/api/health` |
| 6-year retention of financial records | `PRIVACY_POLICY.md` §10 (Companies Act 2006, HMRC) |

## 8. Security of the store

What the ledger contains: Stripe account/session/PaymentIntent ids, the organiser's wallet
address, amounts, dates. What it does **not** contain: card data, attendee identifiers,
email addresses, or any credential.

- **PCI DSS scope is unchanged.** These are direct charges — card details go buyer → Stripe
  and never touch WoCo infrastructure (`DATA_INVENTORY.md` §5.1).
- **Not reachable over HTTP.** The server has no static-file middleware over `.data`.
  `GET /api/stripe/payouts` is `requireAuth` and scoped to the caller's own verified
  `parentAddress` — an organiser cannot read another's.
- **Gitignored** (`.data/` and `**/.data/`).
- **File mode 0600**, directory 0700 on fresh installs; written write-then-rename so a
  crash cannot truncate it. Both come from `writeJsonAtomic` since #130 — which also
  fsyncs before the rename, and reports a failed write on `/api/health` instead of
  logging it and carrying on with in-memory state disk does not have.

✅ **Host hardening done 2026-07-27.** The live store and the server's environment file are
owner-only on the host (0700 / 0600). The specifics, and the backup position, are in the
private ops runbook.

> ⚠️ **If the Dockerfile ever gains a `USER` directive**, root-owned `600` files become
> unreadable to the server and every store breaks at once. The mode tightening is only
> safe while the container is root.

## 9. Operations

The payout-schedule audit is `apps/server/scripts/payout-schedule-audit.ts` (read-only;
`--fix` corrects). Run it from the server's working directory: the store is
`process.cwd()/.data`, and from anywhere else it finds no accounts and exits 1 rather than
reporting a clean audit of nothing. How to run it against production is in the private ops
runbook.

`.data/stripe-payout-ledger.json` **MUST survive restarts** — same class as
`stripe-accounts.json` and `marketing-suppression.json`. Losing it either strands
organiser funds in a frozen balance or releases them with no record of which event they
belong to. It is written write-then-rename so a crash mid-write cannot truncate it into a
file that reads back as "nothing held".

`.data/stripe-payout-intents.json` is in the same class: it is the only record of an
in-flight payout, and losing it between a Stripe call and the ledger write is exactly
the double-pay window the journal exists to close.

**Deploy note:** existing connected accounts were created before this shipped and are on
Stripe's automatic schedule. Run the audit with `--fix` after deploying, or their funds
are not being held at all. `account.updated` self-heals any account that emits an update,
but a dormant onboarded account may never emit one.
