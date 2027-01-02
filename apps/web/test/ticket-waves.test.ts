/**
 * What each stage of a ticket is sold for. Early bird and standard are waves of one ticket at two
 * prices: the form once held a single price for all of them, so both sold at the same one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readTierId } from "@woco/shared";
import { newTier, newWave, seriesFromTiers, wavesAlike, type TierGroup, type WaveItem } from "../src/lib/creator/events/ticket-tiers.js";

const tier = (waves: Partial<WaveItem>[], change: Partial<TierGroup> = {}): TierGroup =>
  ({ ...newTier(" General "), waves: waves.map((w) => ({ ...newWave(), ...w })), ...change });

test("each wave is sold at its own price, with its own number and dates", () => {
  const got = seriesFromTiers([tier([
    { id: "a", label: " Early Bird ", price: "12.50", totalSupply: 100, saleEnd: "2027-01-31T23:59" },
    { id: "b", label: "Standard", price: "18", totalSupply: 250, saleStart: "2027-02-01T00:00" },
  ], { description: " Entry " })], null);
  assert.deepEqual(got.map((s) => [s.seriesId, s.name, s.wave, s.payment?.price, s.totalSupply, s.saleStart, s.saleEnd, s.description]), [
    ["a", "General — Early Bird", "Early Bird", "12.50", 100, undefined, "2027-01-31T23:59", "Entry"],
    ["b", "General — Standard", "Standard", "18", 250, "2027-02-01T00:00", undefined, "Entry"],
  ]);
});

test("the waves of one ticket say they are one, and another ticket's do not", () => {
  const [a, b] = [tier([{ label: "Early" }, { label: "Late" }]), tier([{}])];
  assert.deepEqual(seriesFromTiers([a, b], null).map((s) => s.tierId), [a.id, a.id, b.id]);
  assert.ok(a.id !== b.id && readTierId(a.id) && readTierId(b.id), "an id the server takes");
  assert.match(readFileSync("src/lib/creator/events/PublishButton.svelte", "utf8"), /\.\.\.\(s\.tierId \? \{ tierId: s\.tierId \} : \{\}\),/, "and publish sends it");
});

test("a wave with no price has none: it never takes another wave's", () => {
  const got = seriesFromTiers([tier([{ label: "Early", price: "12.50" }, { label: "Late", price: "" }, { label: "Door", price: "0" }])], null);
  assert.deepEqual(got.map((s) => s.payment?.price), ["12.50", undefined, undefined], "publish refuses a ticket with no price");
});

test("a price that would be charged as another number is not sent", () => {
  const sent = (price: string) => seriesFromTiers([tier([{ price }])], null)[0]!.payment?.price;
  assert.deepEqual(["1,200", "10,50", "12abc", "£12"].map(sent), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(["1200", " 10.50 "].map(sent), ["1200", "10.50"]);
});

test("waves buyers could not tell apart are held back, and a ticket with no name stays nameless", () => {
  const labels = (...l: string[]) => wavesAlike(tier(l.map((label) => ({ label }))));
  assert.deepEqual([labels("", ""), labels("Early", " early "), labels("Early", "", "")], [true, true, true]);
  assert.deepEqual([labels(""), labels("Early", "Late"), labels("", "Final release")], [false, false, false]);
  assert.deepEqual(seriesFromTiers([tier([{ label: "Early" }, { label: "Late" }], { tierName: " " })], null).map((s) => s.name), ["", ""], "publish refuses a ticket with no name");
  const form = readFileSync(new URL("../src/lib/creator/SiteBuilder.svelte", import.meta.url), "utf8");
  assert.match(form, /const waveLabelsMissing = \$derived\(\(admission === "general" \|\| standingToo\) && eventTiers\.some\(wavesAlike\)\);/);
  assert.match(form, /disabled=\{[^\n]*\|\| waveLabelsMissing \|\|/);
});

test("a ticket with one wave is that ticket: no label, its one price", () => {
  const [only] = seriesFromTiers([tier([{ label: "left over from a removed wave", price: "9" }])], null);
  assert.deepEqual([only!.name, "wave" in only!, only!.payment?.price], ["General", false, "9"]);
});

test("the currency, fee choice and card setting are the ticket's, on every wave", () => {
  const got = seriesFromTiers([tier([{ price: "10" }, { price: "20" }], { currency: "EUR", feePassedToCustomer: true, coverFees: false, buyerFeePercent: 7 })], null);
  for (const s of got) {
    assert.deepEqual({ ...s.payment, price: "" }, {
      price: "", currency: "EUR", recipientAddress: "0x0", acceptedChains: [], escrow: false, cryptoEnabled: false, stripeEnabled: true,
      feePassedToCustomer: true, buyerFeePercent: 7,
    });
  }
  const crypto = seriesFromTiers([tier([{ price: "10" }], { cryptoEnabled: true })], "0xabc")[0]!.payment!;
  assert.deepEqual([crypto.recipientAddress, crypto.acceptedChains, crypto.escrow], ["0xabc", [8453], true]);
});

test("the form shows a price box for every wave, and sends what this makes of them", () => {
  const src = readFileSync(new URL("../src/lib/creator/events/TicketSeriesEditor.svelte", import.meta.url), "utf8");
  assert.match(src, /\$effect\(\(\) => \{ series = seriesFromTiers\(tierGroups, cryptoRecipientAddress\); \}\);/);
  const row = src.slice(src.indexOf('<div class="wave-row">'), src.indexOf("+ Add wave"));
  assert.match(row, /bind:value=\{wave\.price\}/);
  assert.match(src, /const amount = isTicketPrice\(price\) \? Number\(price\) : 0;/, "the figures never show a price that is not charged");
  assert.match(src, /\{#if wavesAlike\(tier\)\}/);
  assert.match(src, /\{#if tier\.waves\.length === 1\}\s*<label class="field payment-price-field">/, "one box, by the currency, while there is one wave");
});
