/**
 * Connecting a custom domain end to end on the server: a root domain and its www go together, the www sends
 * visitors to the chosen address once that works, plain HTTP moves to HTTPS once live, the owner hears once when it
 * goes live, and disconnecting takes the www with it.
 *
 * A domain another account holds, or disconnected (its records may still point here), moves only with a TXT record
 * proving control of its DNS (proof.ts).
 *
 * MUTATION: pair nothing, take a partner from another account or another page, redirect before the primary is live,
 * skip the proof (or accept another account's, or forget who disconnected a domain),
 * redirect HTTP before a domain is live (or on a certificate challenge), email twice or for the www, let a stranger
 * run checks, leave the www behind on disconnect, or let a timed-out read wipe a live domain, and a case goes red.
 */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import { enableFeature } from "./helpers/features.js";
import type { DnsReader } from "../src/lib/domains/dns-check.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
process.env.BEE_URL = "http://127.0.0.1:9";
process.env.PROXY_URL = "http://proxy.test";
process.env.ALLOWED_HOSTS = HOST;
process.env.EMAIL_HASH_SECRET = "test-secret-domain-connect";
delete process.env.STRIPE_SECRET_KEY;

const ORGANISER = Wallet.createRandom();
const STRANGER = Wallet.createRandom();
const ORG = ORGANISER.address.toLowerCase();
const OTHER = "0x" + "c3".repeat(20);
const SITE = "site-a";
const OTHER_SITE = "site-b";
const MANIFEST = "4c".repeat(32);
const OTHER_MANIFEST = "5d".repeat(32);
const BUILD = "2e".repeat(32);
const AT = "2026-12-28T00:00:00Z";
const IP = "46.225.174.72"; // DNS_TARGET.ipv4 (service.ts)

let app: Hono;
let proxied: Hono;
let svc: typeof import("../src/lib/domains/service.js");
let dnsMap: Record<string, { cname?: string[]; a?: string[]; aaaa?: string[]; txt?: string[]; ns?: string[] }> = {};
// Pauses the next nameserver lookup of one zone (the provider lookup inside registerDomain) until opened.
let nsGate: { host: string; entered: () => void; wait: Promise<void> } | null = null;
function pauseNs(host: string) {
  let entered!: () => void;
  let open!: () => void;
  const inside = new Promise<void>((r) => { entered = r; });
  nsGate = { host, entered, wait: new Promise<void>((r) => { open = r; }) };
  return { inside, open };
}
let probeAnswer = (_h: string) => true;
let probeCalls: string[] = [];
const notices: string[] = [];
let SESSION_DOMAIN: typeof import("@woco/shared").SESSION_DOMAIN;
let SESSION_TYPES: typeof import("@woco/shared").SESSION_TYPES;
let SESSION_PURPOSE: typeof import("@woco/shared").SESSION_PURPOSE;
let SESSION_EXPIRY_MS: typeof import("@woco/shared").SESSION_EXPIRY_MS;

const reader: DnsReader = {
  cname: async (h) => dnsMap[h]?.cname ?? [],
  a: async (h) => dnsMap[h]?.a ?? [],
  aaaa: async (h) => dnsMap[h]?.aaaa ?? [],
  txt: async (h) => dnsMap[h]?.txt ?? [],
  ns: async (h) => {
    const gate = nsGate;
    if (gate && gate.host === h) {
      nsGate = null;
      gate.entered();
      await gate.wait;
    }
    return dnsMap[h]?.ns ?? [];
  },
};

const entry = (hostname: string, over: Record<string, unknown> = {}) => ({
  hostname, siteId: SITE, feedManifestHash: MANIFEST, contentHash: BUILD, ownerAddress: ORG,
  verified: false, createdAt: AT, ...over,
});

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "woco-domain-connect-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  writeFileSync(join(dir, ".data", "name-targets.json"), JSON.stringify({
    [MANIFEST]: { kind: "site", id: SITE, owner: ORG, latestRef: BUILD, at: AT },
    [OTHER_MANIFEST]: { kind: "site", id: OTHER_SITE, owner: ORG, latestRef: BUILD, at: AT },
  }));
  writeFileSync(join(dir, ".data", "domains.json"), JSON.stringify({
    v: 1,
    domains: [
      entry("live.test", { verified: true, live: true }),
      entry("www.live.test", { verified: true, live: true, redirectTo: "live.test" }),
      entry("wait.test"),
      entry("www.wait.test", { verified: true, live: true, redirectTo: "wait.test" }),
      // Another account's www, and another of this organiser's pages: never taken as a partner.
      entry("www.theirs.test", { ownerAddress: OTHER }),
      entry("www.mine.test", { siteId: OTHER_SITE, feedManifestHash: OTHER_MANIFEST }),
      entry("taken.test", { ownerAddress: OTHER }),
      entry("www.taken.test", { ownerAddress: OTHER, redirectTo: "taken.test" }),
      // Another account's root, for a www claimed by this organiser (a proof never flows up).
      entry("up.test", { ownerAddress: OTHER }),
      // Another account's entry naming this organiser's live domain as its primary.
      entry("cross.test", { verified: true, live: true }),
      entry("www.cross.test", { ownerAddress: OTHER, redirectTo: "cross.test" }),
      entry("shop.mixed.test", { ownerAddress: OTHER }),
      // A root and its www each naming the other (two connects at once): never a redirect loop.
      entry("loopa.test", { verified: true, live: true, redirectTo: "www.loopa.test" }),
      entry("www.loopa.test", { verified: true, live: true, redirectTo: "loopa.test" }),
      // Another account with the www as its address and the root redirecting to it.
      entry("www.casc.test", { ownerAddress: OTHER }),
      entry("casc.test", { ownerAddress: OTHER, redirectTo: "www.casc.test" }),
      // Another account holds only the www; nobody ever connected the root.
      entry("www.solo.test", { ownerAddress: OTHER }),
      // This organiser's, for the disconnect-ordering case.
      entry("rm.test"),
    ],
    released: [
      { hostname: "lastme.test", ownerAddress: ORG, releasedAt: AT },
      // Disconnected by another account (records may still point here), and by this organiser.
      { hostname: "gone.test", ownerAddress: OTHER, releasedAt: AT },
      { hostname: "www.gone.test", ownerAddress: OTHER, releasedAt: AT },
      { hostname: "www.half.test", ownerAddress: OTHER, releasedAt: AT },
      { hostname: "left.test", ownerAddress: ORG, releasedAt: AT },
      { hostname: "upgone.test", ownerAddress: OTHER, releasedAt: AT },
      // This organiser disconnected the root; another account holds a name under it.
      { hostname: "mixed.test", ownerAddress: ORG, releasedAt: AT },
    ],
  }));
  svc = await import("../src/lib/domains/service.js");
  svc.__setCheckDepsForTest({
    reader,
    probe: async (h) => { probeCalls.push(h); return probeAnswer(h); },
    now: () => new Date("2026-12-28T20:00:00Z"),
  });
  svc.setDomainLiveNotifier(async (e) => { notices.push(e.hostname); });
  const { setStripeAccount } = await import("../src/lib/stripe/accounts.js");
  setStripeAccount(ORG, "acct_connect1", true);
  ({ SESSION_DOMAIN, SESSION_TYPES, SESSION_PURPOSE, SESSION_EXPIRY_MS } = await import("@woco/shared"));
  // Site ownership is a Swarm read with its own tests (domain-site-ownership.test.ts).
  const { domains, __setSiteBindForTest } = await import("../src/routes/domains.js");
  __setSiteBindForTest(async () => ({ ok: true }));
  const { customDomainProxy } = await import("../src/middleware/custom-domain.js");
  app = new Hono();
  app.route("/api/domains", domains);
  proxied = new Hono();
  proxied.use("*", customDomainProxy);
  proxied.get("*", (c) => c.text("not a custom domain", 404));
});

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
  const parentSig = await parent.signTypedData(SESSION_DOMAIN, SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1], message);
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
  return { status: resp.status, json: (await resp.json()) as Record<string, any> };
}

async function visit(host: string, path = "/about?x=1", headers: Record<string, string> = {}) {
  const real = globalThis.fetch;
  let fetched: string | null = null;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetched = String(input instanceof Request ? input.url : input);
    return new Response("site", { status: 200 });
  }) as typeof fetch;
  try {
    const resp = await proxied.request(`http://${host}${path}`, { headers: { host, ...headers } });
    return { status: resp.status, location: resp.headers.get("location"), cache: resp.headers.get("cache-control"), fetched };
  } finally {
    globalThis.fetch = real;
  }
}

// ── Serving ──────────────────────────────────────────────────────────────────

test("the www sends visitors to the chosen address once that one is live, path and query kept", async () => {
  const r = await visit("www.live.test");
  assert.equal(r.status, 301);
  assert.equal(r.location, "https://live.test/about?x=1");
  assert.equal(r.cache, "max-age=3600", "an uncached 301 is kept by browsers for good");
});

test("a page's address with a slash on the end moves to the page; deeper paths and files are left alone", async () => {
  const r = await visit("live.test", "/whats-on/?x=1");
  assert.deepEqual([r.status, r.location], [301, "https://live.test/whats-on?x=1"]);
  for (const path of ["/", "/whats-on", "/a/b/", "//evil.test/", "/assets/x.js"]) assert.equal((await visit("live.test", path)).status, 200, path);
});

test("a root and its www naming each other show the page instead of looping", async () => {
  const r = await visit("loopa.test");
  assert.equal(r.status, 200);
  assert.equal(r.fetched, `http://proxy.test/bzz/${BUILD}/about?x=1`);
});

test("until the chosen address is live, its www shows the page itself", async () => {
  const r = await visit("www.wait.test");
  assert.equal(r.status, 200);
  assert.equal(r.fetched, `http://proxy.test/bzz/${BUILD}/about?x=1`);
});

test("plain HTTP moves to HTTPS once a domain is live - never before, never without the header, never a challenge", async () => {
  const live = await visit("live.test", "/about?x=1", { "x-forwarded-proto": "http" });
  assert.equal(live.status, 301);
  assert.equal(live.location, "https://live.test/about?x=1");
  assert.equal(live.cache, "max-age=3600");
  assert.equal((await visit("live.test", "/about", { "x-forwarded-proto": "https" })).status, 200);
  // Cloudflare "Flexible": the visitor is on HTTPS, Cloudflare reaches us over HTTP. A redirect would loop.
  const flexible = await visit("live.test", "/about", { "x-forwarded-proto": "http", "cf-visitor": '{"scheme":"https"}' });
  assert.equal(flexible.status, 200);
  const cfPlain = await visit("live.test", "/about", { "x-forwarded-proto": "http", "cf-visitor": '{"scheme":"http"}' });
  assert.equal(cfPlain.status, 301, "a visitor on plain HTTP through Cloudflare still moves to HTTPS");
  assert.equal((await visit("live.test", "/about")).status, 200, "no header: no redirect");
  assert.equal((await visit("wait.test", "/about", { "x-forwarded-proto": "http" })).status, 200, "not live yet");
  assert.equal((await visit("live.test", "/.well-known/acme-challenge/abc", { "x-forwarded-proto": "http" })).status, 200);
});

test("a name another account holds never sends visitors to this organiser's domain, nor shows its page", async () => {
  const r = await visit("www.cross.test");
  assert.equal(r.status, 503);
  assert.equal(r.fetched, null);
});

test("the live check's request is answered only with a token this process issued, for that host", async () => {
  const { issueProbeToken, PROBE_PATH } = await import("../src/lib/domains/serving-check.js");
  assert.equal((await visit("live.test", `${PROBE_PATH}not-a-token`)).status, 404);
  assert.equal((await visit("live.test", `${PROBE_PATH}${issueProbeToken("wait.test")}`)).status, 404, "another host's token");
  const ok = await visit("live.test", `${PROBE_PATH}${issueProbeToken("live.test")}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.fetched, null, "answered here, never from the page");
});

// ── Connecting ───────────────────────────────────────────────────────────────

test("connecting a root domain connects its www too, sending visitors to the root", async () => {
  const r = await post(ORGANISER, "/api/domains", { hostname: "https://MyBar.test/", siteId: SITE, feedManifestHash: MANIFEST });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.data.hostname, "mybar.test");
  assert.equal(r.json.data.partner.hostname, "www.mybar.test");
  assert.equal(r.json.data.partner.redirectTo, "mybar.test");
  assert.deepEqual(r.json.data.dns, { ipv4: IP, cnameTarget: "sites.woco-net.com" });
  assert.equal((await svc.getDomainByHostname("www.mybar.test"))?.redirectTo, "mybar.test");
});

test("a subdomain connects alone", async () => {
  const r = await post(ORGANISER, "/api/domains", { hostname: "tickets.mybar.test", siteId: SITE, feedManifestHash: MANIFEST });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.partner, null);
});

test("a www is never taken from another of the organiser's pages", async () => {
  const mine = await post(ORGANISER, "/api/domains", { hostname: "mine.test", siteId: SITE, feedManifestHash: MANIFEST });
  assert.equal(mine.status, 200);
  assert.equal(mine.json.data.partner, null);
  assert.equal((await svc.getDomainByHostname("www.mine.test"))?.siteId, OTHER_SITE);
  assert.equal((await svc.getDomainByHostname("www.mine.test"))?.redirectTo, undefined);
});

const connect = (hostname: string) => post(ORGANISER, "/api/domains", { hostname, siteId: SITE, feedManifestHash: MANIFEST });

test("a domain another account holds moves only with a TXT record proving this account controls its DNS", async () => {
  dnsMap = {};
  const refused = await connect("taken.test");
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, "DOMAIN_PROOF_REQUIRED");
  assert.match(refused.json.error, /connected to another WoCo account/);
  const proof = refused.json.data.proof;
  assert.equal(proof.hostname, "_woco-verify.taken.test");
  assert.equal(proof.type, "TXT");
  assert.equal(proof.name, "_woco-verify");
  assert.match(proof.value, /^woco-verify=[0-9a-f]{32}$/);
  // The same value until it is used or expires, so a record already added keeps working.
  assert.equal((await connect("taken.test")).json.data.proof.value, proof.value);
  // Another value (another claim's, or a guess) is no proof.
  dnsMap = { "_woco-verify.taken.test": { txt: ["woco-verify=" + "0".repeat(32)] } };
  assert.equal((await connect("taken.test")).status, 409);
  assert.equal((await svc.getDomainByHostname("taken.test"))?.ownerAddress, OTHER);

  dnsMap = { "_woco-verify.taken.test": { txt: ["v=spf1 -all", proof.value] } };
  const moved = await connect("taken.test");
  assert.equal(moved.status, 200);
  assert.equal((await svc.getDomainByHostname("taken.test"))?.ownerAddress, ORG);
  // The root's DNS holds its www: the other account's www comes along, sending visitors here.
  assert.equal(moved.json.data.partner?.hostname, "www.taken.test");
  assert.equal((await svc.getDomainByHostname("www.taken.test"))?.ownerAddress, ORG);
  // ...and the account it left now needs the proof to take it back.
  assert.equal(await svc.claimNeed("taken.test", OTHER), "proof");

  // Used once: if the domain changes hands again, the record left in the zone proves nothing.
  await svc.releaseFromOtherAccount("taken.test", OTHER);
  await svc.registerDomain("taken.test", { siteId: "their-site" }, MANIFEST, BUILD, OTHER);
  const again = await connect("taken.test");
  assert.equal(again.status, 409, "the old record is still in DNS, but its claim is spent");
  assert.notEqual(again.json.data.proof.value, proof.value);
});

test("the holder connecting its own name again never spends another account's claim; a change of hands does", async () => {
  dnsMap = {};
  assert.equal((await connect("keep.test")).status, 200);
  const claim = await svc.proofRecordFor("keep.test", OTHER);
  dnsMap = { "_woco-verify.keep.test": { txt: [claim.value] } };
  assert.equal(await svc.hasDomainProof("keep.test", OTHER), true);
  // Again, and moved to another page: the claim stands (re-posting cannot block the domain's owner).
  assert.equal((await connect("keep.test")).status, 200);
  assert.equal((await post(ORGANISER, "/api/domains", { hostname: "keep.test", siteId: OTHER_SITE, feedManifestHash: OTHER_MANIFEST })).status, 200);
  assert.equal(await svc.hasDomainProof("keep.test", OTHER), true);
  // Disconnected and reconnected by its last holder: still stands.
  assert.equal(await svc.removeDomain("keep.test", ORG), true);
  assert.equal((await connect("keep.test")).status, 200);
  assert.equal(await svc.hasDomainProof("keep.test", OTHER), true);
  // Changing hands spends it.
  await svc.releaseFromOtherAccount("keep.test", OTHER);
  await svc.registerDomain("keep.test", { siteId: "their-site" }, MANIFEST, BUILD, OTHER);
  assert.equal(await svc.hasDomainProof("keep.test", OTHER), false);
  // And a register that loses to another account's hold is a plain "taken", never a silent overwrite.
  await assert.rejects(svc.registerDomain("keep.test", { siteId: SITE }, MANIFEST, BUILD, ORG), { name: "DomainTakenError" });
});

test("an account's open claims are bounded: the oldest make room", async () => {
  const base = Date.parse("2026-12-28T12:00:00Z");
  const values: string[] = [];
  for (let i = 0; i < svc.MAX_OPEN_CLAIMS + 5; i++) {
    values.push((await svc.proofRecordFor(`c${i}.cap${i}.test`, STRANGER.address, base + i * 1000)).value);
  }
  const at = base + 60_000;
  dnsMap = { "_woco-verify.c0.cap0.test": { txt: [values[0]] }, [`_woco-verify.c${values.length - 1}.cap${values.length - 1}.test`]: { txt: [values[values.length - 1]] } };
  assert.equal(await svc.hasDomainProof("c0.cap0.test", STRANGER.address, at), false, "the oldest went");
  assert.equal(await svc.hasDomainProof(`c${values.length - 1}.cap${values.length - 1}.test`, STRANGER.address, at), true);
});

test("a check that finishes after its domain was disconnected records nothing and emails nobody", async () => {
  dnsMap = { "race.test": { a: [IP] } };
  assert.equal((await connect("race.test")).status, 200);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  svc.__setCheckDepsForTest({ reader, probe: async () => { await gate; return true; }, now: () => new Date("2026-12-28T20:00:00Z") });
  try {
    const running = svc.runDomainCheck("race.test", { force: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await svc.removeDomain("race.test", ORG), true);
    release();
    assert.equal(await running, null);
    assert.ok(!notices.includes("race.test"));
    assert.equal(await svc.getDomainByHostname("race.test"), null);
  } finally {
    svc.__setCheckDepsForTest({ reader, probe: async (h) => { probeCalls.push(h); return probeAnswer(h); }, now: () => new Date("2026-12-28T20:00:00Z") });
  }
});

test("a www proven from another account that had it as its address takes its root out too, never to the prover", async () => {
  dnsMap = {};
  const refused = await connect("www.casc.test");
  assert.equal(refused.status, 409);
  dnsMap = { "_woco-verify.www.casc.test": { txt: [refused.json.data.proof.value] } };
  const proven = await connect("www.casc.test");
  assert.equal(proven.status, 200);
  assert.equal(proven.json.data.partner, null);
  assert.equal(await svc.getDomainByHostname("casc.test"), null, "it would redirect to a name its account lost");
  assert.equal(await svc.claimNeed("casc.test", ORG), "proof");
  assert.equal(await svc.claimNeed("casc.test", OTHER), "free", "its last holder can reconnect it");
});

test("a www proven from another account connects the www alone: the proof never pairs the root above it", async () => {
  dnsMap = {};
  const refused = await connect("www.solo.test");
  assert.equal(refused.status, 409);
  dnsMap = { "_woco-verify.www.solo.test": { txt: [refused.json.data.proof.value] } };
  const proven = await connect("www.solo.test");
  assert.equal(proven.status, 200);
  assert.equal(proven.json.data.partner, null);
  assert.equal(await svc.getDomainByHostname("solo.test"), null);
});

test("a connect's verdict still holds when its write lands: another account's connect and disconnect wait their turn", async () => {
  // This organiser held lastme.test last, so its connect is free; another account can prove the name.
  const claim = await svc.proofRecordFor("lastme.test", OTHER);
  dnsMap = { "_woco-verify.lastme.test": { txt: [claim.value] } };
  const { inside, open } = pauseNs("lastme.test");
  const mine = connect("lastme.test");
  await inside; // paused inside registerDomain, after the "free" verdict
  const theirs = svc.withDomainLock("lastme.test", async () => {
    assert.equal(await svc.hasDomainProof("lastme.test", OTHER), true);
    await svc.releaseFromOtherAccount("lastme.test", OTHER);
    await svc.registerDomain("lastme.test", { siteId: "their-site" }, MANIFEST, BUILD, OTHER);
    await svc.removeDomain("lastme.test", OTHER);
  });
  await Promise.race([theirs, new Promise((r) => setTimeout(r, 150))]);
  open();
  assert.equal((await mine).status, 200);
  await theirs;
  // In order: this organiser connected it, then the other account proved it, took it and let it go.
  assert.equal(await svc.getDomainByHostname("lastme.test"), null);
  assert.equal(await svc.getDomainByHostname("www.lastme.test"), null);
  assert.equal(await svc.claimNeed("lastme.test", ORG), "proof");
});

test("a disconnect waits for a connect of the same domain already under way, and lands after it", async () => {
  dnsMap = {};
  const { inside, open } = pauseNs("rm.test");
  const connecting = connect("rm.test");
  await inside;
  const removing = post(ORGANISER, "/api/domains/remove", { hostname: "rm.test" });
  await Promise.race([removing, new Promise((r) => setTimeout(r, 150))]);
  open();
  assert.equal((await connecting).status, 200);
  assert.equal((await removing).status, 200);
  assert.equal(await svc.getDomainByHostname("rm.test"), null);
});

test("ownership changes under one domain run one at a time, other domains alongside", async () => {
  const order: string[] = [];
  let openFirst!: () => void;
  const first = svc.withDomainLock("a.lock.test", async () => { await new Promise<void>((r) => { openFirst = r; }); order.push("first"); });
  const second = svc.withDomainLock("www.lock.test", async () => { order.push("second"); });
  const elsewhere = svc.withDomainLock("other-lock.test", async () => { order.push("elsewhere"); });
  await elsewhere;
  assert.deepEqual(order, ["elsewhere"]);
  openFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["elsewhere", "first", "second"]);
  // A failed step releases the lock, also to a caller already waiting behind it.
  let openFailing!: () => void;
  const failing = svc.withDomainLock("lock.test", async () => {
    await new Promise<void>((r) => { openFailing = r; });
    throw new Error("boom");
  });
  const waiting = svc.withDomainLock("lock.test", async () => "after");
  await new Promise((r) => setTimeout(r, 10));
  openFailing();
  await assert.rejects(failing, /boom/);
  assert.equal(await Promise.race([waiting, new Promise((r) => setTimeout(() => r("stuck"), 500))]), "after");
});

test("an expired claim proves nothing, and the next ask gives a fresh value", async () => {
  const first = await svc.proofRecordFor("expiry.test", ORG, Date.parse("2026-12-01T00:00:00Z"));
  dnsMap = { "_woco-verify.expiry.test": { txt: [first.value] } };
  assert.equal(await svc.hasDomainProof("expiry.test", ORG, Date.parse("2026-12-07T23:00:00Z")), true);
  assert.equal(await svc.hasDomainProof("expiry.test", ORG, Date.parse("2026-12-08T01:00:00Z")), false);
  assert.equal(await svc.hasDomainProof("expiry.test", OTHER, Date.parse("2026-12-02T00:00:00Z")), false, "another account's claim");
  const later = await svc.proofRecordFor("expiry.test", ORG, Date.parse("2026-12-09T00:00:00Z"));
  assert.notEqual(later.value, first.value);
});

test("a domain another account disconnected needs the proof too (its records may still point here); our own does not", async () => {
  dnsMap = {};
  const gone = await connect("gone.test");
  assert.equal(gone.status, 409);
  assert.equal(gone.json.code, "DOMAIN_PROOF_REQUIRED");
  assert.match(gone.json.error, /was connected to another WoCo account before/);
  assert.equal(await svc.getDomainByHostname("gone.test"), null);

  dnsMap = { "_woco-verify.gone.test": { txt: [gone.json.data.proof.value] } };
  const proven = await connect("gone.test");
  assert.equal(proven.status, 200);
  assert.equal(proven.json.data.partner?.hostname, "www.gone.test");
  assert.equal(await svc.claimNeed("gone.test", ORG), "free");

  dnsMap = {};
  assert.equal((await connect("left.test")).status, 200);
});

test("the exact name decides first: a name this organiser holds or last held is theirs, whoever uses names under it", async () => {
  dnsMap = {};
  const held = await connect("cross.test");
  assert.equal(held.status, 200, "held by this organiser, another account holds its www");
  assert.equal(held.json.data.partner, null);
  assert.equal((await connect("mixed.test")).status, 200, "last held by this organiser");
  assert.equal(await svc.claimNeed("mixed.test", OTHER), "proof");
});

test("any name under a domain another account uses (or left a name in) needs the proof", async () => {
  dnsMap = {};
  for (const hostname of ["theirs.test", "shop.theirs.test", "half.test", "shop.taken.test"]) {
    const r = await connect(hostname);
    assert.equal(r.status, 409, hostname);
    assert.equal(r.json.code, "DOMAIN_PROOF_REQUIRED", hostname);
    assert.match(r.json.error, /Another WoCo account uses a name on this domain/, hostname);
  }
  assert.equal((await svc.getDomainByHostname("www.theirs.test"))?.ownerAddress, OTHER);
  assert.equal(await svc.claimNeed("fresh.test", ORG), "free");
});

test("a www's proof never moves its root: a proof flows down, not up", async () => {
  dnsMap = {};
  const refused = await connect("www.up.test");
  assert.equal(refused.status, 409);
  dnsMap = { "_woco-verify.www.up.test": { txt: [refused.json.data.proof.value] } };
  const www = await connect("www.up.test");
  assert.equal(www.status, 200);
  assert.equal(www.json.data.partner, null);
  assert.equal((await svc.getDomainByHostname("up.test"))?.ownerAddress, OTHER);

  // Nor a root another account disconnected.
  dnsMap = {};
  const refusedGone = await connect("www.upgone.test");
  assert.equal(refusedGone.status, 409);
  dnsMap = { "_woco-verify.www.upgone.test": { txt: [refusedGone.json.data.proof.value] } };
  const wwwGone = await connect("www.upgone.test");
  assert.equal(wwwGone.status, 200);
  assert.equal(wwwGone.json.data.partner, null);
  assert.equal(await svc.getDomainByHostname("upgone.test"), null);
});

test("ours and reserved names are refused", async () => {
  const ours = await post(ORGANISER, "/api/domains", { hostname: "sites.woco-net.com", siteId: SITE, feedManifestHash: MANIFEST });
  assert.equal(ours.status, 400);
});

// ── Checking ─────────────────────────────────────────────────────────────────

test("a check records what it found; the owner hears once, when it first goes live, never for the www", async () => {
  dnsMap = { "mybar.test": { a: [IP] }, "www.mybar.test": { cname: ["sites.woco-net.com"] } };
  probeAnswer = () => false;
  const securing = await post(ORGANISER, "/api/domains/verify", { hostname: "mybar.test" });
  assert.equal(securing.status, 200);
  assert.equal(securing.json.data.problem, "securing");
  assert.equal(securing.json.data.live, false);
  assert.deepEqual(notices, []);

  probeAnswer = () => true;
  await svc.runDomainCheck("mybar.test", { force: true });
  await svc.runDomainCheck("www.mybar.test", { force: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(notices, ["mybar.test"]);
  const stored = await svc.getDomainByHostname("mybar.test");
  assert.equal(stored?.live, true);
  assert.equal(stored?.liveAt, "2026-12-28T20:00:00.000Z");
  await svc.runDomainCheck("mybar.test", { force: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(notices, ["mybar.test"], "once");
});

test("the builder's check answers for the www too", async () => {
  const r = await post(ORGANISER, "/api/domains/verify", { hostname: "mybar.test" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.data.partners.map((p: { hostname: string; live: boolean }) => [p.hostname, p.live]), [["www.mybar.test", true]]);
});

test("repeated checks within the window are one check", async () => {
  dnsMap = { "tickets.mybar.test": { cname: ["sites.woco-net.com"] } };
  probeCalls = [];
  await svc.runDomainCheck("tickets.mybar.test");
  await svc.runDomainCheck("tickets.mybar.test");
  await svc.runDomainCheck("tickets.mybar.test");
  assert.deepEqual(probeCalls, ["tickets.mybar.test"]);
});

test("a domain pointed away stops reading live; a timed-out read changes nothing", async () => {
  const realReader = { ...reader };
  dnsMap = { "mybar.test": { a: ["198.51.100.1"] } };
  const away = await svc.runDomainCheck("mybar.test", { force: true });
  assert.equal(away?.live, false);
  assert.equal(away?.problem, "points-elsewhere");
  dnsMap = { "mybar.test": { a: [IP] } };
  probeAnswer = () => true;
  await svc.runDomainCheck("mybar.test", { force: true });
  svc.__setCheckDepsForTest({
    reader: { ...realReader, cname: async () => { throw Object.assign(new Error("t"), { code: "ETIMEOUT" }); } },
    probe: async () => true,
    now: () => new Date(),
  });
  const timedOut = await svc.runDomainCheck("mybar.test", { force: true });
  assert.equal(timedOut?.unreadable, true);
  assert.equal((await svc.getDomainByHostname("mybar.test"))?.live, true);
  svc.__setCheckDepsForTest({ reader, probe: async (h) => { probeCalls.push(h); return probeAnswer(h); }, now: () => new Date("2026-12-28T20:00:00Z") });
});

test("only the owner can run checks on a domain", async () => {
  const r = await post(STRANGER, "/api/domains/verify", { hostname: "mybar.test" });
  assert.equal(r.status, 404);
});

test("the poller checks every active domain, live ones too", async () => {
  const { pollDomainsOnce } = await import("../src/lib/domains/poller.js");
  dnsMap = { "live.test": { a: [IP] } };
  probeAnswer = () => true;
  const before = (await svc.getDomainByHostname("live.test"))?.checkedAt;
  assert.equal(before, undefined);
  await pollDomainsOnce();
  assert.equal((await svc.getDomainByHostname("live.test"))?.checkedAt, "2026-12-28T20:00:00.000Z");
  assert.equal((await svc.getDomainByHostname("wait.test"))?.problem, "no-record");
});

// ── Disconnecting ────────────────────────────────────────────────────────────

test("disconnecting a domain takes its www with it, and nothing else", async () => {
  const r = await post(ORGANISER, "/api/domains/remove", { hostname: "mybar.test" });
  assert.equal(r.status, 200);
  assert.equal(await svc.getDomainByHostname("mybar.test"), null);
  assert.equal(await svc.getDomainByHostname("www.mybar.test"), null);
  assert.ok(await svc.getDomainByHostname("tickets.mybar.test"));
  assert.ok(await svc.getDomainByHostname("www.theirs.test"));
  // Its records may still point here: another account now has to prove control to connect either name.
  assert.equal(await svc.claimNeed("mybar.test", OTHER), "proof");
  assert.equal(await svc.claimNeed("www.mybar.test", OTHER), "proof");
  assert.equal(await svc.claimNeed("mybar.test", ORG), "free");
  assert.equal(await svc.claimNeed("never-connected.test", OTHER), "free");
});

test("a disconnect without a hostname string is a 400", async () => {
  assert.equal((await post(ORGANISER, "/api/domains/remove", { hostname: 5 })).status, 400);
});

test("disconnecting never removes another account's name that points at the domain", async () => {
  const r = await post(ORGANISER, "/api/domains/remove", { hostname: "cross.test" });
  assert.equal(r.status, 200);
  assert.equal(await svc.getDomainByHostname("cross.test"), null);
  assert.equal((await svc.getDomainByHostname("www.cross.test"))?.ownerAddress, OTHER);
  // Remembered as this organiser's: even the account holding its www must prove control to take it.
  assert.equal(await svc.claimNeed("cross.test", OTHER), "proof");
});
