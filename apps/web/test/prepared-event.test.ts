/**
 * From an event link to the form, and from the form to the list the organiser confirms. A price
 * or a time that reads one way there and sells another way costs the organiser real money.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { ORDER_EMAIL_FIELD_ID } from "@woco/shared";
import { EVENT_LINK_EXAMPLE, EVENT_WAVES_EXAMPLE } from "@woco/shared/ai/instructions";
import { EVENT_LINK_ROUTE, readEventLink, type PreparedEvent } from "@woco/shared/event/event-link";
import { draftFromLink, eventFacts, factsComplete, linkDraftId, type EventFacts } from "../src/lib/creator/events/prepared-event.js";
import { newTier, newWave, seriesFromTiers, tierFromImport, tierFromLink } from "../src/lib/creator/events/ticket-tiers.js";
import { orderFieldsRefusal } from "../../server/src/lib/event/order-fields.js";

const HOME = process.env.TZ;
const deviceIn = (zone: string) => { process.env.TZ = zone; };
afterEach(() => { if (HOME === undefined) delete process.env.TZ; else process.env.TZ = HOME; });

const read = (query: string): PreparedEvent => {
  const r = readEventLink(query);
  assert.ok("event" in r, "refused" in r ? r.refused : "");
  return r.event;
};
const MADRID = "title=Night&start=2027-07-10T22:00&end=2027-07-11T04:00&tz=Europe/Madrid&venue=Sala%20Apolo&city=Barcelona&country=ES&ticket=Early~12.50~100&ticket=Standard~18~&currency=EUR";

const card = (price: string, currency = "GBP", extra: object = {}) =>
  ({ price, currency, feePassedToCustomer: false, cryptoEnabled: false, acceptedChains: [], stripeEnabled: true, ...extra }) as never;
const facts = (change: Partial<Parameters<typeof eventFacts>[0]> = {}): EventFacts =>
  eventFacts({
    title: " Night ", startDate: "2027-07-10T22:00", endDate: "2027-07-11T04:00", location: " The Old Mill, Leeds ", hasPlace: true,
    series: [{ name: "Standard", totalSupply: 250, payment: card("18") }], orderFields: [], timeZone: "Europe/London", resale: null, ...change,
  });

test("the venue's time is put in the pickers as this device's clock, and read back as the venue's", () => {
  for (const [zone, picker] of [["Europe/Madrid", "2027-07-10T22:00"], ["Europe/London", "2027-07-10T21:00"], ["America/New_York", "2027-07-10T16:00"], ["Pacific/Auckland", "2027-07-11T08:00"]] as const) {
    deviceIn(zone);
    const d = draftFromLink(read(MADRID));
    assert.equal(d.form.startDate, picker, zone);
    const f = facts({ startDate: d.form.startDate, endDate: d.form.endDate, timeZone: d.link!.timeZone });
    assert.equal(f.starts, "Saturday 10 July 2027, 22:00", zone);
    assert.equal(f.ends, "Sunday 11 July 2027, 04:00", zone);
    assert.equal(f.startsHere === "", zone === "Europe/Madrid", `${zone}: this device's clock is shown only when it differs`);
    assert.equal(f.startsOnTicket, "Saturday 10 July 2027, 21:00", "the ticket prints UK time");
  }
});

test("a UK event has no second clock to read", () => {
  deviceIn("Europe/London");
  const f = facts();
  assert.deepEqual([f.starts, f.startsHere, f.startsOnTicket], ["Saturday 10 July 2027, 22:00", "", ""]);
});

test("a link without a zone means this device's clock", () => {
  deviceIn("America/New_York");
  const d = draftFromLink(read("title=Night&start=2027-07-10T22:00"));
  assert.equal(d.form.startDate, "2027-07-10T22:00");
  assert.equal(d.link!.timeZone, "");
});

test("an hour the clocks skip is left blank and said, never moved", () => {
  deviceIn("Europe/London");
  const d = draftFromLink(read("title=Night&start=2027-03-28T01:30&end=2027-03-28T04:00&tz=Europe/London"));
  assert.deepEqual([d.form.startDate, d.form.endDate], ["", "2027-03-28T04:00"]);
  assert.equal(d.link!.unread.length, 1);
  assert.match(d.link!.unread[0]!, /start time does not exist/);
});

test("an hour this device's own clock repeats is left blank and said, never moved", () => {
  // 21:30 in New York is 01:30 in London on the night its clocks go back: the date box would mean the first 01:30.
  const link = "title=Night&start=2027-10-30T21:30&tz=America/New_York";
  deviceIn("Europe/London");
  const d = draftFromLink(read(link));
  assert.equal(d.form.startDate, "");
  assert.match(d.link!.unread.join(), /start time falls in the hour this device's own clock goes through twice/);
  deviceIn("America/New_York");
  assert.deepEqual([draftFromLink(read(link)).form.startDate, draftFromLink(read(link)).link!.unread], ["2027-10-30T21:30", []]);
});

test("a price that would show as one amount and charge another is not shown as a price", () => {
  const shown = (price: string) => facts({ series: [{ name: "S", totalSupply: 5, payment: card(price) }] }).tickets[0]!.price;
  for (const odd of ["1.115", "1e2", " 5", "5.", "0x10"]) assert.equal(shown(odd), "", odd);
  assert.deepEqual([shown("5"), shown("12.5"), shown("12.50")], ["£5.00", "£12.50", "£12.50"]);
});

test("what the link leaves out stays empty, and only a name, price and number are taken for a ticket", () => {
  const d = draftFromLink(read(MADRID), 7);
  assert.equal(d.updatedAt, 7);
  assert.equal(d.form.location, "Sala Apolo, Barcelona, Spain");
  assert.equal(d.form.geo, undefined, "the organiser picks the real place");
  const [early, standard] = d.form.tiers;
  assert.deepEqual([early!.tierName, early!.waves[0]!.price, early!.currency, early!.waves.map((w) => w.totalSupply)], ["Early", "12.50", "EUR", [100]]);
  assert.deepEqual([standard!.waves[0]!.price, standard!.waves[0]!.totalSupply], ["18", null], "no number given: blank, not our default");
  const ours = newTier();
  assert.deepEqual([d.form.tags, d.form.orderFields, d.form.collectInfo, early!.waves[0]!.saleStart, early!.waves[0]!.showSaleWindow], [[], [], false, "", false]);
  for (const k of ["description", "isPaid", "cryptoEnabled", "acceptedChains", "stripeEnabled", "feePassedToCustomer", "buyerFeePercent", "coverFees"] as const) {
    assert.deepEqual(early![k], ours[k], k);
  }
  const bare = draftFromLink(read("title=Night"));
  assert.deepEqual([bare.form.startDate, bare.form.location, bare.form.tiers.length, bare.form.tiers[0]!.waves[0]!.price], ["", "", 1, ""]);
  assert.equal(bare.form.tiers[0]!.waves[0]!.totalSupply, null, "no ticket in the link: our usual number is not theirs either");
});

test("the same event is the same draft however its link is written; another event is another", () => {
  const id = linkDraftId(read(MADRID));
  const later = { ...read(MADRID), parking: "", extras: [], indoors: false, sponsor: null };
  assert.equal(linkDraftId(later), id, "a field links gain later, and this one leaves out");
  assert.notEqual(linkDraftId({ ...later, parking: "Street" } as typeof later), id);
  assert.match(id, /^link-[0-9a-f]{24}$/);
  assert.equal(linkDraftId(read(`utm_source=x&${MADRID.split("&").reverse().join("&").replace(/(ticket=Standard~18~)&(ticket=Early~12.50~100)/, "$2&$1")}`)), id);
  assert.equal(linkDraftId(read(`${MADRID}&payout=0xabc`)), id);
  const noCountry = MADRID.replace("&country=ES", "");
  assert.equal(linkDraftId(read(`${noCountry}&country=Narnia`)), linkDraftId(read(noCountry)), "a note about the link is not the event");
  for (const [a, b] of [["12.50", "12.51"], ["~100", "~1000"], ["22:00", "21:00"], ["Madrid", "Lisbon"], ["Apolo", "Apollo"], ["EUR", "GBP"]]) {
    assert.notEqual(linkDraftId(read(MADRID.replace(a!, b!))), id, `${a} -> ${b}`);
  }
});

test("the example we give an AI opens as a finished event but for its place", () => {
  deviceIn("Europe/London");
  const d = draftFromLink(read(EVENT_LINK_EXAMPLE.slice(EVENT_LINK_EXAMPLE.indexOf(EVENT_LINK_ROUTE) + EVENT_LINK_ROUTE.length + 1)));
  assert.deepEqual(d.link!.unread, []);
  assert.ok(d.form.title && d.form.startDate && d.form.endDate && d.form.location);
  assert.ok(d.form.tiers.every((t) => t.tierName && t.waves[0]!.price && t.waves[0]!.totalSupply));
  assert.deepEqual([d.form.location, d.link!.venue, d.link!.address, d.link!.city], ["The Old Mill, 12 Mill Lane, LS1 4AB, Leeds, United Kingdom", "The Old Mill", "12 Mill Lane, LS1 4AB", "Leeds"]);
  assert.deepEqual(d.form.tags, [{ type: "genre", value: "Music" }, { type: "genre", value: "Nightlife" }]);
});

test("each wave a link gives is put in the form at its own price, with its dates on this device's clock", () => {
  deviceIn("America/New_York");
  const d = draftFromLink(read(`title=Night&tz=Europe/London&currency=GBP&${EVENT_WAVES_EXAMPLE}&includes=Entry%20and%20a%20drink`));
  assert.deepEqual(d.link!.unread, []);
  const [t] = d.form.tiers;
  assert.deepEqual([t!.tierName, t!.description, t!.waves.length], ["Standing", "Entry and a drink", 2]);
  assert.deepEqual(t!.waves.map((w) => [w.label, w.price, w.totalSupply, w.saleStart, w.saleEnd, w.showSaleWindow]), [
    ["Early bird", "12.50", 100, "", "2027-02-01T05:00", true], ["Standard", "18", 150, "2027-02-01T05:00", "", true],
  ]);
  const list = facts({ series: seriesFromTiers(d.form.tiers, null), timeZone: "Europe/London" }).tickets;
  assert.deepEqual(list.map((f) => [f.name, f.price, f.quantity, f.includes, f.sale]), [
    ["Standing — Early bird", "£12.50", "100", "Entry and a drink", "On sale as soon as you publish, until Monday 1 February 2027, 10:00"],
    ["Standing — Standard", "£18.00", "150", "Entry and a drink", "On sale from Monday 1 February 2027, 10:00"],
  ], "and read back on the venue's clock");
});

test("a sale time the clocks skip is left blank and said by name", () => {
  deviceIn("Europe/London");
  const d = draftFromLink(read("title=Night&tz=Europe/London&ticket=Door~5~5&saleopens=2027-03-28T01:30"));
  assert.equal(d.form.tiers[0]!.waves[0]!.saleStart, "");
  assert.match(d.link!.unread.join(), /The time the sale of "Door" opens does not exist on that day at the venue/);
});

test("the list says when each ticket is on sale, and one whose sale is over cannot be confirmed", () => {
  deviceIn("Europe/London");
  const sold = (saleStart?: string, saleEnd?: string) => facts({ series: [{ name: "S", totalSupply: 5, payment: card("5"), saleStart, saleEnd }] });
  assert.equal(sold().tickets[0]!.sale, "On sale as soon as you publish");
  assert.equal(sold("2099-01-01T10:00", "2099-02-01T10:00").tickets[0]!.sale, "On sale from Thursday 1 January 2099, 10:00 until Sunday 1 February 2099, 10:00");
  assert.equal(factsComplete(sold("2099-01-01T10:00", "2099-02-01T10:00")), true);
  assert.deepEqual([sold("", "2020-01-01T10:00").tickets[0]!.saleOver, factsComplete(sold("", "2020-01-01T10:00"))], [true, false]);
});

test("a link's questions become the form's own, and the list says what buyers are asked", () => {
  const d = draftFromLink(read("title=Night&ask=Your%20phone%20number&required=yes&choose=T-shirt~S~M&tick=I%20am%20over%2018&required=yes&ask=Any%20allergies%3F&required=yes"));
  assert.equal(d.form.collectInfo, true);
  assert.deepEqual(d.form.orderFields, [
    { id: "link_1", type: "tel", label: "Your phone number", required: true, health: false },
    { id: "link_2", type: "select", label: "T-shirt", required: false, health: false, options: ["S", "M"] },
    { id: "link_3", type: "checkbox", label: "I am over 18", required: true, health: false },
    { id: "link_4", type: "text", label: "Any allergies?", required: false, health: true },
  ]);
  assert.equal(orderFieldsRefusal(d.form.orderFields), null, "the server takes them as they are");
  const email = { id: ORDER_EMAIL_FIELD_ID, type: "email" as const, label: "Email", required: true };
  assert.deepEqual(facts({ orderFields: [email, ...d.form.orderFields] }).questions,
    ["Your phone number - must be answered", "T-shirt (S / M)", "I am over 18 - must be answered", "Any allergies? - sensitive, so optional"]);
  const lunch = draftFromLink(read("title=Night&choose=Lunch%20option~Chicken~Halal&required=yes")).form.orderFields[0]!;
  assert.deepEqual([lunch.required, lunch.health], [false, true], "known by its answers");
  assert.deepEqual(facts({ orderFields: [{ ...lunch, required: true }] }).questions, ["Lunch option (Chicken / Halal) - sensitive, so optional"], "as checkout treats it");
  assert.deepEqual(facts({ orderFields: [{ ...lunch, required: true, health: false }] }).questions, ["Lunch option (Chicken / Halal) - must be answered"], "the organiser said it is not");
});

test("the list says what a buyer pays when a booking fee goes on top", () => {
  const t = (payment: never) => facts({ series: [{ name: "S", totalSupply: 5, payment }] }).tickets[0]!;
  assert.deepEqual(t(card("18")), { name: "S", includes: "", quantity: "5", price: "£18.00", buyerPays: "", sale: "On sale as soon as you publish", saleOver: false });
  const withFee = t(card("18", "EUR", { feePassedToCustomer: true, buyerFeePercent: 10 }));
  assert.deepEqual([withFee.price, withFee.buyerPays], ["€18.00", "€19.80"]);
  assert.equal(facts({ series: [{ name: "S", totalSupply: 5, payment: card("18", "USD") }] }).currency, "USD");
});

test("a seated ticket is listed band by band, with the seats that band really has", () => {
  const plan = { bands: [{ id: "a", name: "Stalls" }, { id: "b", name: "Circle" }], seats: [{ b: 0 }, { b: 1 }, { b: 1 }] };
  const seated = { name: "Seats", totalSupply: 3, payment: card("30"), seating: { plan, bands: [{ id: "a", price: "30" }, { id: "b", price: "20" }] } };
  const got = facts({ series: [seated as never] }).tickets.map((t) => [t.name, t.quantity, t.price]);
  assert.deepEqual(got, [["Seats: Stalls", "1", "£30.00"], ["Seats: Circle", "2", "£20.00"]]);
});

test("the list cannot be confirmed while anything on it is blank", () => {
  assert.equal(factsComplete(facts()), true);
  const blanks: [string, Parameters<typeof facts>[0]][] = [
    ["title", { title: "  " }], ["start", { startDate: "" }], ["end", { endDate: "" }], ["an unreadable start", { startDate: "soon" }],
    ["place", { hasPlace: false }], ["tickets", { series: [] }],
    ["ticket name", { series: [{ name: "", totalSupply: 5, payment: card("5") }] }],
    ["number", { series: [{ name: "S", totalSupply: 0, payment: card("5") }] }],
    ["price", { series: [{ name: "S", totalSupply: 5, payment: card("") }] }],
    ["no payment", { series: [{ name: "S", totalSupply: 5 }] }],
    ["the second ticket", { series: [{ name: "S", totalSupply: 5, payment: card("5") }, { name: "T", totalSupply: 0, payment: card("5") }] }],
  ];
  for (const [what, change] of blanks) assert.equal(factsComplete(facts(change)), false, what);
});

test("anything that changes what is sold changes the list, so the tick goes", () => {
  const was = JSON.stringify(facts());
  const s = (name: string, totalSupply: number, payment: never) => ({ series: [{ name, totalSupply, payment }] });
  const changes: Parameters<typeof facts>[0][] = [
    { title: "Nights" }, { startDate: "2027-07-10T22:01" }, { endDate: "2027-07-11T04:01" }, { location: "Elsewhere" }, { hasPlace: false },
    { orderFields: [{ id: "a", type: "text", label: "Name", required: false }] }, { series: [{ name: "Standard", totalSupply: 250, payment: card("18"), saleEnd: "2027-07-01T10:00" }] },
    { series: [{ name: "Standard", totalSupply: 250, payment: card("18"), saleStart: "2027-07-01T10:00" }] }, { series: [{ name: "Standard", description: "A drink", totalSupply: 250, payment: card("18") }] },
    { timeZone: "Europe/Madrid" }, s("Other", 250, card("18")), s("Standard", 251, card("18")), s("Standard", 250, card("18.01")),
    s("Standard", 250, card("18", "USD")), s("Standard", 250, card("18", "GBP", { feePassedToCustomer: true, buyerFeePercent: 10 })),
  ];
  for (const c of changes) assert.notEqual(JSON.stringify(facts(c)), was, JSON.stringify(c));
});

test("a ticket type imported from another site keeps its own defaults", () => {
  const t = tierFromImport({ name: " GA ", price: "9.00", currency: "eur", saleStart: "2027-01-01", saleEnd: "" } as never);
  assert.deepEqual([t.tierName, t.waves[0]!.price, t.currency, t.waves[0]!.totalSupply, t.waves[0]!.saleStart, t.waves[0]!.showSaleWindow], ["GA", "9.00", "EUR", 50, "2027-01-01T00:00", true]);
  const free = tierFromImport({ name: "", price: "0", currency: "XYZ" } as never);
  assert.deepEqual([free.tierName, free.waves[0]!.price, free.isPaid, free.currency], ["General Admission", "", true, "GBP"]);
  assert.equal(newWave().totalSupply, 10);
  assert.equal(tierFromLink({ name: "A", includes: "", waves: [{ name: "", price: "5", quantity: null, saleStart: "", saleEnd: "" }] }, "USD").waves[0]!.totalSupply, null);
});
