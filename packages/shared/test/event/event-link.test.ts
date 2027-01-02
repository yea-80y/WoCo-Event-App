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
  readEventLink, type PreparedEvent, type PreparedWave,
} from "../../src/event/event-link.js";
import { AI_TXT, EVENT_INSTRUCTIONS, EVENT_LINK_EXAMPLE, EVENT_WAVES_EXAMPLE } from "../../src/ai/instructions.js";
import { EVENT_GENRES_MAX, GENRE_VOCAB } from "../../src/event/tags.js";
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
/** Fields in the order given: what belongs to a ticket or a question is written after it. */
const inOrder = (...fields: [string, string][]): string => new URLSearchParams(fields).toString();
const wave = (name: string, price: string, quantity: number | null, saleStart = "", saleEnd = ""): PreparedWave => ({ name, price, quantity, saleStart, saleEnd });
/** A ticket sold in one go. */
const plain = (name: string, price: string, quantity: number | null) => ({ name, includes: "", waves: [wave("", price, quantity)] });

test("a full link reads back exactly", () => {
  assert.deepEqual(read(q({
    title: "Warehouse Night", tagline: "Two rooms", description: "Line one\nLine two",
    start: "2027-03-06T22:00", end: "2027-03-07T04:00", tz: "Europe/London",
    venue: "The Old Mill", address: "12 Mill Lane, LS1 4AB", city: "Leeds", country: "gb", genre: "nightlife~Arts and Culture", currency: "gbp",
  }, ["Early bird~12.50~100", "Standard~18~250"])), {
    title: "Warehouse Night", tagline: "Two rooms", description: "Line one\nLine two",
    start: "2027-03-06T22:00", end: "2027-03-07T04:00", timeZone: "Europe/London",
    venue: "The Old Mill", address: "12 Mill Lane, LS1 4AB", city: "Leeds", country: "GB", genres: ["Nightlife", "Arts & Culture"], currency: "GBP",
    tickets: [plain("Early bird", "12.50", 100), plain("Standard", "18", 250)],
    questions: [], unread: [],
  });
});

test("what is missing stays missing: no default price, number, zone or currency", () => {
  const e = read(q({ title: "A" }, ["Standard"]));
  assert.deepEqual(e.tickets, [plain("Standard", "", null)]);
  assert.deepEqual([e.start, e.end, e.timeZone, e.currency, e.country, e.address], ["", "", "", "", "", ""]);
  assert.deepEqual([e.genres, e.questions], [[], []]);
  assert.deepEqual(e.unread, []);
});

test("one number after a ticket's name is not guessed to be its price", () => {
  const e = read(q({}, ["Standard~250"]));
  assert.deepEqual(e.tickets, [plain("Standard", "", null)]);
  assert.match(e.unread.join(), /One number was given for "Standard" \(250\)/);
  assert.deepEqual(read(q({ currency: "GBP" }, ["Standard~250~", "Door~12.50"])), {
    ...read(q({ currency: "GBP" }, ["Standard~250~"])),
    tickets: [plain("Standard", "250", null), plain("Door", "12.50", null)],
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
    assert.equal(read(q({}, [`T~${good}~5`])).tickets[0]!.waves[0]!.price, good);
  }
  for (const bad of ["£12", "12,50", "1.234", "012", "1e3", "-5", "12.", ".50", "NaN", "Infinity", "0x10", "1000000", "12 50", "free"]) {
    const e = read(q({}, [`T~${bad}~5`]));
    assert.equal(e.tickets[0]!.waves[0]!.price, "", bad);
    assert.match(e.unread.join(), /price of "T" could not be read/, bad);
  }
  for (const low of ["0", "0.99", "0.00"]) {
    const e = read(q({}, [`T~${low}~5`]));
    assert.equal(e.tickets[0]!.waves[0]!.price, "", low);
    assert.match(e.unread.join(), /below the lowest WoCo sells at/, low);
  }
});

test("a number of tickets is whole and within what one event may hold, or blank and reported", () => {
  assert.equal(read(q({}, ["T~5~200000"])).tickets[0]!.waves[0]!.quantity, 200_000);
  for (const bad of ["0", "-1", "1.5", "1,000", "1e3", "200001", "9999999", "ten", "010"]) {
    const e = read(q({}, [`T~5~${bad}`]));
    assert.equal(e.tickets[0]!.waves[0]!.quantity, null, bad);
    assert.match(e.unread.join(), /number of tickets for "T" could not be read/, bad);
  }
});

test("a ticket name may hold the separator; the last two parts are price and number", () => {
  assert.deepEqual(read(q({}, ["A~B~C~5~10"])).tickets, [plain("A~B~C", "5", 10)]);
  assert.deepEqual(read(q({}, ["~5~10"])).tickets, [plain("", "5", 10)]);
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
  assert.deepEqual(Object.keys(e).sort(), ["address", "city", "country", "currency", "description", "end", "genres", "questions", "start", "tagline", "tickets", "timeZone", "title", "unread", "venue"]);
  for (const t of e.tickets) {
    assert.deepEqual(Object.keys(t).sort(), ["includes", "name", "waves"]);
    for (const w of t.waves) assert.deepEqual(Object.keys(w).sort(), ["name", "price", "quantity", "saleEnd", "saleStart"]);
  }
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

test("each wave of a ticket has its own price, number and dates", () => {
  const e = read(inOrder(
    ["currency", "GBP"], ["ticket", "Standing~~"], ["includes", "Entry and a drink"],
    ["wave", "Early~12.50~100"], ["salecloses", "2027-02-01T10:00"], ["wave", "Standard~18~150"], ["saleopens", "2027-02-01T10:00"],
    ["ticket", "Balcony~26~60"], ["saleopens", "2027-01-05T09:00"],
  ));
  assert.deepEqual(e.unread, []);
  assert.deepEqual(e.tickets, [
    { name: "Standing", includes: "Entry and a drink", waves: [wave("Early", "12.50", 100, "", "2027-02-01T10:00"), wave("Standard", "18", 150, "2027-02-01T10:00")] },
    { name: "Balcony", includes: "", waves: [wave("", "26", 60, "2027-01-05T09:00")] },
  ]);
});

test("a sale time after a wave that is not there belongs to no other wave", () => {
  for (const empty of ["", "~~", " "]) {
    const e = read(inOrder(["ticket", "S~~"], ["wave", "A~5~10"], ["wave", empty], ["salecloses", "2027-02-01T10:00"], ["includes", "A drink"], ["wave", "B~6~10"], ["saleopens", "2027-02-01T10:00"]));
    assert.deepEqual(e.tickets[0]!.waves, [wave("A", "5", 10), wave("B", "6", 10, "2027-02-01T10:00")]);
    assert.equal(e.tickets[0]!.includes, "A drink", "that is the ticket's");
    assert.deepEqual(e.unread.filter((n) => /salecloses/.test(n)), ['"salecloses" belongs straight after a ticket or a wave, so one that did not follow one was left out.']);
  }
  assert.deepEqual(read(inOrder(["ticket", "S~5~5"], ["wave", ""])).unread.filter((n) => /wave|ticket/.test(n)), [], "an empty wave alone loses nothing");
  assert.deepEqual(read(inOrder(["title", "T"], ["wave", ""], ["wave", " "])).unread, [], "with or without a ticket before it");
  const many = read(inOrder(["ticket", "S~~"], ...Array.from({ length: 21 }, (_, i): [string, string] => ["wave", `W${i}~5~5`]), ["salecloses", "2027-02-01T10:00"], ["includes", "A drink"]));
  assert.deepEqual([many.tickets[0]!.waves.length, many.tickets[0]!.waves.at(-1)!.saleEnd, many.tickets[0]!.includes], [20, "", "A drink"]);
  assert.equal(many.unread.filter((n) => /salecloses/.test(n)).length, 0, "the note about the limit covers it");
});

test("a private question is known by its answers too, and stays optional", () => {
  const e = read(inOrder(["title", "T"], ["choose", "Lunch option~Chicken~Halal"], ["required", "yes"], ["choose", "T-shirt~S~M"], ["required", "yes"]));
  assert.deepEqual(e.questions.map((x) => x.required), [false, true]);
  assert.match(e.unread.join(), /"Lunch option" asks about something private, so answering it stays optional/);
});

test("a wave is never sold at the price or number of its ticket", () => {
  const [t] = read(inOrder(["ticket", "S~99~999"], ["wave", "A~5~10"], ["wave", "B~~"])).tickets;
  assert.deepEqual(t!.waves, [wave("A", "5", 10), wave("B", "", null)], "a price nobody gave stays blank");
});

test("a wave is on sale when its ticket is, until it says otherwise", () => {
  const [t] = read(inOrder(["ticket", "S~~"], ["saleopens", "2027-01-05T09:00"], ["salecloses", "2027-03-01T09:00"],
    ["wave", "A~5~5"], ["salecloses", "2027-02-01T09:00"], ["wave", "B~6~5"], ["wave", "C~7~5"], ["saleopens", "2027-02-20T09:00"])).tickets;
  assert.deepEqual(t!.waves.map((w) => [w.name, w.saleStart, w.saleEnd]), [
    ["A", "2027-01-05T09:00", "2027-02-01T09:00"], ["B", "2027-01-05T09:00", "2027-03-01T09:00"], ["C", "2027-02-20T09:00", "2027-03-01T09:00"],
  ], "never on sale before its ticket for want of a date");
});

test("what a ticket in waves says twice, or in the wrong place, is reported", () => {
  const notes = (...f: [string, string][]) => read(inOrder(["title", "A"], ["currency", "GBP"], ...f)).unread;
  assert.deepEqual(notes(["ticket", "S~18~250"], ["wave", "A~5~5"], ["wave", "B~6~5"]), ['"S" is sold in waves, so the price and number given for the whole ticket were not used.']);
  assert.deepEqual(notes(["ticket", "S"], ["wave", "Early~5~5"]), ['"S" has only one wave, so buyers are not shown its name, "Early".']);
  for (const [field, value] of [["wave", "A~5~5"], ["includes", "x"], ["saleopens", "2027-01-01T10:00"], ["salecloses", "2027-01-01T10:00"]] as const) {
    assert.deepEqual(notes([field, value], ["ticket", "S~5~5"]), [`"${field}" belongs straight after a ticket, so one that did not follow one was left out.`]);
  }
  assert.deepEqual(notes(["ticket", "S~5~5"], ["saleopens", "1 Feb"]), ['The time the sale of "S" opens could not be read. While it is blank, it is on sale as soon as you publish.']);
  assert.deepEqual(notes(["ticket", "S~~"], ["wave", "A~5~5"], ["salecloses", "soon"], ["wave", "B~5~5"]), ['The time the sale of "S - A" closes could not be read. While it is blank, it is on sale until the event ends.']);
  assert.deepEqual(notes(["ticket", "S~5~5"], ["saleopens", "2027-01-01T10:00"], ["saleopens", "2027-01-02T10:00"]), ['The time the sale of "S" opens was given twice, so the first was used.']);
  assert.match(notes(["ticket", "S~5~5"], ["saleopens", "soon"], ["saleopens", "2027-01-02T10:00"]).join(), /was given twice, so it stays blank\./);
  assert.deepEqual(notes(["ticket", "S~5~5"], ["includes", "a"], ["includes", "b"]), ['What "S" includes was given twice, so the first was used.']);
  assert.deepEqual(notes(["ticket", "S~5~5"], ["saleopens", ""], ["includes", " "], ["wave", ""]), [], "an empty one says nothing");
});

test("a sale time that cannot be read is blank, never the ticket's or the wave's before", () => {
  const [t] = read(inOrder(["ticket", "S~~"], ["saleopens", "2027-01-05T09:00"], ["wave", "A~5~5"], ["saleopens", "2027-02-30T09:00"], ["wave", "B~5~5"])).tickets;
  assert.deepEqual(t!.waves.map((w) => w.saleStart), ["", "2027-01-05T09:00"]);
});

test("waves count towards the ticket types one event may sell", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i): [string, string] => ["wave", `W${i}~5~5`]);
  const kept = read(inOrder(["ticket", "S~~"], ...many(20)));
  assert.deepEqual([kept.tickets[0]!.waves.length, kept.unread.length], [20, 1], "only the currency note");
  const over = read(inOrder(["currency", "GBP"], ["ticket", "S~~"], ...many(23), ["saleopens", "x"], ["ticket", "Late~x~x"], ["includes", "y"]));
  assert.deepEqual([over.tickets.length, over.tickets[0]!.waves.length], [1, 20]);
  assert.deepEqual(over.unread, ["Only the first 20 ticket types were read, counting each wave as one."], "one note for all of it");
  assert.equal(read(inOrder(...Array.from({ length: 20 }, (_, i): [string, string] => ["ticket", `T${i}~5~5`]), ["wave", "A~5~5"], ["wave", "B~5~5"])).tickets[19]!.waves.length, 1);
});

test("questions for buyers: typed, picked or ticked, and asked for only as said", () => {
  const e = read(inOrder(["title", "A"], ["ask", "Name of your team"], ["required", "yes"], ["choose", "T-shirt~S~M~M~~L, long"], ["tick", "I am over 18"], ["required", "true"], ["ask", "Anything else?"], ["required", "no"]));
  assert.deepEqual(e.unread, []);
  assert.deepEqual(e.questions, [
    { label: "Name of your team", answer: "typed", options: [], required: true },
    { label: "T-shirt", answer: "picked", options: ["S", "M", "L, long"], required: false },
    { label: "I am over 18", answer: "ticked", options: [], required: true },
    { label: "Anything else?", answer: "typed", options: [], required: false },
  ]);
});

test("a question WoCo asks itself, a private one made compulsory, and one with nothing to pick are put right and reported", () => {
  const of = (...f: [string, string][]) => { const e = read(inOrder(["title", "A"], ...f)); return [e.questions.map((x) => [x.label, x.answer, x.required]), e.unread]; };
  for (const label of ["Email", "Your e-mail address", "What is your email address?"]) {
    assert.deepEqual(of(["ask", label], ["required", "yes"]), [[], ["WoCo already asks every buyer for their email, so a question for it was left out."]], label);
  }
  assert.deepEqual(of(["ask", "Any allergies?"], ["required", "yes"]), [[["Any allergies?", "typed", false]], ['"Any allergies?" asks about something private, so answering it stays optional.']]);
  assert.deepEqual(of(["choose", "Size~M"]), [[["Size", "typed", false]], ['"Size" had no answers to choose between, so buyers type one.']]);
  assert.deepEqual(of(["ask", "Age"], ["required", "maybe"]), [[["Age", "typed", false]], ['Whether "Age" must be answered could not be read, so it is optional.']]);
  assert.deepEqual(of(["required", "yes"], ["ask", "Age"]), [[["Age", "typed", false]], ['"required" belongs straight after a question, so one that did not follow one was left out.']]);
  assert.deepEqual(of(["ask", ""], ["choose", "~a~b"], ["tick", " "]), [[], []]);
  assert.deepEqual(of(["ask", "Age"], ["ask", ""], ["required", "yes"])[0], [["Age", "typed", false]], "not the question before the empty one");
  assert.deepEqual(readEventLink("ask=Name&genre=Music"), { refused: "There are no event details in this link." });
});

test("questions and their answers are capped and the rest reported", () => {
  const e = read(inOrder(["title", "A"], ...Array.from({ length: 13 }, (_, i): [string, string] => ["ask", `Q${i}`]), ["required", "yes"]));
  assert.deepEqual([e.questions.length, e.questions.some((x) => x.required), e.unread], [EVENT_LINK_LIMITS.questions, false, ["Only the first 10 questions for buyers were read."]]);
  const [picked] = read(inOrder(["title", "A"], ["choose", `Q~${Array.from({ length: 30 }, (_, i) => i).join("~")}`])).questions;
  assert.equal(picked!.options.length, EVENT_LINK_LIMITS.choices);
  const long = read(inOrder(["title", "A"], ["ask", "x".repeat(300)]));
  assert.equal(long.questions[0]!.label.length, EVENT_LINK_LIMITS.question);
  assert.match(long.unread.join(), /was too long, so its end has been left off/);
});

test("genres come from WoCo's own list, and the rest are named", () => {
  const of = (genre: string) => { const e = read(q({ title: "A", genre })); return [e.genres, e.unread]; };
  assert.deepEqual(of("music, FILM~music~theatre and performance"), [["Music", "Film", "Theatre & Performance"], []]);
  assert.deepEqual(of("Techno~Music"), [["Music"], ['WoCo has no genre called "Techno". Pick the ones that fit.']]);
  assert.deepEqual(of(GENRE_VOCAB.join("~")), [GENRE_VOCAB.slice(0, EVENT_GENRES_MAX), ["Only the first 6 genres were used."]]);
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
    fill("wave=a~5~5&", "ticket=T&"), fill("ask=Your+name&required=yes&"), fill("ask=a&"), fill("saleopens=x&", "ticket=T~5~5&"), fill("wave=x&"),
    fill("~a", "choose=Q"), fill("~", "genre="), fill("Music+and+", "genre="), fill("allergy+", "ask="), fill("what+is+", "ask="), fill("0", "ticket=T~5~5&saleopens=2"),
    fill("%F0%9F%98%80", "title="), fill("A/", "tz="), fill("-", "tz=A"), fill("2", "start="), fill("%2F", "country="),
    // A long run that ends in something else: what a pattern looking for the end tries again from every step.
    ...["title=", "description=a", "ticket=", "address=", "genre=", "ask=", "choose=a", "ticket=T&wave="].flatMap((field) => ["+", "\n", "0", "~", "-", "a+"].map((unit) => `${fill(unit, field).slice(0, -1)}x`)),
  ];
  // The best of a few tries: a busy machine slows one of them, text that blows up slows every one.
  const quickest = (read: () => void): number => Math.min(...Array.from({ length: 8 }, () => {
    const t = performance.now();
    read();
    return performance.now() - t;
  }));
  for (const h of hostile) {
    const ms = quickest(() => readEventLink(h));
    // A pattern that blows up takes seconds; a busy test machine must not fail this.
    assert.ok(ms < 500, `${h.slice(0, 24)}: ${ms.toFixed(0)} ms`);
  }
});

test("the text an AI reads and the code that reads its link agree", () => {
  const said = [...EVENT_INSTRUCTIONS.matchAll(/^- ([^:(]+)/gm)].flatMap((m) => m[1]!.split(/,| and /)).map((w) => w.trim());
  assert.deepEqual(said.sort(), [...EVENT_LINK_FIELDS].sort(), "every field is described, and no other");
  assert.ok(AI_TXT.includes(EVENT_LINK_EXAMPLE) && EVENT_LINK_EXAMPLE.includes(`#${EVENT_LINK_ROUTE}?`));
  const fields = EVENT_LINK_EXAMPLE.slice(EVENT_LINK_EXAMPLE.indexOf("?") + 1);
  const e = read(fields);
  assert.deepEqual(e.unread, [], "the example is one we read without a complaint");
  assert.deepEqual([...new URLSearchParams(fields).keys()].filter((k) => !(EVENT_LINK_FIELDS as readonly string[]).includes(k)), []);
  assert.equal(e.tickets.length, 2);
  assert.deepEqual([e.address, e.genres], ["12 Mill Lane, LS1 4AB", ["Music", "Nightlife"]]);
  const staged = read(`title=A&currency=GBP&${EVENT_WAVES_EXAMPLE}`);
  assert.ok(AI_TXT.includes(EVENT_WAVES_EXAMPLE));
  assert.deepEqual([staged.tickets, staged.unread], [[{ name: "Standing", includes: "", waves: [
    wave("Early bird", "12.50", 100, "", "2027-02-01T10:00"), wave("Standard", "18", 150, "2027-02-01T10:00"),
  ] }], []]);
  const written = [...AI_TXT.matchAll(/for example ((?:ask|choose|tick)=\S+)$/gm)].map((m) => m[1]!);
  const asked = read(`title=A&${written.join("&")}&required=yes`);
  assert.deepEqual([asked.unread, asked.questions], [[], [
    { label: "Name of your team", answer: "typed", options: [], required: false },
    { label: "T-shirt", answer: "picked", options: ["S", "M", "L"], required: false },
    { label: "I am over 18", answer: "ticked", options: [], required: true },
  ]]);
  for (const g of GENRE_VOCAB) assert.ok(EVENT_INSTRUCTIONS.includes(g), g);
  for (const c of EVENT_LINK_CURRENCIES) assert.ok(AI_TXT.includes(c));
  // A part nobody gave is left empty, and reads back as a gap without a complaint.
  const [, noPrice, noNumber] = /keep both ~, for example ticket=(\S+) or ticket=(\S+)\n/.exec(AI_TXT)!;
  const withGaps = read(q({ title: "A", currency: "GBP" }, [noPrice!, noNumber!]));
  assert.deepEqual([withGaps.tickets, withGaps.unread], [[plain("Standard", "", 250), plain("Standard", "18", null)], []]);
  assert.ok(EVENT_LINK_LIMITS.description >= 1500);
  assert.match(AI_TXT, /description \(optional, plain text, up to 1500 characters\)/);
  assert.ok(AI_TXT.indexOf(EVENT_INSTRUCTIONS) + EVENT_INSTRUCTIONS.length < 3_900, "an assistant may only read the start of it");
});

test("nothing a link can hold is refused later by the form or the server", () => {
  for (const f of ["title", "tagline", "description"] as const) assert.ok(EVENT_LINK_LIMITS[f] <= EVENT_TEXT_LIMITS[f], f);
  // The place is written out from the venue, the address and a town found on the map, never the link's own.
  assert.ok(EVENT_LINK_LIMITS.venue + EVENT_LINK_LIMITS.address + 90 <= EVENT_TEXT_LIMITS.location);
  const web = (f: string) => readFileSync(new URL(`../../../../apps/web/src/lib/creator/events/${f}`, import.meta.url), "utf8");
  assert.match(web("LocationPicker.svelte"), new RegExp(`bind:value=\\{manualVenue\\} maxlength="${EVENT_LINK_LIMITS.venue}"`));
  assert.match(web("GenreTagPicker.svelte"), /selected\.size >= EVENT_GENRES_MAX/);
  const server = readFileSync(new URL("../../../../apps/server/src/lib/event/order-fields.ts", import.meta.url), "utf8");
  const max = (name: string) => Number(new RegExp(`${name} = (\\d+);`).exec(server)![1]);
  assert.ok(EVENT_LINK_LIMITS.questions < max("MAX_ORDER_FIELDS"), "with room for the email WoCo asks for");
  assert.ok(EVENT_LINK_LIMITS.question <= max("MAX_ORDER_FIELD_TEXT") && EVENT_LINK_LIMITS.choice <= max("MAX_ORDER_FIELD_TEXT"));
  assert.ok(EVENT_LINK_LIMITS.choices <= max("MAX_ORDER_FIELD_OPTIONS"));
  assert.match(web("EventEditor.svelte"), new RegExp(`bind:value=\\{tagline\\}[^>]*maxlength="${EVENT_LINK_LIMITS.tagline}"`));
  assert.match(web("payment-settings.ts"), /ALL_CURRENCIES = \["GBP", "USD", "EUR"\]/);
  assert.deepEqual([...EVENT_LINK_CURRENCIES].sort(), ["EUR", "GBP", "USD"]);
});
