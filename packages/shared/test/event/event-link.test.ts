/**
 * An event link is written by someone's AI, or by anyone at all. What it can put in front of an
 * organiser is a price, a date and a number of tickets, so: read exactly or left blank, never
 * guessed; nothing outside the known fields; no time bomb in a long one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  EVENT_LINK_CURRENCIES, EVENT_LINK_FIELDS, EVENT_LINK_LIMITS, EVENT_LINK_ROUTE, MAX_EVENT_LINK_CHARS,
  eventLinkIn, readEventLink, type PreparedEvent,
} from "../../src/event/event-link.js";
import { AI_TXT, APP_URL, EVENT_INSTRUCTIONS, EVENT_LINK_EXAMPLE } from "../../src/ai/instructions.js";
import { EVENT_TEXT_LIMITS } from "../../src/event/types.js";

function read(query: string): PreparedEvent {
  const r = readEventLink(query);
  assert.ok("event" in r, "refused" in r ? r.refused : "");
  return r.event;
}
const q = (fields: Record<string, string>, tickets: string[] = []) => {
  const p = new URLSearchParams(fields);
  for (const t of tickets) p.append("ticket", t);
  return p.toString();
};

test("a full link reads back exactly", () => {
  assert.deepEqual(read(q({
    title: "Warehouse Night", tagline: "Two rooms", description: "Line one\nLine two",
    start: "2027-03-06T22:00", end: "2027-03-07T04:00", tz: "Europe/London",
    venue: "The Old Mill", city: "Leeds", country: "gb", currency: "gbp",
  }, ["Early bird~12.50~100", "Standard~18~250"])), {
    title: "Warehouse Night", tagline: "Two rooms", description: "Line one\nLine two",
    start: "2027-03-06T22:00", end: "2027-03-07T04:00", timeZone: "Europe/London",
    venue: "The Old Mill", city: "Leeds", country: "GB", currency: "GBP",
    tickets: [{ name: "Early bird", price: "12.50", quantity: 100 }, { name: "Standard", price: "18", quantity: 250 }],
    unread: [],
  });
});

test("what is missing stays missing: no default price, number, zone or currency", () => {
  const e = read(q({ title: "A" }, ["Standard"]));
  assert.deepEqual(e.tickets, [{ name: "Standard", price: "", quantity: null }]);
  assert.deepEqual([e.start, e.end, e.timeZone, e.currency, e.country], ["", "", "", "", ""]);
  assert.deepEqual(e.unread, []);
});

test("one number after a ticket's name is not guessed to be its price", () => {
  const e = read(q({}, ["Standard~250"]));
  assert.deepEqual(e.tickets, [{ name: "Standard", price: "", quantity: null }]);
  assert.match(e.unread.join(), /One number was given for "Standard" \(250\)/);
  assert.deepEqual(read(q({ currency: "GBP" }, ["Standard~250~", "Door~12.50"])), {
    ...read(q({ currency: "GBP" }, ["Standard~250~"])),
    tickets: [{ name: "Standard", price: "250", quantity: null }, { name: "Door", price: "12.50", quantity: null }],
  }, "with both marks, or with pence, it can only be the price");
});

test("nothing the link said just vanishes", () => {
  assert.match(read("title=Rock%20&%20Roll%20night=&price=5").unread.join(), /does not read: "Roll night", "price"\./);
  assert.deepEqual(read("title=A&utm_source=chatgpt.com&utm_medium=x&fbclid=y").unread, [], "what apps add on the way is not the link's");
  const many = read(`title=A&${Array.from({ length: 9 }, (_, i) => `x${i}=1`).join("&")}&${"y".repeat(400)}=1`).unread;
  assert.match(many.join(), /"x0", "x1", "x2", "x3", "x4" and more\.$/);
  assert.match(read("title=A&title=B&ticket=S~5~5&ticket=T~5~5&currency=GBP").unread.join("|"), /^Given more than once, so only the first was used: title\.$/);
  assert.match(read("title=A&ticket=S~5~5").unread.join(), /gave no currency, so its prices are taken as GBP/);
  assert.deepEqual(read("title=A&ticket=S~~5").unread, [], "no price, nothing to say about its currency");
});

test("a title nobody can see is no title", () => {
  for (const c of ["\u3164", "\u2800", "\u180e", "\u034f", "\ufe0f", "\u200d", "\u115f \u3164"]) {
    assert.equal(read(q({ title: c, city: "Leeds" })).title, "", c.codePointAt(0)!.toString(16));
  }
  for (const c of ["\u{1f3b8}\ufe0f", "می‌خواهم", "夜", "7"]) assert.equal(read(q({ title: c })).title, c);
});

test("a price is read exactly or left blank and reported", () => {
  for (const good of ["1", "1.5", "12.50", "999999.99"]) {
    assert.equal(read(q({}, [`T~${good}~5`])).tickets[0]!.price, good);
  }
  for (const bad of ["£12", "12,50", "1.234", "012", "1e3", "-5", "12.", ".50", "NaN", "Infinity", "0x10", "1000000", "12 50", "free"]) {
    const e = read(q({}, [`T~${bad}~5`]));
    assert.equal(e.tickets[0]!.price, "", bad);
    assert.match(e.unread.join(), /price of "T" could not be read/, bad);
  }
  for (const low of ["0", "0.99", "0.00"]) {
    const e = read(q({}, [`T~${low}~5`]));
    assert.equal(e.tickets[0]!.price, "", low);
    assert.match(e.unread.join(), /below the lowest WoCo sells at/, low);
  }
});

test("a number of tickets is whole and within what one event may hold, or blank and reported", () => {
  assert.equal(read(q({}, ["T~5~200000"])).tickets[0]!.quantity, 200_000);
  for (const bad of ["0", "-1", "1.5", "1,000", "1e3", "200001", "9999999", "ten", "010"]) {
    const e = read(q({}, [`T~5~${bad}`]));
    assert.equal(e.tickets[0]!.quantity, null, bad);
    assert.match(e.unread.join(), /number of tickets for "T" could not be read/, bad);
  }
});

test("a ticket name may hold the separator; the last two parts are price and number", () => {
  assert.deepEqual(read(q({}, ["A~B~C~5~10"])).tickets, [{ name: "A~B~C", price: "5", quantity: 10 }]);
  assert.deepEqual(read(q({}, ["~5~10"])).tickets, [{ name: "", price: "5", quantity: 10 }]);
  assert.deepEqual(read(q({ title: "A" }, ["", "~~"])).tickets, []);
});

test("dates, zones, countries and currencies: exact, or blank and reported", () => {
  const e = read(q({ title: "A", start: "2027-02-30T10:00", end: "2027-03-01T10:00Z", tz: "Leeds", country: "England", currency: "BTC" }));
  assert.deepEqual([e.start, e.end, e.timeZone, e.country, e.currency], ["", "", "", "", ""]);
  assert.equal(e.unread.length, 5);
  assert.equal(read(q({ title: "A", country: "UK" })).country, "GB");
});

test("only the known fields come out, whatever else is in the link", () => {
  const e = read(`${q({ title: "A" })}&recipientAddress=0xabc&stripeEnabled=false&fee=0&buyerFeePercent=0&payout=x&image=https://x&__proto__=x&constructor=x&geo=1,2&ticket=T~5~10~stripe%3Dno`);
  assert.deepEqual(Object.keys(e).sort(), ["city", "country", "currency", "description", "end", "start", "tagline", "tickets", "timeZone", "title", "unread", "venue"]);
  for (const t of e.tickets) assert.deepEqual(Object.keys(t), ["name", "price", "quantity"]);
  assert.equal(JSON.stringify(e).includes("0xabc"), false);
});

test("a field said twice counts once: the first", () => {
  assert.equal(read("title=First&title=Second").title, "First");
});

test("text keeps its words and loses what cannot be seen", () => {
  const e = read(q({
    title: "Ni\u202eght\u200b \u{e0041}one\u0000\u2066",
    tagline: "one\ntwo\tthree",
    description: "a\r\nb\u2028c",
    venue: "👩‍👩‍👧 می‌خواهم",
  }));
  assert.equal(e.title, "Night one");
  assert.equal(e.tagline, "one two three");
  assert.equal(e.description, "a\nb\nc");
  assert.equal(e.venue, "👩‍👩‍👧 می‌خواهم", "joiners are part of the writing");
});

test("text that is too long is cut at the limit, whole characters only, and reported", () => {
  const e = read(q({ title: "x".repeat(199) + "😀tail", description: "d".repeat(EVENT_LINK_LIMITS.description + 1) }));
  assert.equal(e.title, "x".repeat(199));
  assert.equal(e.description.length, EVENT_LINK_LIMITS.description);
  assert.deepEqual(e.unread, ["The title was too long, so its end has been left off.", "The description was too long, so its end has been left off."]);
});

test("ticket types are capped and the rest reported", () => {
  const e = read(q({}, Array.from({ length: 25 }, (_, i) => `T${i}~5~10`)));
  assert.equal(e.tickets.length, EVENT_LINK_LIMITS.ticketTypes);
  assert.match(e.unread.join(), /Only the first 20 ticket types/);
});

test("an empty link and one over the size cap are refused in words", () => {
  for (const empty of ["", "utm_source=chatgpt.com", "tz=Europe/London&currency=GBP", "ticket="]) {
    assert.deepEqual(readEventLink(empty), { refused: "There are no event details in this link." }, empty);
  }
  const long = readEventLink(`title=A&description=${"x".repeat(MAX_EVENT_LINK_CHARS)}`);
  assert.ok("refused" in long && /too long/.test(long.refused));
});

test("the longest link allowed is read at once, whatever is in it", () => {
  const fill = (unit: string, prefix = "") => (prefix + unit.repeat(MAX_EVENT_LINK_CHARS)).slice(0, MAX_EVENT_LINK_CHARS);
  const hostile = [
    fill("%"), fill("&"), fill("="), fill("a=&"), fill("ticket=~&"), fill("~", "ticket="), fill("1", "ticket=T~"), fill("0", "ticket=T~5~1"),
    fill("%0D", "description="), fill("+", "title="), fill("%20", "description=a"), fill("%E2%80%AE", "title="),
    fill("%F0%9F%98%80", "title="), fill("A/", "tz="), fill("-", "tz=A"), fill("2", "start="), fill("%2F", "country="),
    // A long run that ends in something else: what a pattern looking for the end tries again from every step.
    ...["title=", "description=a", "ticket="].flatMap((field) => ["+", "\n", "0", "~", "-", "a+"].map((unit) => `${fill(unit, field).slice(0, -1)}x`)),
  ];
  // The best of a few tries: a busy machine slows one of them, text that blows up slows every one.
  const quickest = (read: () => void): number => Math.min(...Array.from({ length: 8 }, () => {
    const t = performance.now();
    read();
    return performance.now() - t;
  }));
  for (const h of hostile) {
    const ms = quickest(() => readEventLink(h));
    assert.ok(ms < 50, `${h.slice(0, 24)}: ${ms.toFixed(0)} ms`);
  }
  const pasted = ` ${"http(".repeat(200_000)}#${EVENT_LINK_ROUTE}?${")".repeat(200_000)}`;
  assert.ok(quickest(() => eventLinkIn(pasted)) < 200);
});

test("a pasted link is found on its own, in a message, and in brackets", () => {
  const fields = "title=A%20(live)&ticket=T~5~10";
  const link = `${APP_URL}/#${EVENT_LINK_ROUTE}?${fields}`;
  assert.equal(eventLinkIn(`  ${link}\n`), fields);
  assert.equal(eventLinkIn(`Here you are: ${link} - check the price`), fields);
  assert.equal(eventLinkIn(`[Open your event](${link}). Missing: the venue.`), fields);
  assert.equal(eventLinkIn(`<a href="${link}">x</a>`), fields);
  assert.equal(eventLinkIn(`https://app.example/?utm_source=chatgpt.com#${EVENT_LINK_ROUTE}?${fields}`), fields);
  for (const other of ["", "https://www.skiddle.com/whats-on/Leeds/x/1", `${APP_URL}/#/creator/events/0xabc`, `${APP_URL}/#${EVENT_LINK_ROUTE}`]) {
    assert.equal(eventLinkIn(other), null, other);
  }
});

test("the text an AI reads and the code that reads its link agree", () => {
  const said = [...EVENT_INSTRUCTIONS.matchAll(/^- ([^:(]+)/gm)].flatMap((m) => m[1]!.split(/,| and /)).map((w) => w.trim());
  assert.deepEqual(said.sort(), [...EVENT_LINK_FIELDS].sort(), "every field is described, and no other");
  const fields = eventLinkIn(EVENT_LINK_EXAMPLE);
  assert.ok(fields && AI_TXT.includes(EVENT_LINK_EXAMPLE));
  const e = read(fields);
  assert.deepEqual(e.unread, [], "the example is one we read without a complaint");
  assert.deepEqual([...new URLSearchParams(fields).keys()].filter((k) => !(EVENT_LINK_FIELDS as readonly string[]).includes(k)), []);
  assert.equal(e.tickets.length, 2);
  for (const c of EVENT_LINK_CURRENCIES) assert.ok(AI_TXT.includes(c));
  // A part nobody gave is left empty, and reads back as a gap without a complaint.
  const [, noPrice, noNumber] = /keep both ~, for example ticket=(\S+) or ticket=(\S+)\n/.exec(AI_TXT)!;
  const withGaps = read(q({ title: "A", currency: "GBP" }, [noPrice!, noNumber!]));
  assert.deepEqual([withGaps.tickets, withGaps.unread], [[{ name: "Standard", price: "", quantity: 250 }, { name: "Standard", price: "18", quantity: null }], []]);
  assert.ok(EVENT_LINK_LIMITS.description >= 1500);
  assert.match(AI_TXT, /description \(optional, plain text, up to 1500 characters\)/);
  assert.ok(AI_TXT.length < 3_000, "an assistant may only read the start of it");
});

test("nothing a link can hold is refused later by the form or the server", () => {
  for (const f of ["title", "tagline", "description"] as const) assert.ok(EVENT_LINK_LIMITS[f] <= EVENT_TEXT_LIMITS[f], f);
  assert.ok(EVENT_LINK_LIMITS.venue + EVENT_LINK_LIMITS.city + 60 <= EVENT_TEXT_LIMITS.location);
  const web = (f: string) => readFileSync(new URL(`../../../../apps/web/src/lib/creator/events/${f}`, import.meta.url), "utf8");
  assert.match(web("EventEditor.svelte"), new RegExp(`bind:value=\\{tagline\\}[^>]*maxlength="${EVENT_LINK_LIMITS.tagline}"`));
  assert.match(web("payment-settings.ts"), /ALL_CURRENCIES = \["GBP", "USD", "EUR"\]/);
  assert.deepEqual([...EVENT_LINK_CURRENCIES].sort(), ["EUR", "GBP", "USD"]);
});
