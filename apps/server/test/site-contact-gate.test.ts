/**
 * Site settings are the owner's own feed, written past the save route's Stripe check, so the server's own acts on
 * them hold the rule themselves (owner 12-15: websites are for verified organisers):
 *  - the contact form mails WoCo's address only while the site's owner is verified NOW, on the stored verdict, and
 *    refuses a lapsed or unknown owner exactly as it refuses a site without a form;
 *  - it mails one plain address only (an allowlist of what SES takes), at most CONTACT_RECIPIENT_LIMIT a day per
 *    address however many sites name it, and the per-visitor limit holds under parallel requests;
 *  - a ticket email's Reply-To (getSiteTheme) is one plain address or none, so a typo cannot fail ticket emails.
 *
 * The real reader stack runs against a fake bee; outgoing mail is caught at the Resend API.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Wallet } from "ethers";
import { Topic } from "@ethersphere/bee-js";

const DEAD = "http://127.0.0.1:9";
process.env.EMAIL_PROVIDER = "resend";
process.env.RESEND_API_KEY = "re_test";

/** Every message that reached the mail provider. */
const sent: Array<{ to: string[]; reply_to?: string | string[] }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://api.resend.com")) {
    sent.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ id: `m${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
}) as typeof fetch;

/** Feed topic hex -> the site JSON the fake bee answers with. Unlisted topics are absent. */
const feeds = new Map<string, unknown>();
let encodeJsonFeed: (data: unknown) => Uint8Array;

const bee: Server = createServer((req, res) => {
  const m = /^\/feeds\/[0-9a-fA-F]{40}\/([0-9a-fA-F]{64})/.exec(req.url ?? "");
  const data = m && req.method === "GET" ? feeds.get(m[1]!.toLowerCase()) : undefined;
  if (data === undefined) {
    res.writeHead(404, { "Content-Type": "application/json" }).end('{"code":404,"message":"no update found"}');
    return;
  }
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "swarm-feed-index": "0000000000000000",
    "swarm-feed-index-next": "0000000000000001",
  }).end(Buffer.from(encodeJsonFeed(data)));
});

let app: Hono;
let dir: string;
let shared: typeof import("@woco/shared");
let setStripeAccount: typeof import("../src/lib/stripe/accounts.js").setStripeAccount;
let getSiteTheme: typeof import("../src/lib/site/service.js").getSiteTheme;
let CONTACT_RECIPIENT_LIMIT: number;
let CONTACT_OWNER_LIMIT: number;
let recipientCapKey: (address: string) => string;
let plainAddressOrNull: typeof import("../src/lib/email/plain-address.js").plainAddressOrNull;

before(async () => {
  await new Promise<void>((r) => bee.listen(0, "127.0.0.1", r));
  process.env.BEE_URL = `http://127.0.0.1:${(bee.address() as AddressInfo).port}`;
  process.env.PROXY_URL = DEAD;
  process.env.ETHERNA_GATEWAY_URL = DEAD;
  process.env.ETHERNA_TOKEN_ENDPOINT = `${DEAD}/token`;
  process.env.FEED_PRIVATE_KEY = Wallet.createRandom().privateKey;
  process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
  process.env.EMAIL_HASH_SECRET = "test-secret-site-contact";
  delete process.env.STRIPE_SECRET_KEY;

  dir = mkdtempSync(join(tmpdir(), "woco-site-contact-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));

  shared = await import("@woco/shared");
  ({ encodeJsonFeed } = await import("../src/lib/swarm/feeds.js"));
  ({ setStripeAccount } = await import("../src/lib/stripe/accounts.js"));
  ({ getSiteTheme } = await import("../src/lib/site/service.js"));
  const sites = await import("../src/routes/sites.js");
  ({ CONTACT_RECIPIENT_LIMIT, CONTACT_OWNER_LIMIT, recipientCapKey } = sites);
  ({ plainAddressOrNull } = await import("../src/lib/email/plain-address.js"));
  app = new Hono();
  app.route("/api/sites", sites.sitesRouter);
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((r) => bee.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  sent.length = 0;
});

const topicHex = (topic: string) => Topic.fromString(topic).toHex().replace(/^0x/, "").toLowerCase();

type Stripe = "verified" | "lapsed" | "none";

const formPages = (emailTo: unknown) => [{ id: "p", slug: "contact", title: "Contact", sections: [{ id: "s", type: "contactForm", emailTo }] }];

/** The address a site's form mails. Its own per site, so the per-address cap never carries between tests. */
const formAddress = (siteId: string) =>
  ((feeds.get(topicHex(shared.siteConfigTopic(siteId))) as { pages: Array<{ sections: Array<{ emailTo: string }> }> })
    .pages[0]!.sections[0]!.emailTo);

let siteSeq = 0;
/** A published site whose owner has `stripe` standing; `site` overrides the config's fields. */
function siteOf(stripe: Stripe, site: Record<string, unknown> = {}, owner: string = Wallet.createRandom().address): string {
  if (stripe !== "none") setStripeAccount(owner.toLowerCase(), `acct_${owner.slice(2, 10)}`, stripe === "verified");
  const siteId = shared.newOwnedSiteId(owner);
  feeds.set(topicHex(shared.siteConfigTopic(siteId)), {
    siteId,
    ownerAddress: owner,
    theme: { brandName: "The Venue", palette: { primary: "#112233" } },
    pages: formPages(`box${++siteSeq}@venue.example`),
    ...site,
  });
  return siteId;
}

// The per-IP limit is 3 per 15 min, keyed per IPv6 /64: give every request its own /64, so only the rule under
// test decides.
let ipBlock = 0;
async function contactFresh(siteId: string, payload?: unknown) {
  const res = await app.request(`/api/sites/${siteId}/contact`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": `2001:db8:${(++ipBlock).toString(16)}::1` },
    body: JSON.stringify(payload ?? { name: "Sam", email: "sam@visitor.example", message: "Hello" }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; error?: string } };
}

test("a verified owner's form mails the site's address, with the visitor as Reply-To", async () => {
  const siteId = siteOf("verified");
  const r = await contactFresh(siteId);
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.to, [formAddress(siteId)]);
  assert.deepEqual([sent[0]!.reply_to].flat(), ["sam@visitor.example"]);
});

test("a lapsed or unknown owner's form sends nothing, answered exactly like a site with no form", async () => {
  const noForm = await contactFresh(siteOf("verified", { pages: [{ id: "p", slug: "home", title: "Home", sections: [] }] }));
  const lapsed = await contactFresh(siteOf("lapsed"));
  const unknown = await contactFresh(siteOf("none"));
  assert.equal(sent.length, 0);
  assert.equal(noForm.status, 404);
  assert.deepEqual(lapsed, noForm, "a lapsed owner must not be told apart from a site without a form");
  assert.deepEqual(unknown, noForm, "an owner with no Stripe record must not be told apart either");
});

test("the verdict is read at each send: lapsing stops the form, re-verifying restarts it", async () => {
  const siteId = siteOf("verified");
  const owner = (feeds.get(topicHex(shared.siteConfigTopic(siteId))) as { ownerAddress: string }).ownerAddress.toLowerCase();
  assert.equal((await contactFresh(siteId)).status, 200);
  setStripeAccount(owner, "acct_x", false);
  assert.equal((await contactFresh(siteId)).status, 404);
  setStripeAccount(owner, "acct_x", true);
  assert.equal((await contactFresh(siteId)).status, 200);
  assert.equal(sent.length, 2);
});

test("the form mails one plain address only", async () => {
  for (const emailTo of ["a@x.example, b@y.example", "Box <box@venue.example>", "<box@venue.example>", "box@venue.example,", "a@x.example;b@y.example", "no-at-sign", "bôx@venue.example", "box..1@venue.example", "", 42, null]) {
    const siteId = siteOf("verified", { pages: formPages(emailTo) });
    const r = await contactFresh(siteId);
    assert.equal(r.status, 404, `emailTo ${JSON.stringify(emailTo)}`);
  }
  assert.equal(sent.length, 0);
});

test("malformed client-written pages are refused, never a 500", async () => {
  for (const pages of [null, "x", [null], [{ sections: null }], [{ sections: [null, 7] }]]) {
    const r = await contactFresh(siteOf("verified", { pages }));
    assert.equal(r.status, 404, `pages ${JSON.stringify(pages)}`);
  }
  // A theme that is not an object still sends, under the siteId.
  const r = await contactFresh(siteOf("verified", { theme: "x" }));
  assert.equal(r.status, 200);
  assert.equal(sent.length, 1);
});

test("the visitor's address must be one plain address too (it becomes the Reply-To)", async () => {
  const siteId = siteOf("verified");
  for (const email of ["Sam <sam@visitor.example>", "<sam@visitor.example>", "sam@visitor.example,", "a@x.example,b@y.example", 7]) {
    const r = await contactFresh(siteId, { name: "Sam", email, message: "Hi" });
    assert.equal(r.status, 400, `email ${JSON.stringify(email)}`);
  }
  assert.equal(sent.length, 0);
});

test("one address takes at most CONTACT_RECIPIENT_LIMIT messages a day, however many visitors and sites", async () => {
  // Two sites (two owners) naming the same address, in another case: one allowance between them.
  const first = siteOf("verified", { pages: formPages("shared@target.example") });
  const second = siteOf("verified", { pages: formPages("Shared@Target.example") });
  const other = siteOf("verified");
  for (let i = 0; i < CONTACT_RECIPIENT_LIMIT; i++) {
    assert.equal((await contactFresh(i % 2 ? second : first)).status, 200, `send ${i + 1}`);
  }
  assert.equal((await contactFresh(first)).status, 429);
  assert.equal((await contactFresh(second)).status, 429, "a second site does not get a fresh allowance for the same address");
  assert.equal(sent.length, CONTACT_RECIPIENT_LIMIT);
  assert.equal((await contactFresh(other)).status, 200, "another address is not affected");
});

test("subaddress and Gmail-dot variants of one inbox share its allowance; delivery keeps the typed address", async () => {
  assert.equal(recipientCapKey("Box+Tickets@Venue.example"), "box@venue.example");
  assert.equal(recipientCapKey("b.o.x+1@googlemail.com"), "box@gmail.com");
  assert.equal(recipientCapKey("b.o.x@venue.example"), "b.o.x@venue.example", "dots matter outside Gmail");
  const variants = Array.from({ length: CONTACT_RECIPIENT_LIMIT + 1 }, (_, i) =>
    siteOf("verified", { pages: formPages(i % 2 ? `t.a.r.g.e.t+${i}@gmail.com` : `target+${i}@googlemail.com`) }));
  const statuses: number[] = [];
  for (const siteId of variants) statuses.push((await contactFresh(siteId)).status);
  assert.equal(statuses.filter((s) => s === 200).length, CONTACT_RECIPIENT_LIMIT);
  assert.equal(statuses.at(-1), 429);
  assert.deepEqual(sent[1]!.to, [`t.a.r.g.e.t+1@gmail.com`], "the cap key never rewrites the delivery address");
});

test("one owner's sites together take at most CONTACT_OWNER_LIMIT messages a day", async () => {
  const owner = Wallet.createRandom().address;
  const perSite = CONTACT_RECIPIENT_LIMIT - 1;
  const sitesOfOwner = Array.from({ length: Math.ceil((CONTACT_OWNER_LIMIT + 1) / perSite) }, () => siteOf("verified", {}, owner));
  let ok = 0;
  for (const siteId of sitesOfOwner) {
    for (let i = 0; i < perSite; i++) if ((await contactFresh(siteId)).status === 200) ok++;
  }
  assert.equal(ok, CONTACT_OWNER_LIMIT);
  assert.equal((await contactFresh(siteOf("verified"))).status, 200, "another owner is not affected");
});

test("parallel requests from one visitor cannot pass the per-visitor limit together", async () => {
  const siteId = siteOf("verified");
  const headers = { "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.200" };
  const body = JSON.stringify({ name: "Sam", email: "sam@visitor.example", message: "Hello" });
  const statuses = await Promise.all(
    Array.from({ length: 6 }, () => app.request(`/api/sites/${siteId}/contact`, { method: "POST", headers, body }).then((r) => r.status)),
  );
  assert.equal(statuses.filter((s) => s === 200).length, 3, `statuses ${statuses}`);
  assert.equal(sent.length, 3);
});

test("the address check takes only what the mail provider takes", () => {
  const takes: Array<[string, string]> = [
    ["hello@venue.example", "hello@venue.example"],
    [" Hello@Venue.Example ", "Hello@venue.example"],
    ["o'neil+tag@x.co.uk", "o'neil+tag@x.co.uk"],
    ["a@bücher.example", "a@xn--bcher-kva.example"],
    ["a@Straße.example", "a@xn--strae-oqa.example"],
  ];
  for (const [input, out] of takes) assert.equal(plainAddressOrNull(input), out, JSON.stringify(input));
  const refuses = [
    "sàm@x.example", "sa\u200bm@x.example", "sa\u0001m@x.example", "a..b@x.example", ".a@x.example", "a.@x.example",
    "a@x.example.", "a@x..example", "a@-x.example", "a@x_y.example", "a@1.2.3.4", "a@localhost", "a@[1.2.3.4]",
    "<a@x.example>", "a@b@x.example", "@x.example", `${"a".repeat(65)}@x.example`, `a@${"b".repeat(64)}.example`,
    // What the URL host parser would REPAIR into another address: refused, never rewritten.
    "a@x.example/b", "a@x.example?b", "a@x.example#b", "a@x.example\\b", "a@x.exa\nmple", "a@x.exa\tmple",
    "a@ex%41mple.example", "a@x.example/b@y.example", "a@x.example\uff0fb", "a@x.ex\uff05\uff14\uff11mple",
  ];
  for (const input of refuses) assert.equal(plainAddressOrNull(input), null, JSON.stringify(input));
});

test("a refused message does not use up the address's daily allowance", async () => {
  const siteId = siteOf("lapsed");
  for (let i = 0; i < CONTACT_RECIPIENT_LIMIT + 2; i++) await contactFresh(siteId);
  const owner = (feeds.get(topicHex(shared.siteConfigTopic(siteId))) as { ownerAddress: string }).ownerAddress.toLowerCase();
  setStripeAccount(owner, "acct_y", true);
  assert.equal((await contactFresh(siteId)).status, 200);
});

test("the per-visitor limit still holds", async () => {
  const siteId = siteOf("verified");
  const same = { "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.77" };
  const body = JSON.stringify({ name: "Sam", email: "sam@visitor.example", message: "Hello" });
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await app.request(`/api/sites/${siteId}/contact`, { method: "POST", headers: same, body })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429]);
});

test("a ticket email's Reply-To is the site's contact address only when it is one plain address", async () => {
  const good = siteOf("verified", { contact: { email: " hello@venue.example " } });
  assert.equal((await getSiteTheme(good))?.contactEmail, "hello@venue.example");
  for (const email of ["Venue <hello@venue.example>", "<hello@venue.example>", "hello@venue.example;", "a@x.example, b@y.example", "nope", 5, ["a@x.example"]]) {
    const theme = await getSiteTheme(siteOf("verified", { contact: { email } }));
    assert.ok(theme, "the theme itself still applies");
    assert.equal(theme.contactEmail, undefined, `contact.email ${JSON.stringify(email)}`);
  }
});
