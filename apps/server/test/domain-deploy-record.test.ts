/**
 * A custom domain shows only what this server's last deploy of that page produced (2026-12-28).
 *
 * Before, `POST /api/domains` stored the `contentHash` the request named and the domain served it: a site owner could
 * point their domain at any content the gateway serves, another organiser's pages included, and an event page's
 * domain never followed a re-publish. Binding also skipped the Stripe check websites need.
 *
 * MUTATION: let a request's hash through, drop any of the record checks (kind, id, owner), serve a record that is
 * not the domain's own, or drop the Stripe check, and a case goes red.
 */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import { enableFeature } from "./helpers/features.js";
import type { NameTarget } from "../src/lib/sub-ens/name-targets.js";

enableFeature("walletLoginAllowed");

const DEAD = "http://127.0.0.1:9";
const HOST = "test.woco.local";
process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
process.env.BEE_URL = DEAD;
process.env.PROXY_URL = "http://proxy.test";
process.env.ALLOWED_HOSTS = HOST;
process.env.EMAIL_HASH_SECRET = "test-secret-domain-record";
delete process.env.STRIPE_SECRET_KEY;

const OWNER = "0x" + "a1".repeat(20);
const STRANGER = "0x" + "b2".repeat(20);
const MANIFEST = "1f".repeat(32);
const BUILD = "2e".repeat(32);
const OTHER_BUILD = "3d".repeat(32);
const record = (over: Partial<NameTarget> = {}): NameTarget => ({
  kind: "site", id: "site-1", owner: OWNER, latestRef: BUILD, at: "2026-12-28T00:00:00Z", ...over,
});

let decideDomainContent: typeof import("../src/lib/domains/deploy-record.js").decideDomainContent;
let servedBuild: typeof import("../src/lib/domains/deploy-record.js").servedBuild;
let app: Hono;
let proxied: Hono;
let setStripeAccount: typeof import("../src/lib/stripe/accounts.js").setStripeAccount;
let SESSION_DOMAIN: typeof import("@woco/shared").SESSION_DOMAIN;
let SESSION_TYPES: typeof import("@woco/shared").SESSION_TYPES;
let SESSION_PURPOSE: typeof import("@woco/shared").SESSION_PURPOSE;
let SESSION_EXPIRY_MS: typeof import("@woco/shared").SESSION_EXPIRY_MS;

/** Accounts made before `before` runs, so the stored records can name them. */
const DEPLOYER = Wallet.createRandom();
const DEPLOYED_SITE = "site-deployed";
const DEPLOYED_MANIFEST = "4c".repeat(32);
const STRANGERS_MANIFEST = "5b".repeat(32);

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "woco-domain-record-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  const deployer = DEPLOYER.address.toLowerCase();
  writeFileSync(join(dir, ".data", "name-targets.json"), JSON.stringify({
    [DEPLOYED_MANIFEST]: { kind: "site", id: DEPLOYED_SITE, owner: deployer, latestRef: BUILD, at: "2026-12-28T00:00:00Z" },
    [STRANGERS_MANIFEST]: { kind: "site", id: DEPLOYED_SITE, owner: STRANGER, latestRef: OTHER_BUILD, at: "2026-12-28T00:00:00Z" },
  }));
  writeFileSync(join(dir, ".data", "domains.json"), JSON.stringify({
    v: 1,
    domains: [
      // Stored hash differs from the deploy record: the record must win.
      { hostname: "tickets.example.com", siteId: DEPLOYED_SITE, feedManifestHash: DEPLOYED_MANIFEST, contentHash: OTHER_BUILD,
        ownerAddress: deployer, verified: true, createdAt: "2026-12-28T00:00:00Z" },
      // Never deployed here: nothing to serve.
      { hostname: "old.example.com", siteId: "site-old", feedManifestHash: "", contentHash: OTHER_BUILD,
        ownerAddress: deployer, verified: true, createdAt: "2026-05-23T00:00:00Z" },
      // Its manifest's record is someone else's page.
      { hostname: "borrowed.example.com", siteId: "site-mine", feedManifestHash: STRANGERS_MANIFEST, contentHash: OTHER_BUILD,
        ownerAddress: deployer, verified: true, createdAt: "2026-12-28T00:00:00Z" },
      // An event page's domain, before a passkey removal gives the page a new feed.
      { hostname: "gig.example.com", eventId: "event-9", feedManifestHash: "7e".repeat(32), contentHash: OTHER_BUILD,
        ownerAddress: deployer, verified: true, createdAt: "2026-12-28T00:00:00Z" },
    ],
  }));
  ({ decideDomainContent, servedBuild } = await import("../src/lib/domains/deploy-record.js"));
  ({ setStripeAccount } = await import("../src/lib/stripe/accounts.js"));
  ({ SESSION_DOMAIN, SESSION_TYPES, SESSION_PURPOSE, SESSION_EXPIRY_MS } = await import("@woco/shared"));
  const { domains } = await import("../src/routes/domains.js");
  const { customDomainProxy } = await import("../src/middleware/custom-domain.js");
  app = new Hono();
  app.route("/api/domains", domains);
  proxied = new Hono();
  proxied.use("*", customDomainProxy);
  proxied.get("*", (c) => c.text("not a custom domain", 404));
});

// ── The decision ─────────────────────────────────────────────────────────────

test("a domain binds only to a page this account deployed here, and takes that deploy's build", () => {
  const only = (r: NameTarget | null) => () => r;
  const ok = decideDomainContent(MANIFEST, { kind: "site", id: "site-1" }, OWNER, only(record()));
  assert.deepEqual(ok, { ok: true, feedManifestHash: MANIFEST, contentHash: BUILD });
  // The caller's address arrives checksummed.
  const checksummed = "0x" + "A1".repeat(20);
  assert.equal(decideDomainContent(MANIFEST, { kind: "site", id: "site-1" }, checksummed, only(record())).ok, true);

  const refused = (why: string, d: ReturnType<typeof decideDomainContent>) => {
    assert.equal(d.ok, false, why);
    assert.equal(d.ok === false && d.code, "DEPLOY_RECORD_MISSING", why);
  };
  refused("never deployed", decideDomainContent(MANIFEST, { kind: "site", id: "site-1" }, OWNER, only(null)));
  refused("another account's deploy", decideDomainContent(MANIFEST, { kind: "site", id: "site-1" }, STRANGER, only(record())));
  refused("another site", decideDomainContent(MANIFEST, { kind: "site", id: "site-2" }, OWNER, only(record())));
  refused("an event page's record for a site", decideDomainContent(MANIFEST, { kind: "site", id: "site-1" }, OWNER, only(record({ kind: "event" }))));
  refused("no manifest", decideDomainContent(undefined, { kind: "site", id: "site-1" }, OWNER, only(record())));
  refused("not a hash", decideDomainContent("../etc", { kind: "site", id: "site-1" }, OWNER, only(record())));
});

test("an event page's domain follows each re-publish, because it reads the record, not what was stored", () => {
  let latest = BUILD;
  const lookup = () => record({ kind: "event", id: "event-1", latestRef: latest });
  const entry = { feedManifestHash: MANIFEST, eventId: "event-1", ownerAddress: OWNER };
  assert.equal(servedBuild(entry, lookup), BUILD);
  latest = OTHER_BUILD; // the organiser re-published
  assert.equal(servedBuild(entry, lookup), OTHER_BUILD);
});

test("a record that is not the domain's own page is never served", () => {
  const lookup = () => record();
  assert.equal(servedBuild({ feedManifestHash: MANIFEST, siteId: "site-1", ownerAddress: OWNER }, lookup), BUILD);
  assert.equal(servedBuild({ feedManifestHash: MANIFEST, siteId: "site-2", ownerAddress: OWNER }, lookup), null);
  assert.equal(servedBuild({ feedManifestHash: MANIFEST, siteId: "site-1", ownerAddress: STRANGER }, lookup), null);
  assert.equal(servedBuild({ feedManifestHash: MANIFEST, eventId: "site-1", ownerAddress: OWNER }, lookup), null);
  assert.equal(servedBuild({ feedManifestHash: "", siteId: "site-1", ownerAddress: OWNER }, lookup), null);
});

// ── The route ────────────────────────────────────────────────────────────────

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");

async function post(parent: Wallet, path: string, body: unknown) {
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST, parent: parent.address, session: session.address, purpose: SESSION_PURPOSE, nonce,
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`), clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await parent.signTypedData(
    SESSION_DOMAIN, SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1], message,
  );
  const text = JSON.stringify(body);
  const timestamp = String(Date.now());
  const reqNonce = randomUUID();
  const challenge = ["woco-session-v1", "POST", path, timestamp, reqNonce, sha256Hex(text)].join("\n");
  const resp = await app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig }), "utf-8").toString("base64"),
      "X-Session-Sig": await session.signMessage(challenge),
      "X-Session-Nonce": reqNonce,
      "X-Session-Timestamp": timestamp,
    },
    body: text,
  });
  return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
}

test("an unverified organiser cannot bind a domain, whatever it names", async () => {
  const fresh = Wallet.createRandom();
  const r = await post(fresh, "/api/domains", { hostname: "a.example.com", siteId: DEPLOYED_SITE, feedManifestHash: DEPLOYED_MANIFEST, contentHash: BUILD });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, "STRIPE_VERIFICATION_REQUIRED");
});

test("a verified organiser cannot bind a domain to a page they have not deployed here, or to someone else's deploy", async () => {
  const organiser = Wallet.createRandom();
  setStripeAccount(organiser.address.toLowerCase(), `acct_${randomUUID().slice(0, 8)}`, true);
  for (const [why, body] of [
    ["no deploy record", { hostname: "b.example.com", siteId: "site-never", feedManifestHash: "6a".repeat(32), contentHash: BUILD }],
    ["another account's deploy", { hostname: "c.example.com", siteId: DEPLOYED_SITE, feedManifestHash: DEPLOYED_MANIFEST, contentHash: BUILD }],
    ["a hash with no manifest", { hostname: "d.example.com", siteId: DEPLOYED_SITE, contentHash: BUILD }],
  ] as const) {
    const r = await post(organiser, "/api/domains", body);
    assert.equal(r.status, 409, why);
    assert.equal(r.json.code, "DEPLOY_RECORD_MISSING", why);
  }
});

test("the route registers the deploy record's build and never reads a hash from the request", () => {
  const src = readFileSync(new URL("../src/routes/domains.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /body\.contentHash/);
  assert.match(src, /registerDomain\(\s*plan\.primary,\s*target,\s*content\.feedManifestHash,\s*content\.contentHash,/);
  assert.match(src, /registerDomain\(plan\.partner, target, content\.feedManifestHash, content\.contentHash, parentAddress,/);
});

// ── Serving ──────────────────────────────────────────────────────────────────

async function visit(host: string): Promise<{ status: number; fetched: string | null }> {
  const real = globalThis.fetch;
  let fetched: string | null = null;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetched = String(input instanceof Request ? input.url : input);
    return new Response("site", { status: 200 });
  }) as typeof fetch;
  try {
    const resp = await proxied.request(`http://${host}/about?x=1`, { headers: { host } });
    return { status: resp.status, fetched };
  } finally {
    globalThis.fetch = real;
  }
}

test("a custom domain serves the last deploy's build, not the hash stored with the domain", async () => {
  const r = await visit("tickets.example.com");
  assert.equal(r.status, 200);
  assert.equal(r.fetched, `http://proxy.test/bzz/${BUILD}/about?x=1`);
});

test("the public resolve answer is the deploy record's build too", async () => {
  const ok = await app.request("/api/domains/resolve/tickets.example.com");
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { data: { contentHash: string } }).data.contentHash, BUILD);
  for (const host of ["old.example.com", "borrowed.example.com"]) {
    assert.equal((await app.request(`/api/domains/resolve/${host}`)).status, 404, host);
  }
});

test("an event page's re-deploy moves its domains to the page's new feed, and nothing else's", async () => {
  const { updateDomainsForEvent, getDomainByHostname } = await import("../src/lib/domains/service.js");
  const NEW_MANIFEST = "8f".repeat(32);
  await updateDomainsForEvent("event-9", BUILD, NEW_MANIFEST);
  assert.equal((await getDomainByHostname("gig.example.com"))?.feedManifestHash, NEW_MANIFEST);
  assert.equal((await getDomainByHostname("tickets.example.com"))?.feedManifestHash, DEPLOYED_MANIFEST);
});

test("both deploys move domains only once the build is recorded, so a domain is never left with nothing to show", () => {
  const sites = readFileSync(new URL("../src/routes/sites.ts", import.meta.url), "utf8");
  assert.match(sites, /if \(feedManifestHash && nameRecorded\) \{\s*updateDomainsForSite\(siteId, contentHash, feedManifestHash\)/);
  const site = readFileSync(new URL("../src/routes/site.ts", import.meta.url), "utf8");
  assert.match(site, /nameRecorded = recordNameTarget\(feedManifestHash, \{ kind: "event"[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(nameRecorded\) \{\s*updateDomainsForEvent\(eventId, contentHash, feedManifestHash\)/);
});

test("a domain whose page was never deployed here, or whose record is another page's, shows nothing", async () => {
  for (const host of ["old.example.com", "borrowed.example.com"]) {
    const r = await visit(host);
    assert.equal(r.status, 503, host);
    assert.equal(r.fetched, null, host);
  }
});
