/**
 * The hold path's supply, through the real routes (routes/reservations.ts, claims.ts):
 *  - supply that cannot be read refuses the hold 503 SUPPLY_UNKNOWN - "paused", never
 *    "Insufficient seats", which every client shows as "Sold out.";
 *  - a burst of holds on one ticket type makes ONE chain read, not one per buyer;
 *  - claim-status never answers with an error's own message (an RPC failure's carries
 *    the keyed RPC URL), and counts our own mints the moment they land.
 *
 * The registry and the stores resolve `.data` against the working directory when first
 * imported, so everything is imported after the move into a temp dir.
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Bee } from "@ethersphere/bee-js";
import { ORGANISER_NOTICE_FORMAT, type EventFeed, type VersionedFeedRead } from "@woco/shared";
import { SUPPLY_UNKNOWN } from "@woco/shared/event/reservation";

const CHAIN = 42161;
const LEDGER2 = "0x" + "2e".repeat(20);
const SERIES = "series-0001";
const EVENTS = ["e0000000-0000-4000-8000-0000000009a1", "e0000000-0000-4000-8000-0000000009a2", "e0000000-0000-4000-8000-0000000009a3", "e0000000-0000-4000-8000-0000000009a4"];
const onChainIdOf = (eventId: string) => "0x" + eventId.slice(-2).repeat(32);

const dir = mkdtempSync(join(tmpdir(), "woco-hold-supply-"));
mkdirSync(join(dir, ".data"));
writeFileSync(join(dir, ".data", "onchain-events.json"), JSON.stringify(Object.fromEntries(EVENTS.map((e) => [
  `${e}|${SERIES}`, { onChainEventId: onChainIdOf(e), chainId: CHAIN, contract: LEDGER2, version: "ledger2" },
]))));
process.chdir(dir);
process.env.WOCO_EVENT_CHAIN_ID ??= String(CHAIN);

const { reservations } = await import("../src/routes/reservations.js");
const { claims } = await import("../src/routes/claims.js");
const { __setBeeForTests } = await import("../src/config/swarm.js");
const gate = await import("../src/lib/legal/notice-gate.js");
const record = await import("../src/lib/event/feed-signer-record.js");
const service = await import("../src/lib/event/service.js");
const supply = await import("../src/lib/chain/sale-supply.js");
const { noRings } = await import("./helpers/key-ring.js");

__setBeeForTests({
  makeFeedReader() {
    return { async downloadPayload() { throw Object.assign(new Error("no feed here"), { status: 404 }); } };
  },
} as unknown as Bee);
globalThis.fetch = (() => { throw new Error("unexpected outbound fetch"); }) as unknown as typeof fetch;

const app = new Hono();
app.route("/api/events", claims);
app.route("/api/events", reservations);

const CREATOR = "0x" + "aa".repeat(20);
const SIGNER = "0x" + "f0".repeat(20);
const KEY = "0a".repeat(32);
const contract = { version: "ledger2" as const, address: LEDGER2, chainId: CHAIN };

const notice: VersionedFeedRead = {
  status: "found",
  bytes: new TextEncoder().encode(JSON.stringify({
    format: ORGANISER_NOTICE_FORMAT, address: CREATOR, organiserName: "Punk Pub Ltd", sharing: ["venue"],
    orderRetentionMonths: 6, confirmedAt: "2026-10-11T09:00:00.000Z",
  })),
  version: 0,
  scanClean: true,
} as VersionedFeedRead;

let reads = 0;
let chain: () => Promise<{ event: { totalSupply: bigint; nextSlot: bigint } | null; cancelled: boolean | undefined }>;

beforeEach(() => {
  gate.__setNoticeGateForTests({ reader: async () => notice });
  noRings();
  supply.__resetSaleSupplyForTests();
  reads = 0;
  chain = async () => ({ event: { totalSupply: 1000n, nextSlot: 0n }, cancelled: false });
  supply.__setSaleSupplyReaderForTests(async () => { reads++; return chain(); });
});

function liveEvent(i: number): string {
  const eventId = EVENTS[i];
  record.recordEventFeedSigner(eventId, SIGNER, CREATOR, KEY);
  service.primeEventCache(eventId, {
    v: 1, eventId, title: "Gig", description: "", imageHash: "00".repeat(32),
    startDate: "2099-01-01T00:00:00.000Z", endDate: "2099-01-02T00:00:00.000Z", location: "Pub",
    creatorAddress: CREATOR, createdAt: "2026-01-01T00:00:00.000Z", encryptionKeyRef: KEY, creatorFeedSigner: SIGNER,
    series: [{
      seriesId: SERIES, name: "GA", description: "", totalSupply: 1000,
      onChainEventId: onChainIdOf(eventId), swarmManifestRef: "02".repeat(32), manifestRef: "03".repeat(32),
      payment: { price: "10", currency: "GBP", stripeEnabled: true },
    }],
  } as unknown as EventFeed);
  return eventId;
}

let ipSeq = 0;
async function reserve(eventId: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const n = ++ipSeq;
  const res = await app.request(`/api/events/${eventId}/series/${SERIES}/reserve`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": `198.51.${(n >> 8) & 255}.${n & 255}`,
      "x-client-key": `buyer-key-${n}`,
    },
    body: JSON.stringify({ quantity: 1 }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}
async function claimStatus(eventId: string): Promise<{ status: number; json: Record<string, any> }> {
  const res = await app.request(`/api/events/${eventId}/series/${SERIES}/claim-status`);
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

test("supply that cannot be read refuses the hold 503 SUPPLY_UNKNOWN, never as sold out", async () => {
  chain = async () => { throw new Error("rpc down"); };
  const r = await reserve(liveEvent(0));
  assert.equal(r.status, 503);
  assert.equal(r.json.code, SUPPLY_UNKNOWN);
  assert.doesNotMatch(String(r.json.error), /insufficient|sold out/i);
  assert.equal(r.json.available, undefined);
  assert.equal(supply.saleSupplyHealth().holdRefusals, 1, "counted for the health alarm");
});

test("a burst of holds on one ticket type makes one chain read", async () => {
  const eventId = liveEvent(1);
  const all = await Promise.all(Array.from({ length: 25 }, () => reserve(eventId)));
  assert.deepEqual(all.map((r) => r.status), Array(25).fill(200));
  assert.equal(reads, 1);
});

test("claim-status never answers with the error's own message", async () => {
  chain = async () => {
    throw new Error('could not coalesce error (info={ "requestUrl": "https://rpc.example/v2/SECRETKEY" })');
  };
  const r = await claimStatus(liveEvent(2));
  assert.equal(r.status, 500);
  assert.equal(r.json.error, "Failed to get claim status");
  assert.ok(!JSON.stringify(r.json).includes("SECRETKEY"));
  assert.equal(supply.saleSupplyHealth().holdRefusals, 0, "a page view refuses nobody");
});

test("claim-status counts our own mints the moment they land", async () => {
  const eventId = liveEvent(3);
  chain = async () => ({ event: { totalSupply: 1000n, nextSlot: 5n }, cancelled: false });
  assert.equal((await claimStatus(eventId)).json.data.claimed, 5);
  supply.noteMintedSlots(contract, onChainIdOf(eventId), [5, 6, 7, 8, 9]);
  const r = await claimStatus(eventId);
  assert.equal(r.json.data.claimed, 10);
  assert.equal(r.json.data.onChainEventId, onChainIdOf(eventId), "the page can tell which event was counted");
  assert.equal(r.json.data.available, 990);
  assert.equal(reads, 1, "served from the shared read");
});
