/**
 * An email written in a link (`marketing/email-link.ts`). It goes to everyone on an organiser's list and
 * cannot be taken back, and whoever wrote the link is unknown: words only, sizes first, and
 * whatever is not read is said.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EMAIL_HELP_URL, PASSKEY_HELP_URL, AI_TXT } from "../../src/ai/instructions.js";
import { SUPPORT_EMAIL } from "../../src/legal/contact.js";
import { EMAIL_LINK_EXAMPLE, EMAIL_TXT } from "../../src/ai/email-instructions.js";
import { preparedLinkIn } from "../../src/ai/prepared-link.js";
import { EMAIL_LINK_FIELDS, EMAIL_LINK_LIMITS, EMAIL_LINK_ROUTE, MAX_EMAIL_LINK_CHARS, readEmailLink, type PreparedEmail } from "../../src/marketing/email-link.js";

const q = (...fields: [string, string][]) => fields.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
function read(query: string): PreparedEmail {
  const r = readEmailLink(query);
  if ("refused" in r) throw new Error(r.refused);
  return r.email;
}

test("an email: who it is from, the subject, a paragraph for each text, and the event it is about", () => {
  assert.deepEqual(read(q(["from", "The Old Mill"], ["subject", "On sale"], ["text", "Tickets are out."], ["text", "See you there."], ["event", "Warehouse Night"])), {
    from: "The Old Mill", subject: "On sale", message: "Tickets are out.\n\nSee you there.", event: "Warehouse Night", unread: [],
  });
  // One text with its own line breaks says the same.
  assert.equal(read(q(["text", "One.\n\nTwo."])).message, "One.\n\nTwo.");
  assert.equal(read(q(["text", "One."], ["text", "  "], ["text", "Two."])).message, "One.\n\nTwo.");
});

test("nothing in it can say who gets it, press Send, or carry code or a picture", () => {
  const e = read(q(["subject", "Hi"], ["text", "<b>Hi</b><script>x</script>"], ["to", "all"], ["html", "<p>"], ["image", "https://a.example/x.png"], ["send", "now"]));
  assert.deepEqual(Object.keys(e).sort(), ["event", "from", "message", "subject", "unread"]);
  assert.equal(e.message, "<b>Hi</b><script>x</script>", "words, shown as words");
  assert.deepEqual(e.unread, [`The link also had parts WoCo does not read: "to", "html", "image", "send".`]);
  assert.deepEqual([...EMAIL_LINK_FIELDS], ["from", "subject", "text", "event"]);
});

test("characters that hide or turn the words about are taken out, and a subject is one line", () => {
  const e = read(q(["from", "The\u202e Mill\u200b"], ["subject", "One\r\nBcc: someone@example.com"], ["text", "a\u2066b"]));
  assert.deepEqual([e.from, e.subject, e.message], ["The Mill", "One Bcc: someone@example.com", "ab"]);
});

test("too long is cut and said, a second subject is not used, and a huge link is refused before it is read", () => {
  const e = read(q(["from", "f".repeat(101)], ["subject", "s".repeat(201)], ["subject", "two"], ["text", "w".repeat(3_000)], ["text", "w".repeat(3_000)], ["event", "e".repeat(201)]));
  assert.deepEqual([e.from.length, e.subject.length, e.message.length, e.event.length], [EMAIL_LINK_LIMITS.from, EMAIL_LINK_LIMITS.subject, EMAIL_LINK_LIMITS.message, EMAIL_LINK_LIMITS.event]);
  assert.equal(e.unread.length, 5);
  assert.match(e.unread.join(" "), /The message was too long.*Given more than once, so only the first was used: subject\./);
  assert.deepEqual(readEmailLink(`text=${"a".repeat(MAX_EMAIL_LINK_CHARS)}`), { refused: "This link is too long to read. Ask for a shorter email, then open the new link." });
  const start = performance.now();
  read(`text=${"%20".repeat(6_000)}&${"text=a&".repeat(2_500)}`);
  assert.ok(performance.now() - start < 500);
});

test("a link with no words is refused, whatever else it holds", () => {
  for (const query of ["", "from=Me&event=X", "subject=%20&text=%E2%80%8B"]) assert.deepEqual(readEmailLink(query), { refused: "There is no email in this link." }, query);
});

test("either paste box finds one in a whole message, and says when a space broke it", () => {
  const to = (pasted: string) => preparedLinkIn(pasted);
  assert.deepEqual(to(`Here it is: [Open your email](${EMAIL_LINK_EXAMPLE})\nTell me what to change.`), { to: EMAIL_LINK_EXAMPLE.slice(EMAIL_LINK_EXAMPLE.indexOf("#") + 1) });
  assert.ok("broken" in to(`https://woco.eth.limo/#${EMAIL_LINK_ROUTE}?subject=On sale&text=Hi`)!);
});

test("the page an AI reads and the code that reads its link agree", () => {
  assert.ok(EMAIL_TXT.includes(EMAIL_LINK_EXAMPLE) && EMAIL_LINK_EXAMPLE.includes(`#${EMAIL_LINK_ROUTE}?`));
  const e = read(EMAIL_LINK_EXAMPLE.slice(EMAIL_LINK_EXAMPLE.indexOf("?") + 1));
  assert.deepEqual(e.unread, []);
  assert.equal(e.message.split("\n\n").length, 3);
  const fields = EMAIL_TXT.slice(EMAIL_TXT.indexOf("The link is"), EMAIL_TXT.indexOf("Rules:"));
  assert.deepEqual([...fields.matchAll(/^- (\w+):/gm)].map((m) => m[1]), [...EMAIL_LINK_FIELDS], "every field, and no other");
  for (const n of [EMAIL_LINK_LIMITS.subject, EMAIL_LINK_LIMITS.message]) assert.ok(fields.includes(String(n)));
  assert.match(EMAIL_TXT, /Opening it sends nothing/);
  assert.match(EMAIL_TXT, /with \( \) \+ as %28 %29 %2B/, "a bare + is read as a space: 18+ lost its plus");
  assert.match(EMAIL_TXT, /They press Send themselves, once they are verified with Stripe/);
  assert.ok(EMAIL_TXT.includes(PASSKEY_HELP_URL) && EMAIL_TXT.includes(SUPPORT_EMAIL), "an AI on this job may read no other page");
  assert.match(EMAIL_TXT, /Never ask for a customer list/);
  assert.match(EMAIL_TXT, /It goes to everyone on their list who has not unsubscribed/);
  assert.equal(EMAIL_HELP_URL, "https://woco.eth.limo/email.txt");
  assert.ok(AI_TXT.includes(EMAIL_HELP_URL));
  assert.ok(EMAIL_TXT.length < 3_500, "assistants often read a page through a summary: keep it short");
});
