/**
 * A scan that needs a newer list, on a phone whose signal is there but slow. The queue waits seconds, not for as long as the
 * browser keeps trying; and the list still arrives, so a phone that is always slow is not always "couldn't confirm".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildTicketCanonicalMessage, type CheckinPack } from "@woco/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterVerify, makePass, openTab, packFor, removeCompiledStore, resetWorld, seriesId, server, settle, storeEvent, waitFor, type Scanner } from "./scanner-store-harness.js";
import { MISS_FAILED_MESSAGE, PACK_WAIT_MS, within } from "../src/lib/scanner/pack-refresh.js";
import { OTHER_CODE_REASON } from "../src/lib/scanner/verify.js";

test.after(removeCompiledStore);
test.beforeEach(resetWorld);

const EV = "event-slow", S = seriesId(EV), ONCHAIN = ("0x" + "33".repeat(32)) as `0x${string}`;
const holder = async () => {
  const k = privateKeyToAccount(generatePrivateKey());
  return { code: k.address.toLowerCase(), qr: `woco://t/${EV}/${S}/1/${await k.signMessage({ message: buildTicketCanonicalMessage({ onChainEventId: ONCHAIN, seriesId: S, edition: 1 }) })}` };
};
const [OLD, NEW] = [await holder(), await holder()];
const list = (owner: string, over: Partial<CheckinPack> = {}): Partial<CheckinPack> =>
  ({ v: 3, series: [{ seriesId: S, name: "General", totalSupply: 10, onChainEventId: ONCHAIN, slotOwners: [owner] }], ...over });

async function phone(t: test.TestContext, over: Partial<CheckinPack> = {}): Promise<Scanner> {
  await storeEvent(makePass(EV, "a".repeat(32)), list(OLD.code, over));
  const s = await openTab(t);
  assert.equal(await s.openEvent(EV), true);
  await settle();
  return s;
}
const owner = (s: Scanner) => s.pack!.series[0]!.slotOwners[0];
/** Every list request waits until told. */
function slow() {
  const waiting: Array<() => void> = [];
  server.handlers.set("/pack", (_u, init) => new Promise<Response>((done) => {
    assert.ok(init?.signal instanceof AbortSignal, "one that is never answered is given up, or no other could start");
    waiting.push(() => done(Response.json({ ok: true, data: packFor(EV, list(NEW.code)) })));
  }));
  return waiting;
}
const timed = async <T>(p: Promise<T>) => { const from = performance.now(); return { out: await p, ms: performance.now() - from }; };
const inTime = (ms: number) => assert.ok(ms >= PACK_WAIT_MS - 100 && ms < PACK_WAIT_MS + 1_500, `${ms} ms`);

test("no answer: a wrong code is red in seconds, and the list it asked for still counts for the next scan", async (t) => {
  const s = await phone(t), waiting = slow();
  const first = await timed(s.scan(NEW.qr));
  assert.deepEqual([first.out.kind, (first.out as { reason?: string }).reason], ["rejected", OTHER_CODE_REASON]);
  inTime(first.ms);
  assert.equal(s.lookingUp, false);

  // Scanned again while that download is still going: it is not thrown away for another.
  const again = s.scan(NEW.qr);
  await settle(5);
  waiting[0]!();
  assert.equal((await again).kind, "checked-in");
  assert.equal(waiting.length, 1);
});

test("no answer, and the ticket may have a new holder: couldn't confirm, never red", async (t) => {
  const s = await phone(t, { askFor: "all" }), waiting = slow();
  const { out, ms } = await timed(s.scan(NEW.qr));
  assert.deepEqual([out.kind, (out as { message?: string }).message], ["cant-confirm", MISS_FAILED_MESSAGE]);
  inTime(ms);
  // Behind a download that was already running: the same few seconds, and no second one started late.
  const behind = await timed(s.scan(NEW.qr));
  assert.equal(behind.out.kind, "cant-confirm");
  inTime(behind.ms);
  await settle(5);
  assert.equal(waiting.length, 1);
  waiting[0]!();
  await settle(5);
  assert.equal(owner(s), NEW.code);
  // Landed for this ticket moments ago: as fresh as it gets.
  assert.equal((await s.scan(OLD.qr)).kind, "rejected");
  assert.equal(waiting.length, 1);
});

test("the list lands while the code is being checked against the one before it: decided by the new one", async (t) => {
  const s = await phone(t), waiting = slow();
  await s.scan(NEW.qr);
  afterVerify(async () => { afterVerify(undefined); waiting[0]!(); await waitFor(() => owner(s) === NEW.code); await settle(5); });
  assert.equal((await s.scan(NEW.qr)).kind, "checked-in");
  assert.equal(waiting.length, 1);
});

test("within: the answer if it comes in time, nothing if not, and what failed still fails", async () => {
  assert.equal(await within(Promise.resolve(false), 50), false);
  assert.equal(await within(new Promise(() => {}), 5), undefined);
  assert.equal(await within(new Promise(() => {}), -1), undefined);
  await assert.rejects(within(Promise.reject(new Error("no")), 50), /no/);
});
