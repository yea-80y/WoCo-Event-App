/**
 * The audience list must be able to reach every state it can leave — including
 * empty (#136).
 *
 * Two properties are asserted here, and they pull in opposite directions on
 * purpose:
 *
 *   1. CONTENT never refuses a write. Every list change re-uploads the WHOLE
 *      list, so an all-or-nothing format check turns one unmailable row into a
 *      permanent freeze on delete, rename and add alike.
 *   2. SHAPE still does. An array of at most the cap — that is the caller's
 *      contract, and relaxing it would let a malformed body through as an empty
 *      list, silently erasing an audience.
 *
 * The `/check` case is the live one: `claims.ts` admits a claim address on
 * `includes("@")` alone, so a buyer with `bob@localhost` used to 400 the whole
 * "Add from your events" scan before it could import anybody.
 */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
process.env.ALLOWED_HOSTS = HOST;
process.env.EMAIL_HASH_SECRET = "test-secret-list-lifecycle";

const MAX = 20_000;

let normalizeEmails: typeof import("../src/lib/marketing/emails.js").normalizeEmails;
let putList: typeof import("../src/lib/marketing/list-store.js").putList;
let hashEmail: typeof import("../src/lib/event/claim-service.js").hashEmail;
let suppressOrg: typeof import("../src/lib/marketing/suppression-store.js").suppressOrg;
let app: Hono;

let SESSION_DOMAIN: typeof import("@woco/shared").SESSION_DOMAIN;
let SESSION_TYPES: typeof import("@woco/shared").SESSION_TYPES;
let SESSION_PURPOSE: typeof import("@woco/shared").SESSION_PURPOSE;
let SESSION_EXPIRY_MS: typeof import("@woco/shared").SESSION_EXPIRY_MS;

before(async () => {
  // The stores write .data/ relative to cwd — never touch the real one.
  process.chdir(mkdtempSync(join(tmpdir(), "woco-list-lifecycle-test-")));
  ({ normalizeEmails } = await import("../src/lib/marketing/emails.js"));
  ({ putList } = await import("../src/lib/marketing/list-store.js"));
  ({ hashEmail } = await import("../src/lib/event/claim-service.js"));
  ({ suppressOrg } = await import("../src/lib/marketing/suppression-store.js"));
  ({ SESSION_DOMAIN, SESSION_TYPES, SESSION_PURPOSE, SESSION_EXPIRY_MS } = await import("@woco/shared"));

  const { marketing } = await import("../src/routes/marketing.js");
  app = new Hono();
  app.route("/api/marketing", marketing);
});

// ── The normaliser ──────────────────────────────────────────────────────────

test("an empty array is a state, not malformed input", () => {
  const out = normalizeEmails([], MAX);
  assert.deepEqual(out, { emails: [], unmailable: [], unmailableCount: 0, droppedCount: 0 });
});

test("shape and size are still refused", () => {
  assert.equal(normalizeEmails(undefined, MAX), null);
  assert.equal(normalizeEmails("a@b.com", MAX), null);
  assert.equal(normalizeEmails({ 0: "a@b.com", length: 1 }, MAX), null);
  assert.equal(normalizeEmails(new Array(MAX + 1).fill("a@b.com"), MAX), null);
  assert.notEqual(normalizeEmails(new Array(MAX).fill("a@b.com"), MAX), null);
});

test("one unmailable row keeps the rest — the freeze this replaces", () => {
  const out = normalizeEmails(["a@b.com", "bob@localhost", "c@d.com"], MAX);
  assert.ok(out);
  assert.deepEqual(out.emails, ["a@b.com", "bob@localhost", "c@d.com"]);
  assert.deepEqual(out.unmailable, ["bob@localhost"]);
  assert.equal(out.unmailableCount, 1);
});

test("addresses are trimmed and lowercased, duplicates preserved", () => {
  const out = normalizeEmails(["  Bob@Example.COM ", "bob@example.com"], MAX);
  assert.ok(out);
  // Deduping belongs to the caller, which hashes into a Set — collapsing here
  // would make the reported count disagree with what was sent.
  assert.deepEqual(out.emails, ["bob@example.com", "bob@example.com"]);
  assert.equal(out.unmailableCount, 0);
});

test("an address is at most 254 characters, and a huge one is refused at once", () => {
  const address = (length: number) => `${"a".repeat(length - 6)}@b.com`;
  assert.equal(normalizeEmails([address(254)], MAX)?.unmailableCount, 0);
  assert.equal(normalizeEmails([address(255)], MAX)?.unmailableCount, 1);
  // Any signed-in account can send this to /check; a tenth of it used to hold the server for half a minute.
  const from = performance.now();
  assert.equal(normalizeEmails([`a@${"a.".repeat(500_000)}@`], MAX)?.unmailableCount, 1);
  const ms = performance.now() - from;
  assert.ok(ms < 5000, `${ms.toFixed(0)} ms`);
});

test("a full list of the slowest addresses is checked quickly", () => {
  // Against ordinary addresses on the same machine, not a clock: trying every dot made this list hundreds of times slower.
  const time = (entry: string) => {
    const list = new Array<string>(MAX).fill(entry);
    const from = performance.now();
    const out = normalizeEmails(list, MAX);
    return { ms: performance.now() - from, unmailable: out?.unmailableCount };
  };
  const ordinary = `${"a".repeat(248)}@b.com`;
  time(ordinary); // the first run pays for compiling the pattern
  const good = time(ordinary);
  const bad = time(`xxxx@${".".repeat(248)}@`);
  assert.deepEqual([good.unmailable, bad.unmailable], [0, MAX]);
  assert.ok(bad.ms < 1000 + good.ms * 20, `${bad.ms.toFixed(0)} ms against ${good.ms.toFixed(0)} ms`);
});

test("which addresses can be mailed", () => {
  const bad = (entry: string) => normalizeEmails([entry], MAX)?.unmailableCount === 1;
  for (const ok of ["a@b.c", "a@b.c.d", "a@.b.c", "a@b..c", "a@..c", "a.b+c@d-e.co.uk"]) assert.ok(!bad(ok), ok);
  for (const no of ["", "a", "a@b", "a@b.", "a@.b", "a@..", "@b.c", "a@b@c.d", "a b@c.d", "a@b c.d"]) assert.ok(bad(no), no);
});

test("non-string entries are counted, never echoed", () => {
  const out = normalizeEmails(["a@b.com", 42, null, { email: "x@y.com" }], MAX);
  assert.ok(out);
  assert.deepEqual(out.emails, ["a@b.com"]);
  assert.equal(out.droppedCount, 3);
  assert.equal(out.unmailableCount, 0);
  assert.deepEqual(out.unmailable, []);
});

test("the unmailable sample is capped but the count is not", () => {
  const bad = Array.from({ length: 25 }, (_, i) => `bad-${i}`);
  const out = normalizeEmails(bad, MAX);
  assert.ok(out);
  assert.equal(out.unmailable.length, 10);
  assert.equal(out.unmailableCount, 25);
});

// ── The /check endpoint, end to end through requireAuth ─────────────────────

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");

async function mintDelegation() {
  const parent = Wallet.createRandom();
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST,
    parent: parent.address,
    session: session.address,
    purpose: SESSION_PURPOSE,
    nonce,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`),
    clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await parent.signTypedData(
    SESSION_DOMAIN,
    SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1],
    message,
  );
  return { parent, session, delegation: { message, parentSig } };
}

async function postAs(
  d: Awaited<ReturnType<typeof mintDelegation>>,
  path: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const text = JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const challenge = ["woco-session-v1", "POST", path, timestamp, nonce, sha256Hex(text)].join("\n");
  const resp = await app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": d.session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify(d.delegation), "utf-8").toString("base64"),
      "X-Session-Sig": await d.session.signMessage(challenge),
      "X-Session-Nonce": nonce,
      "X-Session-Timestamp": timestamp,
    },
    body: text,
  });
  return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
}

async function getAs(
  d: Awaited<ReturnType<typeof mintDelegation>>,
  path: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const challenge = ["woco-session-v1", "GET", path, timestamp, nonce, sha256Hex("")].join("\n");
  const resp = await app.request(path, {
    method: "GET",
    headers: {
      "X-Session-Address": d.session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify(d.delegation), "utf-8").toString("base64"),
      "X-Session-Sig": await d.session.signMessage(challenge),
      "X-Session-Nonce": nonce,
      "X-Session-Timestamp": timestamp,
    },
  });
  return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
}

test("/list/meta answers null for an organiser with no list", async () => {
  const d = await mintDelegation();
  const { status, json } = await getAs(d, "/api/marketing/list/meta");
  assert.equal(status, 200);
  assert.deepEqual(json, { ok: true, data: null });
});

test("/list/meta gives the size of the caller's own list, and nothing of the blob", async () => {
  const d = await mintDelegation();
  const other = await mintDelegation();
  const updatedAt = new Date().toISOString();
  putList(d.parent.address.toLowerCase(), {
    swarmRef: "11".repeat(32),
    count: 3,
    updatedAt,
    emailHashes: [hashEmail("a@example.com"), hashEmail("b@example.com"), hashEmail("c@example.com")],
  });

  const mine = await getAs(d, "/api/marketing/list/meta");
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.json, { ok: true, data: { count: 3, updatedAt } });

  const theirs = await getAs(other, "/api/marketing/list/meta");
  assert.deepEqual(theirs.json, { ok: true, data: null }, "one organiser's list must never answer for another");
});

test("/list/meta refuses an unsigned request", async () => {
  const resp = await app.request("/api/marketing/list/meta", { method: "GET" });
  assert.equal(resp.status, 401);
});

test("/check answers for the whole batch when one address is unmailable", async () => {
  const d = await mintDelegation();
  const org = d.parent.address.toLowerCase();

  putList(org, {
    swarmRef: "00".repeat(32),
    count: 1,
    updatedAt: new Date().toISOString(),
    emailHashes: [hashEmail("stored@example.com")],
  });
  suppressOrg(hashEmail("gone@example.com"), org, "unsub");

  const { status, json } = await postAs(d, "/api/marketing/check", {
    emails: ["stored@example.com", "bob@localhost", "gone@example.com"],
  });

  assert.equal(status, 200);
  const data = json.data as { suppressed: string[]; alreadyInList: string[] };
  assert.deepEqual(data.alreadyInList, ["stored@example.com"]);
  assert.deepEqual(data.suppressed, ["gone@example.com"]);
});

test("/check returns the basis per address: consent, soft opt-in, or neither - and only the caller's own", async () => {
  const d = await mintDelegation();
  const other = await mintDelegation();
  const org = d.parent.address.toLowerCase();
  const consent = await import("../src/lib/marketing/consent-store.js");
  const ts = new Date().toISOString();
  consent.recordConsent(hashEmail("yes@example.com"), org, { ts, source: "checkout", notice: "x", basis: "consent" });
  consent.recordConsent(hashEmail("old@example.com"), org, { ts, source: "checkout", notice: "x" }); // pre-basis = consent
  consent.recordConsent(hashEmail("soft@example.com"), org, { ts, source: "checkout", notice: "x", basis: "soft-opt-in" });

  const { status, json } = await postAs(d, "/api/marketing/check", {
    emails: ["yes@example.com", "old@example.com", "soft@example.com", "none@example.com"],
  });
  assert.equal(status, 200);
  const data = json.data as { consented: string[]; softOptIn: string[] };
  assert.deepEqual(data.consented.sort(), ["old@example.com", "yes@example.com"]);
  assert.deepEqual(data.softOptIn, ["soft@example.com"]);

  const theirs = await postAs(other, "/api/marketing/check", { emails: ["yes@example.com", "soft@example.com"] });
  const td = theirs.json.data as { consented: string[]; softOptIn: string[]; consentedAt: Record<string, string> };
  assert.deepEqual([td.consented, td.softOptIn], [[], []], "never another organiser's records");
  assert.deepEqual(td.consentedAt, {}, "nor when anyone agreed to them");
});

test("/check dates each consent, for consented addresses only (Fable sign-off 2026-10-14)", async () => {
  // The buyer sync re-adds a deleted contact only on an "Email me" ticked after the delete.
  const d = await mintDelegation();
  const org = d.parent.address.toLowerCase();
  const consent = await import("../src/lib/marketing/consent-store.js");
  consent.recordConsent(hashEmail("yes@example.com"), org, { ts: "2026-10-01T10:00:00.000Z", source: "checkout", notice: "x", basis: "consent" });
  consent.recordConsent(hashEmail("soft@example.com"), org, { ts: "2026-10-02T10:00:00.000Z", source: "checkout", notice: "x", basis: "soft-opt-in" });
  const { json } = await postAs(d, "/api/marketing/check", { emails: ["Yes@Example.com", "soft@example.com", "none@example.com"] });
  const data = json.data as { consentedAt: Record<string, string> };
  assert.deepEqual(data.consentedAt, { "yes@example.com": "2026-10-01T10:00:00.000Z" });
});

test("/check names each record's kept questions with its event, for the caller's own records only (owner 2026-10-15)", async () => {
  const d = await mintDelegation();
  const other = await mintDelegation();
  const org = d.parent.address.toLowerCase();
  const consent = await import("../src/lib/marketing/consent-store.js");
  const ts = new Date().toISOString();
  consent.recordConsent(hashEmail("yes@example.com"), org, { ts, source: "checkout", notice: "x", basis: "consent", eventId: "e1", keptFields: ["n", "t"] });
  consent.recordConsent(hashEmail("soft@example.com"), org, { ts, source: "checkout", notice: "x", basis: "soft-opt-in", eventId: "e2", keptFields: ["n"] });
  consent.recordConsent(hashEmail("bare@example.com"), org, { ts, source: "checkout", notice: "x", basis: "consent", eventId: "e1" });
  consent.recordConsent(hashEmail("odd@example.com"), org, { ts, source: "checkout", notice: "x", basis: "consent", eventId: "e1", keptFields: ["n", 7] as unknown as string[] });
  const emails = ["Yes@Example.com", "soft@example.com", "bare@example.com", "odd@example.com", "none@example.com"];
  const { json } = await postAs(d, "/api/marketing/check", { emails });
  assert.deepEqual((json.data as { keptFields: unknown }).keptFields, {
    "yes@example.com": { eventId: "e1", fieldIds: ["n", "t"] },
    "soft@example.com": { eventId: "e2", fieldIds: ["n"] },
    "odd@example.com": { eventId: "e1", fieldIds: ["n"] },
  });
  const theirs = await postAs(other, "/api/marketing/check", { emails });
  assert.deepEqual((theirs.json.data as { keptFields: unknown }).keptFields, {}, "never another organiser's records");
});

test("/check still refuses a body that is not an array", async () => {
  const d = await mintDelegation();
  const { status, json } = await postAs(d, "/api/marketing/check", { emails: "a@b.com" });
  assert.equal(status, 400);
  assert.match(String(json.error), /array of at most/);
});

test("/suppress refuses an empty array — there is no 'suppress nobody'", async () => {
  const d = await mintDelegation();
  const { status } = await postAs(d, "/api/marketing/suppress", { emails: [] });
  assert.equal(status, 400);
});

test("/suppress honours an unmailable address rather than refusing the call", async () => {
  const d = await mintDelegation();
  const { status, json } = await postAs(d, "/api/marketing/suppress", {
    emails: ["bob@localhost"],
  });
  assert.equal(status, 200);
  assert.deepEqual(json.data, { suppressed: 1 });
});

// ── The sealed list's shape (#642) ──────────────────────────────────────────

test("/list refuses the retired X25519 box shape", async () => {
  const d = await mintDelegation();
  const { status, json } = await postAs(d, "/api/marketing/list", {
    sealedList: { ephemeralPublicKey: "ab".repeat(32), iv: "00".repeat(12), ciphertext: "00".repeat(32) },
    emails: [],
  });
  assert.equal(status, 400);
  assert.match(String(json.error), /v2 sealed box/);
});

test("/list refuses a v2 box with anything riding beside it", async () => {
  // A store that takes "anything sealed" must never wave cleartext through next
  // to a valid box — the strict shape is the whole guarantee.
  const d = await mintDelegation();
  const box = { v: 2, enc: "ab".repeat(1120), ct: "cd".repeat(48) };
  for (const sealedList of [
    { ...box, contacts: ["ada@example.com"] },
    { ...box, enc: "ab".repeat(1119) },
    { ...box, v: 3 },
  ]) {
    const { status } = await postAs(d, "/api/marketing/list", { sealedList, emails: [] });
    assert.equal(status, 400);
  }
});

// ── Compare-and-swap for the automatic buyer add ────────────────────────────

test("/list with ifUpdatedAt refuses to replace a list saved since, and leaves it untouched", async () => {
  // The buyer sync merges onto the list it re-read. A delete saved in another tab
  // after that read must not be undone by the sync's write. (Remove-only bodies, so
  // the request reaches the check without a Stripe-verified organiser or Swarm.)
  const d = await mintDelegation();
  const org = d.parent.address.toLowerCase();
  const entry = { swarmRef: "22".repeat(32), count: 1, updatedAt: "2026-10-14T12:00:01.000Z", emailHashes: [hashEmail("a@example.com")] };
  putList(org, entry);
  const box = { v: 2, enc: "ab".repeat(1120), ct: "cd".repeat(48) };

  for (const ifUpdatedAt of ["2026-10-14T12:00:00.000Z", null]) {
    const { status, json } = await postAs(d, "/api/marketing/list", { sealedList: box, emails: ["a@example.com"], ifUpdatedAt });
    assert.equal(status, 409, String(ifUpdatedAt));
    assert.equal(json.code, "LIST_CHANGED");
  }
  const meta = await getAs(d, "/api/marketing/list/meta");
  assert.deepEqual(meta.json, { ok: true, data: { count: 1, updatedAt: entry.updatedAt } });

  const bad = await postAs(d, "/api/marketing/list", { sealedList: box, emails: [], ifUpdatedAt: 7 });
  assert.equal(bad.status, 400);
});
