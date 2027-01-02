/**
 * The organiser's resale setting, written: at create and when editing. What is stored is what the one reader makes of it,
 * and nobody is told resale is on for an event where it can never open.
 *
 * Runs the real routes against a fake bee.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Wallet } from "ethers";
import { FEATURES, buildEditionTree, signManifestV2, type EditionV1Body, type EventFeed, type ManifestV2Body } from "@woco/shared";
import { enableFeature } from "./helpers/features.js";
import { startFakeBee, type FakeBee } from "./helpers/fake-bee.js";
import { signedRequest } from "./helpers/signed-request.js";

enableFeature("walletLoginAllowed");
const HOST = "test.woco.local", ORG = Wallet.createRandom() as unknown as Wallet;
const flag = (on: boolean) => { (FEATURES as Record<string, boolean>).resaleAllowed = on; };

let bee: FakeBee;
let app: Hono;
let dir: string;
let stops: typeof import("../src/lib/resale/stops.js");
let service: typeof import("../src/lib/event/service.js");

before(async () => {
  bee = await startFakeBee();
  Object.assign(process.env, {
    BEE_URL: bee.url, PROXY_URL: "http://127.0.0.1:9", UPLOAD_SECRET: "test-upload-secret", POSTAGE_BATCH_ID: "aa".repeat(32),
    ETHERNA_GATEWAY_URL: "http://127.0.0.1:9", ETHERNA_TOKEN_ENDPOINT: "http://127.0.0.1:9/token",
    ALLOWED_HOSTS: HOST, EMAIL_HASH_SECRET: "test-secret-resale-setting", FEED_PRIVATE_KEY: Wallet.createRandom().privateKey,
  });
  delete process.env.STRIPE_SECRET_KEY;
  dir = mkdtempSync(join(tmpdir(), "woco-resale-setting-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  stops = await import("../src/lib/resale/stops.js");
  service = await import("../src/lib/event/service.js");
  const { events } = await import("../src/routes/events.js");
  app = new Hono();
  app.route("/api/events", events);
  flag(true);
});
after(() => bee.close());

const GEO = { lat: 52.2, lng: -0.9 }, ON = { stopsMinutesAfterStart: -60 }, EARLY = { stopsMinutesAfterStart: 120, beforeSoldOut: true as const };
const BAD = [true, "on", {}, { stopsMinutesAfterStart: "-60" }, { stopsMinutesAfterStart: -10_081 }, { beforeSoldOut: true }];

/** A platform-written event: the one basis a test can write without a client signer. */
async function live(resale?: unknown): Promise<string> {
  const { writeFeedPage, encodeJsonFeed } = await import("../src/lib/swarm/feeds.js");
  const { topicEvent } = await import("../src/lib/swarm/topics.js");
  const eventId = randomUUID();
  await writeFeedPage(topicEvent(eventId), encodeJsonFeed({
    eventId, title: "Night", description: "", startDate: "2099-01-01T19:00:00.000Z", endDate: "2099-01-02T00:00:00.000Z", location: "The Venue", geo: GEO,
    creatorAddress: ORG.address.toLowerCase(), series: [], createdAt: new Date().toISOString(), ...(resale !== undefined ? { resale } : {}),
  }));
  return eventId;
}
async function edit(eventId: string, body: unknown): Promise<{ status: number; error?: string; feed?: EventFeed }> {
  const r = await signedRequest(app, HOST, ORG, "POST", `/api/events/${eventId}/update-meta`, body);
  const j = (await r.json()) as { error?: string; data?: { eventFeed?: EventFeed } };
  return { status: r.status, error: j.error, feed: j.data?.eventFeed };
}
const create = async (resale: unknown) => {
  // Stops at the next check, a seriesId that is no id, with nothing written.
  const event = { title: "Night", startDate: "2099-01-01T19:00:00.000Z", endDate: "2099-01-02T00:00:00.000Z", description: "", location: "The Venue", geo: GEO, ...(resale !== undefined ? { resale } : {}) };
  const r = await signedRequest(app, HOST, ORG, "POST", "/api/events", { event, series: [{ seriesId: "BAD" }], image: "data:image/png;base64,AAAA" });
  return ((await r.json()) as { error: string }).error;
};

test("create: which waves are one ticket is a short id, or not said", async () => {
  const say = async (tierId: unknown) => {
    const event = { title: "Night", startDate: "2099-01-01T19:00:00.000Z", endDate: "2099-01-02T00:00:00.000Z", description: "", location: "The Venue", geo: GEO };
    const r = await signedRequest(app, HOST, ORG, "POST", "/api/events", { event, series: [{ seriesId: "series-0001", totalSupply: 1, tierId }], image: "data:image/png;base64,AAAA" });
    return ((await r.json()) as { error: string }).error;
  };
  for (const v of ["", "a b", "x".repeat(65), 7, null, {}]) assert.match(await say(v), /tierId must be/, JSON.stringify(v));
  for (const v of [undefined, randomUUID(), "t_1"]) assert.match(await say(v), /missing signedManifest/, JSON.stringify(v));

  const issuer = Wallet.createRandom(), key = Uint8Array.from(Buffer.from(issuer.privateKey.slice(2), "hex")), seriesId = "series-0001", tierId = randomUUID();
  const bodies = [1, 2].map((edition): EditionV1Body => ({ format: "woco.edition.v1", seriesId, edition, metadata: { name: "GA" }, issuer: issuer.address.toLowerCase() as `0x${string}` }));
  const body = { format: "woco.manifest.v2", totalSupply: 2, issuer: issuer.address.toLowerCase(), encoding: "cbor-v1", treeScheme: "oz-simple-v1", metadataRoot: buildEditionTree(bodies).root } as ManifestV2Body;
  const feed = await service.createEventV2({
    eventId: randomUUID(), title: "Night", description: "", startDate: "2099-01-01T19:00:00.000Z", endDate: "2099-01-02T00:00:00.000Z", location: "The Venue", geo: GEO,
    creatorAddress: ORG.address.toLowerCase() as `0x${string}`, imageData: new Uint8Array([1, 2, 3]), skipAutoList: true, gatewayUrl: "https://gateway.woco-net.com",
    series: [{ seriesId, name: "GA", description: "", totalSupply: 2, signedManifest: signManifestV2(body, key), editionBodies: bodies, tierId }],
  });
  assert.equal(feed.series[0]!.tierId, tierId, "kept on the event");
});

test("create: a setting that says nothing usable is refused, and none at all while resale is off for WoCo", async () => {
  for (const v of [...BAD, null]) assert.match(await create(v), /^resale must say when it stops/, JSON.stringify(v));
  for (const v of [undefined, ON, EARLY]) assert.match(await create(v), /^Each seriesId must be/, JSON.stringify(v));
  flag(false);
  try {
    assert.equal(await create(ON), "Ticket resale isn't available yet");
    assert.match(await create(undefined), /^Each seriesId must be/);
  } finally {
    flag(true);
  }
});

test("create: the event says its own setting, and one without it has none", async () => {
  const made = (resale?: typeof EARLY) => service.createEventV2({
    eventId: randomUUID(), title: "Night", description: "", startDate: "2099-01-01T19:00:00.000Z", endDate: "2099-01-02T00:00:00.000Z", location: "The Venue", geo: GEO,
    creatorAddress: ORG.address.toLowerCase() as `0x${string}`, imageData: new Uint8Array([1, 2, 3]), series: [], skipAutoList: true,
    gatewayUrl: "https://gateway.woco-net.com", ...(resale ? { resale } : {}),
  });
  assert.deepEqual((await made(EARLY)).resale, EARLY);
  assert.equal("resale" in (await made()), false);
  const route = readFileSync(new URL("../src/routes/events.ts", import.meta.url), "utf8");
  assert.match(route.slice(route.indexOf("await createEventV2({")), /^[^;]*\.\.\.\(resale \? \{ resale \} : \{\}\),/, "the route passes on what it read, not what was sent");
});

test("edit: switched on, changed, left alone by another edit, and off again", async () => {
  const id = await live();
  const last = async (body: unknown) => { const r = await edit(id, body); assert.equal(r.status, 200, r.error); return r.feed!; };
  assert.deepEqual((await last({ resale: { ...ON, hoursBefore: 9, beforeSoldOut: "yes" } })).resale, ON, "stored as it is read, and nothing else");
  assert.deepEqual((await last({ resale: EARLY })).resale, EARLY);
  assert.deepEqual((await last({ title: "Late night" })).resale, EARLY);
  assert.deepEqual((await last({ resale: ON })).resale, ON, "switching one part off does not keep it");
  assert.equal("resale" in (await last({ resale: null })), false);
  for (const v of BAD) assert.deepEqual([(await edit(id, { resale: v })).status, /^resale must say/.test((await edit(id, { resale: v })).error!)], [400, true], JSON.stringify(v));
});

test("edit: not switched on where it can never open, or where nobody can say; switching it off always works", async () => {
  const id = await live(ON), hurt = await live();
  assert.equal(stops.stopResale(id, "door"), true);
  const refused = await edit(id, { resale: EARLY });
  assert.deepEqual([refused.status, /closed for good/.test(refused.error!)], [409, true]);
  assert.equal((await edit(id, { title: "Later", startDate: "2098-12-31T19:00:00.000Z" })).status, 200, "the rest of the event can still be changed");
  const file = join(dir, ".data", "resale-stops", `${hurt}.0f8fad5b-d9cb-469f-a165-70867728950e.json`);
  writeFileSync(file, "{");
  stops.__restartForTests();
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal((await edit(hurt, { resale: ON })).status, 503);
    assert.equal((await edit(hurt, { resale: null })).status, 200);
    assert.equal("resale" in (await edit(id, { resale: null })).feed!, false);
  } finally {
    console.error = quiet;
    rmSync(file);
    stops.__restartForTests();
  }
  const on = await live(ON);
  flag(false);
  try {
    assert.deepEqual([(await edit(on, { resale: EARLY })).status, (await edit(on, { resale: null })).status], [400, 200]);
  } finally {
    flag(true);
  }
});
