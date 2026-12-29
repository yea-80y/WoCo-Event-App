/**
 * Sending the same signed mint again (chain/mint-resolve.ts `sendAgain`) and the stuck-wallet alarm.
 * What must never happen: one goes out after the last moment to send, or its error or silence ends the
 * reading for a mint that is landing - its buyer would be refunded with tickets on the way.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MintUnresolvedError, sendAgain, settleMint, type MintResolveIo } from "../src/lib/chain/mint-resolve.js";
import { isNonceError } from "../src/lib/chain/sponsor-nonce.js";
import { __forgetAccountsForTests, checkSponsorAccounts, noteSponsorSent, sponsorAccountHealth } from "../src/lib/chain/sponsor-account.js";

const MIN = 60_000, BOUND = 10 * MIN;
const fault = (message: string) => () => Promise.reject(new Error(message));
const isRefusal = (e: unknown) => isNonceError(e) || /insufficient funds/.test((e as Error).message);
const never = () => new Promise<never>(() => {});
const ticks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

/** A clock that moves only when the loop sleeps. */
function world(answers: Array<() => Promise<unknown>>, o: { sendBy?: number; landsAt?: number; provesAt?: number } = {}) {
  let now = 0;
  const sentAt: number[] = [], provedAt: number[] = [];
  const again = sendAgain({
    now: () => now, isUsed: isNonceError, isRefusal,
    send: () => { sentAt.push(now); return (answers.shift() ?? (() => Promise.resolve("0x")))(); },
  }, { sendBy: o.sendBy ?? 9 * MIN });
  const io: MintResolveIo = {
    now: () => now, getReceipt: async () => null, getLogs: async () => [],
    sleep: async (ms) => { await ticks(); now += ms; },
  };
  const owners = ["0x" + "0c".repeat(20)];
  const at = { number: 1, blockHash: "0x" + "bb".repeat(32) };
  const run = () => settleMint({ hash: "0x" + "11".repeat(32), contract: "0x" + "0e".repeat(20), eventId: "0x" + "ab".repeat(32), owners, fromBlock: 0 }, io, async () => {
    provedAt.push(now);
    if (o.landsAt !== undefined && now >= o.landsAt) return { kind: "minted", slots: [4], at };
    if (o.provesAt !== undefined && now >= o.provesAt) return { kind: "dead", next: 9, at };
    return { kind: "unknown", why: "open" };
  }, { eager: false, again }).then((r) => r.kind, (e: Error) => { assert.ok(e instanceof MintUnresolvedError, String(e)); return "unresolved"; });
  return { run, sentAt, provedAt, now: () => now };
}

test("sent again after 5 s, then every 15 s, never once the last moment has passed; read ten minutes on from there", async () => {
  const w = world([]);
  assert.equal(await w.run(), "unresolved");
  assert.ok(w.sentAt[0]! >= 5_000 && w.sentAt[0]! <= 8_000, String(w.sentAt[0]));
  for (let i = 1; i < w.sentAt.length; i++) assert.ok(w.sentAt[i]! - w.sentAt[i - 1]! >= 15_000);
  assert.ok(w.sentAt.at(-1)! < 9 * MIN && w.sentAt.at(-1)! > 8.5 * MIN);
  assert.ok(w.now() >= w.sentAt.at(-1)! + BOUND && w.now() <= 9 * MIN + BOUND + 2_000, "inside the time its hold is kept");
});

test("its errors and its silence never end the reading while an earlier copy lands", async () => {
  const w = world([fault("already known"), fault("nonce too low"), never], { landsAt: 3 * MIN });
  assert.equal(await w.run(), "minted");
  assert.equal(w.sentAt.length, 3, "the one that never answered is not followed by another");
  const thrown = world([() => { throw new Error("no socket"); }], { landsAt: MIN });
  assert.equal(await thrown.run(), "minted");
});

test("a send that never answers keeps the reading open to ten minutes past the last moment, and no longer", async () => {
  const w = world([never]);
  assert.equal(await w.run(), "unresolved");
  assert.ok(w.now() >= 9 * MIN + BOUND && w.now() <= 9 * MIN + BOUND + 2_000);
});

test("refused outright each time: nobody was given it again, so its buyer waits no longer than before", async () => {
  const w = world(Array.from({ length: 60 }, () => fault("insufficient funds for gas")));
  assert.equal(await w.run(), "unresolved");
  assert.ok(w.now() >= BOUND && w.now() <= BOUND + 2_000, String(w.now()));
});

test("the number is taken: that can be about this very copy, so the reading goes on, and the proof is asked for at every look", async () => {
  const w = world(Array.from({ length: 60 }, () => fault("nonce too low")));
  assert.equal(await w.run(), "unresolved");
  assert.ok(w.now() >= w.sentAt.at(-1)! + BOUND);
  const after = w.provedAt.filter((t) => t > 10_000 && t < 30_000);
  assert.equal(after.length, 9, "every 2 s");
});

test("proved dead: nothing more is sent", async () => {
  const w = world([], { provesAt: MIN });
  assert.equal(await w.run(), "dead");
  const n = w.sentAt.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.sentAt.length, n);
});

// ── the wallet's alarm ──────────────────────────────────────────────────────

const A = "0x" + "05".repeat(20);
beforeEach(__forgetAccountsForTests);
const chainAt = (count: number, t: number) => checkSponsorAccounts(async () => count, () => t);

test("the wallet's next transaction has not run for two minutes: red, naming the number the chain waits for", async () => {
  noteSponsorSent(1, A, 7, 0);
  noteSponsorSent(1, A.toUpperCase().replace("0X", "0x"), 9, 0);
  noteSponsorSent(1, A, 8, 0);
  await chainAt(7, 1_000);
  await chainAt(7, 2 * MIN + 1_000);
  assert.deepEqual(sponsorAccountHealth(), { ok: true, stuckAt: null });
  await chainAt(7, 2 * MIN + 1_001);
  assert.deepEqual(sponsorAccountHealth(), { ok: false, stuckAt: 7 });
  await chainAt(8, 3 * MIN);
  await chainAt(8, 5 * MIN);
  assert.equal(sponsorAccountHealth().ok, true, "it moves: its two minutes start again");
  await chainAt(8, 5 * MIN + 1);
  assert.deepEqual(sponsorAccountHealth(), { ok: false, stuckAt: 8 });
  await chainAt(9, 6 * MIN);
  await chainAt(9, 9 * MIN);
  assert.deepEqual(sponsorAccountHealth(), { ok: false, stuckAt: 9 }, "the last one sent has not run either");
  await chainAt(10, 10 * MIN);
  assert.equal(sponsorAccountHealth().ok, true, "all of them ran");
  // Idle for an hour is not waiting for an hour.
  noteSponsorSent(1, A, 10, 70 * MIN);
  await chainAt(10, 71 * MIN);
  assert.equal(sponsorAccountHealth().ok, true);
  await chainAt(10, 73 * MIN);
  assert.deepEqual(sponsorAccountHealth(), { ok: false, stuckAt: 10 });
});

test("a node behind does not take a number back, and one that cannot be read says nothing", async () => {
  const down = (t: number) => checkSponsorAccounts(async () => { throw new Error("down"); }, () => t);
  noteSponsorSent(1, A, 7, 0);
  await down(60 * MIN);
  assert.equal(sponsorAccountHealth().ok, true);
  await chainAt(8, 60 * MIN);
  // Known, then handed another, then nobody can ask: it may have run at once.
  noteSponsorSent(1, A, 9, 61 * MIN);
  await down(70 * MIN);
  assert.equal(sponsorAccountHealth().ok, true, "an outage is not a stuck wallet");
  await chainAt(5, 71 * MIN);
  assert.deepEqual(sponsorAccountHealth(), { ok: false, stuckAt: 8 }, "read again: not moved, and a node behind does not say 5");
});

test("health carries it, what was sent before a restart counts, and the mint's node answers within 30 s", () => {
  const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf-8");
  assert.match(read("index.ts"), /sponsorAccount: sponsorAccountHealth\(\)/);
  const live = read("lib/stripe/paid-orders-live.ts");
  assert.match(live, /if \(!mint\.landed\) for \(const a of mint\.attempts\) if \(!a\.dead\) noteSponsorSent\(mint\.contract\.chainId, a\.from, a\.nonce\);/);
  assert.match(live, /checkSponsorAccounts\(accountCount\)/);
  const ledger = read("lib/chain/event-contract-ledger.ts");
  assert.match(ledger, /req\.timeout = 30_000;\n\s+p = new JsonRpcProvider\(req\);/);
});
