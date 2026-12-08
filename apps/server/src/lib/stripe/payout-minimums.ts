/**
 * Stripe's minimum payout amount, for the currencies WoCo sells in.
 *
 * Stripe refuses a payout below a minimum (`amount_too_small`, 400). Sending one
 * anyway is not harmless: the release sweep used to replay the refused request
 * every hour for good (2026-12-07: £0.87 against GB's £1.00), and hourly
 * identical failing payout calls are the pattern Stripe's fraud checks pause a
 * platform's payouts for. So a payout below its minimum is never requested; the
 * money stays held and joins the account's next payout. Stripe documents the
 * same: "If your available account balance is less than the minimum payout
 * amount, it remains in your Stripe account until your balance increases."
 *
 * SOURCE, copied row for row, never estimated:
 * https://docs.stripe.com/payouts#minimum-payout-amounts, "Minimum payout
 * amounts per country", read 2026-12-08. GB's £1.00 is also measured: Stripe
 * answered a live GBP payout with "Amount must be no less than £1.00" (2026-12-07).
 *
 * The table is keyed by the ACCOUNT's country and gives the minimum in that
 * country's local currency, so only a payout in that currency has a known
 * minimum here. A payout in another currency (multi-currency settlement) has a
 * different minimum that also depends on the bank account's country
 * (https://docs.stripe.com/payouts/multi-currency-settlement: a UK account pays
 * USD out from $250, GBP to an EU bank from £200, and lists no figure for EUR).
 * Those are not modelled: `undefined` means "not known here", the payout is
 * attempted, and a refusal is handled by the sweep (payout-release.ts), which
 * then waits for a larger amount. This table is a floor we know, never the
 * authority: Stripe's answer is.
 *
 * Only rows whose currency WoCo sells in (`FiatCurrency`: GBP, EUR, USD) are
 * copied. A sale settles in the account's default currency when it has no bank
 * account in the sale's currency, so an account in, say, Sweden pays out in SEK;
 * its minimum is not listed here and it takes the refusal path above. Add a row
 * from the same Stripe table when such an organiser arrives - in minor units
 * (Stripe's `amount`), which for these three currencies is the major amount x 100.
 */

/** Country (ISO-3166 alpha-2) → its local payout currency (lowercase) and minimum, in minor units. */
const LOCAL_PAYOUT_MINIMUMS: Readonly<Record<string, { currency: string; minimum: number }>> = {
  // "GB | 1 GBP", "GI | 1 GBP"
  GB: { currency: "gbp", minimum: 100 },
  GI: { currency: "gbp", minimum: 100 },
  // "US | 0.01 USD"
  US: { currency: "usd", minimum: 1 },
  // "1 EUR" in every one of these rows.
  AT: { currency: "eur", minimum: 100 },
  BE: { currency: "eur", minimum: 100 },
  BG: { currency: "eur", minimum: 100 },
  HR: { currency: "eur", minimum: 100 },
  CY: { currency: "eur", minimum: 100 },
  EE: { currency: "eur", minimum: 100 },
  FI: { currency: "eur", minimum: 100 },
  FR: { currency: "eur", minimum: 100 },
  DE: { currency: "eur", minimum: 100 },
  GR: { currency: "eur", minimum: 100 },
  IE: { currency: "eur", minimum: 100 },
  IT: { currency: "eur", minimum: 100 },
  LV: { currency: "eur", minimum: 100 },
  LT: { currency: "eur", minimum: 100 },
  LU: { currency: "eur", minimum: 100 },
  MT: { currency: "eur", minimum: 100 },
  NL: { currency: "eur", minimum: 100 },
  PT: { currency: "eur", minimum: 100 },
  SK: { currency: "eur", minimum: 100 },
  SI: { currency: "eur", minimum: 100 },
  ES: { currency: "eur", minimum: 100 },
};

/**
 * The smallest payout Stripe accepts from an account in `country` in `currency`,
 * minor units, or `undefined` when it is not known here (an unknown country, or
 * a currency that is not the country's own - see above).
 */
export function payoutMinimum(country: string | undefined, currency: string): number | undefined {
  if (!country) return undefined;
  const row = LOCAL_PAYOUT_MINIMUMS[country.toUpperCase()];
  if (!row || row.currency !== currency.toLowerCase()) return undefined;
  return row.minimum;
}
