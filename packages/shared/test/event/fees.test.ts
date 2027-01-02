/**
 * The buyer-receipt arithmetic, pinned. Organiser Terms §6 states this
 * structure contractually and the server (apps/server checkout-fees.ts)
 * mirrors it — a drift here shows a buyer a total Stripe will not charge.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calculateBuyerFees, CURRENCY_SYMBOLS, headlinePrice, headlinePriceRange,
  coverFeeMinor, cardOrderAmounts, cardOrderAmountsMulti, acceptedCoverFeeRates, bookingFeeMode, platformFeeMinor,
  wellFormedCoverFeeRates, resalePayment,
} from "../../src/event/fees.js";
import { BUYER_FEE_FLOOR_PCT, FEATURES, COVER_FEE_RATES, ACCEPTED_COVER_FEE_RATES, STRIPE_UK_STANDARD_CARD } from "../../src/features.js";
import type { PaymentConfig, CoverFeeRates } from "../../src/event/types.js";
import { LAUNCH_RATE_FEE_BP, PLATFORM_FEE_BP } from "../../src/event/types.js";

const payment = (over: Partial<PaymentConfig> = {}): PaymentConfig => ({
  price: "10.00",
  currency: "GBP",
  stripeEnabled: true,
  cryptoEnabled: false,
  ...over,
} as PaymentConfig);

test("no payment or non-positive price yields no receipt at all", () => {
  assert.equal(calculateBuyerFees(undefined, 1), null);
  assert.equal(calculateBuyerFees(payment({ price: "0" }), 1), null);
  assert.equal(calculateBuyerFees(payment({ price: "nope" }), 1), null);
});

test("organiser absorbs fees → feePercent 0 and the card total is the bare subtotal", () => {
  const f = calculateBuyerFees(payment(), 2)!;
  assert.equal(f.feePercent, 0);
  assert.equal(f.cardTotal, "£20.00");
});

test("booking fee is rounded to cents PER UNIT then multiplied — the server's arithmetic exactly", () => {
  // 10% of £3.33 = 33.3¢ → rounds to 33¢ per unit; 3 units = £0.99 fee, not £1.00
  const f = calculateBuyerFees(
    payment({ price: "3.33", feePassedToCustomer: true, buyerFeePercent: 10 }),
    3,
  )!;
  assert.equal(f.fee, "£0.99");
  assert.equal(f.cardTotal, "£10.98");
});

test("a buyerFeePercent below the floor is clamped up to what Stripe will actually charge", () => {
  const f = calculateBuyerFees(
    payment({ feePassedToCustomer: true, buyerFeePercent: 1 }),
    1,
  )!;
  assert.equal(f.feePercent, BUYER_FEE_FLOOR_PCT);
});

test("cardTotal is null when Stripe is off; cryptoTotal stays null while the crypto rail is flagged off", () => {
  const f = calculateBuyerFees(payment({ stripeEnabled: false, cryptoEnabled: true }), 1)!;
  assert.equal(f.cardTotal, null);
  // Pinned to the flag, not to a constant false — flips with the feature.
  assert.equal(f.cryptoTotal === null, !FEATURES.cryptoPaymentsAllowed);
});

test("currency symbol table renders the three supported currencies", () => {
  assert.equal(CURRENCY_SYMBOLS.GBP, "£");
  assert.equal(CURRENCY_SYMBOLS.USD, "$");
  assert.equal(CURRENCY_SYMBOLS.EUR, "€");
});

// ── Headline price: what every listing leads with (CMA209) ──────────────────

test("headline price includes the booking fee and names it", () => {
  // Organiser Terms §6 worked example: £20 ticket, 10% booking fee.
  const h = headlinePrice(payment({ price: "20.00", feePassedToCustomer: true, buyerFeePercent: 10 }))!;
  assert.equal(h.amount, 22);
  assert.equal(h.label, "£22.00");
  assert.equal(h.feeLabel, "£2.00");
});

test("no booking fee: the headline is the ticket price and there is no fee to name", () => {
  const h = headlinePrice(payment({ price: "20.00", feePassedToCustomer: false }))!;
  assert.equal(h.label, "£20.00");
  assert.equal(h.feeLabel, null);
});

test("headline matches the receipt's per-ticket total, rounding and floor included", () => {
  for (const over of [
    { price: "3.33", feePassedToCustomer: true, buyerFeePercent: 10 },
    { price: "12.50", feePassedToCustomer: true, buyerFeePercent: 1 }, // clamped to the floor
    { price: "9.99", feePassedToCustomer: true },                      // default %
    { price: "15.00" },
  ]) {
    const p = payment(over);
    assert.equal(headlinePrice(p)!.label, calculateBuyerFees(p, 1)!.cardTotal);
  }
});

test("no payment or non-positive price has no headline", () => {
  assert.equal(headlinePrice(undefined), null);
  assert.equal(headlinePrice(payment({ price: "0" })), null);
});

test("price range spans the paid ticket types by headline, not by face value", () => {
  // £10 with 10% (£11.00) is dearer than £10.50 with no fee (£10.50).
  const range = headlinePriceRange([
    { payment: payment({ price: "10.00", feePassedToCustomer: true, buyerFeePercent: 10 }) },
    { payment: payment({ price: "10.50" }) },
    {},
  ])!;
  assert.equal(range.min.label, "£10.50");
  assert.equal(range.max.label, "£11.00");
  assert.equal(headlinePriceRange([{}]), null);
});

// ── "Cover the fees": per order, priced at the dearest card ─────────────────

const cover = { feePassedToCustomer: true, coverFees: { ...COVER_FEE_RATES } };

/** What the organiser keeps on a card at `bp` + `fixed`, Stripe rounding half up. */
const organiserNet = (subtotal: number, fee: number, bp: number, fixed: number, radar = 0) => {
  const total = subtotal + fee;
  return total - (Math.round((total * bp) / 10_000) + fixed) - radar - platformFeeMinor(subtotal);
};

test("cover fee leaves the organiser at least the subtotal on the dearest card, and is the smallest that does", () => {
  const r = COVER_FEE_RATES;
  for (let subtotal = 100; subtotal <= 100_000; subtotal++) {
    const fee = coverFeeMinor(subtotal, r);
    assert.ok(organiserNet(subtotal, fee, r.stripeBp, r.stripeFixedMinor, r.radarMinor) >= subtotal, `short at ${subtotal}`);
    assert.ok(organiserNet(subtotal, fee - 1, r.stripeBp, r.stripeFixedMinor, r.radarMinor) < subtotal, `not minimal at ${subtotal}`);
    // A standard UK card is cheaper, so the organiser keeps the difference.
    const std = STRIPE_UK_STANDARD_CARD;
    assert.ok(organiserNet(subtotal, fee, std.bp, std.fixedMinor) >= subtotal);
  }
});

test("cover fee survives the half-penny boundaries where both roundings go up", () => {
  // £59 / £453 / £847: a closed form with no search nets 1p short here.
  for (const subtotal of [5_900, 45_300, 84_700]) {
    for (const r of [COVER_FEE_RATES, { stripeBp: 150, stripeFixedMinor: 20, radarMinor: 0 }]) {
      const fee = coverFeeMinor(subtotal, r);
      assert.ok(organiserNet(subtotal, fee, r.stripeBp, r.stripeFixedMinor) >= subtotal, `${subtotal} ${r.stripeBp}`);
    }
  }
  // Radar's per-payment fee is covered when the rates include it.
  const withRadar = { ...COVER_FEE_RATES, radarMinor: 8 };
  assert.ok(organiserNet(2_000, coverFeeMinor(2_000, withRadar), 315, 20, 8) >= 2_000);
});

test("cover fee is one order-level line, cheaper per ticket for bigger orders", () => {
  const one = cardOrderAmounts(cover, 2_000, 1);
  assert.equal(one.mode, "cover");
  assert.equal(one.unitChargeMinor, 2_000);
  assert.equal(one.orderFeeMinor, 117);
  assert.equal(one.totalMinor, 2_117);
  assert.equal(one.subtotalMinor, 2_000);
  assert.equal(platformFeeMinor(one.subtotalMinor), 30);
  const four = cardOrderAmounts(cover, 2_000, 4);
  assert.equal(four.totalMinor, 2_000 * 4 + four.orderFeeMinor);
  assert.ok(four.orderFeeMinor < 4 * one.orderFeeMinor);
  assert.equal(platformFeeMinor(four.subtotalMinor), 120);
});

test("our fee: 1.5% by default, 0.9% at the launch rate, on the ticket subtotal, rounded half up", () => {
  assert.equal(platformFeeMinor(2_000), 30);
  assert.equal(platformFeeMinor(2_000, PLATFORM_FEE_BP), 30);
  assert.equal(platformFeeMinor(2_000, LAUNCH_RATE_FEE_BP), 18);
  // The £1 minimum ticket: 0.9p rounds to 1p, so the launch rate never trips the 1p floor.
  assert.equal(platformFeeMinor(100, LAUNCH_RATE_FEE_BP), 1);
  assert.equal(platformFeeMinor(100), 2);
  // 0.5 of a penny rounds up, below it rounds down: the subtotal where 0.9% first reaches 1p is 56p.
  assert.equal(platformFeeMinor(55, LAUNCH_RATE_FEE_BP), 0);
  assert.equal(platformFeeMinor(56, LAUNCH_RATE_FEE_BP), 1);
});

test("buyer prices never depend on our fee rate: the cover fee always prices at the standard rate", () => {
  // The launch rate is the organiser's discount, not the buyer's: a cover-fee page
  // prices with PLATFORM_FEE_BP whoever the organiser is, so what a page shows is
  // what checkout charges with no account lookup. The organiser keeps the difference.
  for (const subtotal of [100, 999, 2_000, 12_345]) {
    const fee = coverFeeMinor(subtotal, COVER_FEE_RATES);
    const total = subtotal + fee;
    const stripe = Math.round((total * COVER_FEE_RATES.stripeBp) / 10_000) + COVER_FEE_RATES.stripeFixedMinor;
    const atLaunch = total - stripe - platformFeeMinor(subtotal, LAUNCH_RATE_FEE_BP);
    const atStandard = total - stripe - platformFeeMinor(subtotal);
    assert.ok(atStandard >= subtotal, `${subtotal}`);
    assert.ok(atLaunch >= atStandard, `${subtotal}`);
  }
  assert.equal(coverFeeMinor.length, 2, "coverFeeMinor takes no fee rate");
});

test("cover mode headline and receipt: fee included and labelled without a percent", () => {
  const p = payment({ price: "20.00", ...cover });
  const h = headlinePrice(p)!;
  assert.equal(h.label, "£21.17");
  assert.equal(h.feeLabel, "£1.17");
  const r = calculateBuyerFees(p, 1)!;
  assert.equal(r.feeRowLabel, "Booking fee");
  assert.equal(r.cardTotal, "£21.17");
  assert.equal(calculateBuyerFees(payment({ feePassedToCustomer: true, buyerFeePercent: 10 }), 1)!.feeRowLabel, "Booking fee (10%)");
  assert.equal(calculateBuyerFees(payment(), 1)!.feeRowLabel, null);
});

test("a resold ticket's buyer pays the booking fee: the organiser's own, or the one that covers this sale's fees", () => {
  const absorbed = payment({ feePassedToCustomer: false }), pct = payment({ feePassedToCustomer: true, buyerFeePercent: 7 }), low = payment({ feePassedToCustomer: true, buyerFeePercent: 4.5 }), cover = payment({ feePassedToCustomer: true, coverFees: { stripeBp: 100, stripeFixedMinor: 1, radarMinor: 0 } });
  for (const p of [absorbed, payment(), payment({ coverFees: { stripeBp: 1, stripeFixedMinor: 1, radarMinor: 0 } })]) {
    const r = resalePayment(p, 1000, 2), a = cardOrderAmounts(r, 1000, 2);
    assert.deepEqual([a.mode, a.subtotalMinor, a.bookingFeeMinor], ["cover", 2000, coverFeeMinor(2000, COVER_FEE_RATES)]);
    assert.ok(acceptedCoverFeeRates(r.coverFees), "checkout takes the rates it is priced with");
  }
  assert.equal(resalePayment(pct, 1000, 2), pct, "theirs covers it: theirs");
  assert.deepEqual(resalePayment(cover, 1000, 2).coverFees, COVER_FEE_RATES, "rates from before a rise, that would fall short");
  assert.equal(resalePayment(low, 1000, 1).coverFees, COVER_FEE_RATES);
  assert.equal(cardOrderAmounts(resalePayment(low, 1000, 1), 1000, 1).totalMinor, 1069, "not 1045");
  assert.equal(absorbed.feePassedToCustomer, false, "the organiser's own sales keep their setting");
  assert.equal(headlinePrice(resalePayment(absorbed, 1000, 1))!.feeLabel !== null, true, "the page names the fee");
});

test("a resale never costs the organiser, whatever they charge, on any UK-list card, and never charges less than their own fee", () => {
  const settings = [{ feePassedToCustomer: false }, { feePassedToCustomer: true, coverFees: COVER_FEE_RATES }, ...[4.5, 5, 6, 7.5, 10, 25].map((buyerFeePercent) => ({ feePassedToCustomer: true, buyerFeePercent }))];
  let own = 0, raised = 0;
  for (const p of settings) for (let unit = 50; unit <= 30_000; unit += 83) for (const qty of [1, 2, 3, 7, 10]) {
    const r = resalePayment(p, unit, qty), a = cardOrderAmounts(r, unit, qty), first = cardOrderAmounts(p, unit, qty);
    for (const bp of [150, 190, 250, COVER_FEE_RATES.stripeBp]) {
      const left = a.totalMinor - Math.round((a.totalMinor * bp) / 10_000) - COVER_FEE_RATES.stripeFixedMinor - platformFeeMinor(a.subtotalMinor);
      assert.ok(left >= a.subtotalMinor, `${JSON.stringify(p)} ${unit} x ${qty} at ${bp}: ${left} of ${a.subtotalMinor} given back`);
    }
    assert.ok(a.bookingFeeMinor >= first.bookingFeeMinor);
    if (r === p) own++; else { raised++; assert.equal(a.bookingFeeMinor, coverFeeMinor(a.subtotalMinor, COVER_FEE_RATES), "and no more than it takes"); }
  }
  assert.ok(own > 1000 && raised > 1000, `${own} ${raised}`);
});

test("cover rates only count with the booking fee on, and only accepted sets are accepted", () => {
  assert.equal(bookingFeeMode({ coverFees: { ...COVER_FEE_RATES } }), "none");
  assert.ok(acceptedCoverFeeRates({ ...COVER_FEE_RATES }));
  assert.ok(!acceptedCoverFeeRates({ ...COVER_FEE_RATES, stripeBp: 0 }));
  assert.ok(!acceptedCoverFeeRates(undefined));
});

test("malformed stored rates price as no fee and never hang a page", () => {
  // An organiser can re-sign their own event feed; every listing prices it.
  for (const coverFees of [
    { stripeBp: 10_001, stripeFixedMinor: 20, radarMinor: 0 },
    { stripeBp: 10_000, stripeFixedMinor: 20, radarMinor: 0 },
    { stripeBp: "315", stripeFixedMinor: 20, radarMinor: 0 },
    { stripeBp: 315, stripeFixedMinor: -20, radarMinor: 0 },
    { stripeBp: 315.5, stripeFixedMinor: 20, radarMinor: 0 },
  ] as unknown as CoverFeeRates[]) {
    assert.ok(!wellFormedCoverFeeRates(coverFees), JSON.stringify(coverFees));
    const h = headlinePrice(payment({ price: "20.00", feePassedToCustomer: true, coverFees }))!;
    assert.equal(h.label, "£20.00");
    assert.throws(() => coverFeeMinor(2_000, coverFees), RangeError);
  }
});

test("well-formed but unaccepted rates still price from the stored copy", () => {
  // A page baked before a rate change must price a later series by its own rates.
  const later = { stripeBp: 315, stripeFixedMinor: 20, radarMinor: 8 };
  assert.ok(wellFormedCoverFeeRates(later));
  const a = cardOrderAmounts({ feePassedToCustomer: true, coverFees: later }, 2_000, 1);
  assert.equal(a.mode, "cover");
  assert.equal(a.orderFeeMinor, coverFeeMinor(2_000, later));
});

test("every rate set checkout accepts is one every page can price", () => {
  // Otherwise checkout would charge a cover fee that listings show as none.
  assert.ok(ACCEPTED_COVER_FEE_RATES.every(wellFormedCoverFeeRates));
  assert.ok(acceptedCoverFeeRates(COVER_FEE_RATES));
});

// Allocated seating prices each seat by its band. With one price for every seat the
// multi-price arithmetic must be today's, to the penny, in every fee mode.
const FEE_MODES: Array<Pick<PaymentConfig, "feePassedToCustomer" | "buyerFeePercent" | "coverFees">> = [
  {},
  { feePassedToCustomer: true },
  { feePassedToCustomer: true, buyerFeePercent: 7 },
  { feePassedToCustomer: true, buyerFeePercent: 15 },
  { feePassedToCustomer: true, coverFees: COVER_FEE_RATES },
];

test("multi-price amounts equal cardOrderAmounts when every ticket costs the same", () => {
  for (const mode of FEE_MODES) {
    for (const unit of [100, 333, 999, 1_250, 2_000, 4_567, 12_345]) {
      for (let qty = 1; qty <= 10; qty++) {
        const one = cardOrderAmounts(mode, unit, qty);
        const multi = cardOrderAmountsMulti(mode, Array(qty).fill(unit));
        const at = JSON.stringify({ mode, unit, qty });
        assert.deepEqual(multi.chargeMinor, Array(qty).fill(one.unitChargeMinor), at);
        assert.equal(multi.subtotalMinor, unit * qty, at);
        assert.equal(multi.orderFeeMinor, one.orderFeeMinor, at);
        assert.equal(multi.bookingFeeMinor, one.bookingFeeMinor, at);
        assert.equal(multi.totalMinor, one.totalMinor, at);
        assert.equal(multi.subtotalMinor, one.subtotalMinor, at);
        assert.equal(multi.mode, one.mode, at);
        assert.equal(multi.feePercent, one.feePercent, at);
      }
    }
  }
});

test("multi-price: the % fee rounds per ticket, cover is on the subtotal", () => {
  // 10% of £3.33 is 33.3p -> 33p; of £5.55 is 55.5p -> 56p (half up). Subtotal £8.88.
  const pct = cardOrderAmountsMulti({ feePassedToCustomer: true, buyerFeePercent: 10 }, [333, 555]);
  assert.deepEqual(pct.chargeMinor, [366, 611]);
  assert.equal(pct.subtotalMinor, 888);
  assert.equal(pct.bookingFeeMinor, 89);
  assert.equal(pct.totalMinor, 977);

  const cover = cardOrderAmountsMulti({ feePassedToCustomer: true, coverFees: COVER_FEE_RATES }, [2_200, 2_800, 2_800]);
  assert.deepEqual(cover.chargeMinor, [2_200, 2_800, 2_800]);
  assert.equal(cover.orderFeeMinor, coverFeeMinor(7_800, COVER_FEE_RATES));
  assert.equal(cover.totalMinor, 7_800 + cover.orderFeeMinor);
  assert.equal(cover.bookingFeeMinor, cover.orderFeeMinor);
  assert.equal(cover.subtotalMinor, 7_800);

  const none = cardOrderAmountsMulti({}, [2_200, 2_800]);
  assert.equal(none.totalMinor, 5_000);
  assert.equal(none.bookingFeeMinor, 0);
});

test("multi-price refuses an empty order or a price that is not whole minor units", () => {
  for (const units of [[], [1.5], [-1], [Number.NaN], [Infinity], [100, 2 ** 60]]) {
    assert.throws(() => cardOrderAmountsMulti({}, units), RangeError, JSON.stringify(units));
  }
});
