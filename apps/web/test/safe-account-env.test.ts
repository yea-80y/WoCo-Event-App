/**
 * Phase 5b2: the live `SafeAccountEnv` the reset will hand the flows. Its Base RPC lists are a
 * parameter (5b3 passes 5b1's table); its device marks are the tab's one set; the receipt waits are
 * chosen on purpose; and the two hooks a sponsor's refusal reaches - the unlock sheet and the offer
 * to pay - are wired here, so a flow never has to know which transport it ended up on.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SafeAccountState } from "@woco/shared/safe/account-state";
import { SAFE_CALL_PINS } from "@woco/shared/safe/calls";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import { SAFE_EXPIRY_MARGIN_SECS, SAFE_OP_WINDOW_SECS, tabSafeDeviceMarks, type SafeSelfPayFunds } from "../src/lib/auth/safe-account.js";
import { liveSafeAccountEnv, SAFE_SPONSORED_RECEIPT_WAIT_MS, SELF_PAY_RECEIPT_WAIT_MS, type LiveSafeEnvOptions } from "../src/lib/auth/safe-account-env.js";
import { SAFE_BUNDLERS_MAX } from "../src/lib/auth/safe-bundlers.js";
import { SAFE_LIVE_PAYMASTERS, type SafeOpApi } from "../src/lib/auth/safe-op-transport.js";
import { SELF_PAY_HEDGE_AFTER_MS } from "../src/lib/auth/safe-selfpay-transport.js";

const ACCOUNT = `0x${"aa".repeat(20)}`;
const R1 = "https://read-one.example";
const R2 = "https://read-two.example";
const L1 = "https://logs-one.example";
const NO_API: SafeOpApi = {
  sponsor: async () => assert.fail("no sponsor in this test"),
  send: async () => assert.fail("no send in this test"),
  receipt: async () => assert.fail("no receipt in this test"),
};

const state = (block: number): SafeAccountState => ({
  chainId: 8453,
  block,
  timestamp: 1_800_000_000,
  deployed: true,
  owners: [ACCOUNT],
  threshold: 1,
  modules: [],
  moduleNext: `0x${"0".repeat(39)}1`,
  fallbackHandler: `0x${"0".repeat(64)}`,
  guard: `0x${"0".repeat(64)}`,
  singleton: `0x${"0".repeat(64)}`,
  nonce: 0n,
  ring: null,
});

function opts(over: Partial<LiveSafeEnvOptions> = {}): LiveSafeEnvOptions {
  return { readRpcs: [R1, R2], logRpcs: [L1], payer: "sponsor", api: NO_API, bundlers: [], ...over };
}

test("WoCo paying: pinned paymaster, the live pins, the tab's marks, a receipt wait chosen on purpose", () => {
  const env = liveSafeAccountEnv(opts());
  assert.equal(env.transport.payer, "sponsor");
  assert.equal(env.pins, SAFE_CALL_PINS);
  assert.deepEqual([...env.paymasters], [...SAFE_LIVE_PAYMASTERS]);
  assert.equal(env.marks, tabSafeDeviceMarks());
  assert.equal(env.receiptTimeoutMs, SAFE_SPONSORED_RECEIPT_WAIT_MS);
  assert.equal(env.selfPay, undefined);
  assert.ok(Math.abs(env.now() - Date.now() / 1000) < 2 && Number.isInteger(env.now()));
});

test("5b4b: the account read follows the env's pins - a pinned ledger's account key rides in the same call", async () => {
  const LEDGER = `0x${"ed".repeat(20)}`;
  const bodies: string[] = [];
  const doFetch = (async (_u: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? "").toLowerCase());
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "down" } }), { status: 200 });
  }) as typeof fetch;
  const pinned = liveSafeAccountEnv(opts({ readRpcs: [R1], doFetch, pins: { ...SAFE_CALL_PINS, ledger2: LEDGER } }));
  assert.equal(pinned.pins.ledger2, LEDGER, "the planner and the read share one set of pins");
  await assert.rejects(pinned.readState(ACCOUNT));
  assert.ok(bodies[0]!.includes("f5b46825") && bodies[0]!.includes("ed".repeat(20)), "accountKey(account) on the pinned ledger");
  const live = liveSafeAccountEnv(opts({ readRpcs: [R1], doFetch }));
  await assert.rejects(live.readState(ACCOUNT));
  assert.equal(bodies[1]!.includes("f5b46825"), SAFE_CALL_PINS.ledger2 !== null, "the ledger is read exactly when one is pinned");
});

test("5b4b-1b: the account read is at latest unless asked; `safe` reaches the RPC, through a custom reader too, floor and turn order unchanged", async () => {
  const tags: unknown[] = [];
  const doFetch = (async (_u: unknown, init?: RequestInit) => {
    tags.push((JSON.parse(String(init?.body)) as { params: unknown[] }).params[1]);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "down" } }), { status: 200 });
  }) as typeof fetch;
  const env = liveSafeAccountEnv(opts({ readRpcs: [R1], doFetch }));
  await assert.rejects(env.readState(ACCOUNT));
  await assert.rejects(env.readState(ACCOUNT, 0, "safe"));
  assert.deepEqual(tags, ["latest", "safe"]);

  const asked: [string, unknown][] = [];
  const custom = liveSafeAccountEnv(
    opts({
      readStateAt: async (url, _a, tag) => {
        asked.push([url, tag]);
        return state(url === R1 ? 5 : 9);
      },
    }),
  );
  assert.equal((await custom.readState(ACCOUNT, 8, "safe")).block, 9, "R1's safe head below the floor: the next is asked");
  assert.equal((await custom.readState(ACCOUNT)).block, 9);
  assert.deepEqual(asked, [[R1, "safe"], [R2, "safe"], [R2, "latest"]]);
});

test("the tab's marks are shared by every env, of either payer (Phase 3 delta)", () => {
  const confirmSelfPay = async () => true;
  const a = liveSafeAccountEnv(opts());
  const b = liveSafeAccountEnv(opts({ payer: "account", confirmSelfPay }));
  assert.equal(a.marks, b.marks);
});

test("paying itself: the account's hooks, its own RPC for fees and logs, and a receipt wait that lets every service get the op (4c note a)", async () => {
  const asked: unknown[] = [];
  const env = liveSafeAccountEnv(opts({ payer: "account", confirmSelfPay: async (a) => (asked.push(a), true) }));
  assert.equal(env.transport.payer, "account");
  assert.ok(env.selfPay);
  assert.equal(await env.selfPay!.confirm({ maxCostWei: 1n, fromBalanceWei: 1n, balanceWei: 2n, depositWei: 0n }), true);
  assert.equal(asked.length, 1);
  assert.equal(env.receiptTimeoutMs, SELF_PAY_RECEIPT_WAIT_MS);
  assert.ok(SELF_PAY_RECEIPT_WAIT_MS >= (SAFE_BUNDLERS_MAX - 1) * SELF_PAY_HEDGE_AFTER_MS, "a hand-over to the fifth service fits");
  assert.ok(SELF_PAY_RECEIPT_WAIT_MS >= (SAFE_OP_WINDOW_SECS + SAFE_EXPIRY_MARGIN_SECS) * 1000, "the op's whole life");
  assert.equal(env.sponsorHooks, undefined, "no sponsor to be refused by");

  // The fee read goes to the log RPC, never a read-only one (mainnet.base.org serves no eth_getLogs).
  const fetched: string[] = [];
  const doFetch: typeof fetch = async (u, init) => {
    fetched.push(String(u));
    const { id, method } = JSON.parse(String(init!.body)) as { id: number; method: string };
    if (method === "eth_chainId") return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: "0x2105" }));
    return new Response("down", { status: 503 });
  };
  const env2 = liveSafeAccountEnv(opts({ payer: "account", confirmSelfPay: async () => true, bundlers: [{ url: "https://bundler.example", custom: false }], doFetch }));
  await env2.transport.estimate({} as never).catch(() => {});
  assert.ok(fetched.includes(L1), fetched.join(","));
  assert.ok(!fetched.includes(R1) && !fetched.includes(R2));
});

test("the account read tries each RPC in turn, stays with the one that answered, and never asks another after a shape answer", async () => {
  const asked: string[] = [];
  const down = new Set([R1]);
  const env = liveSafeAccountEnv(
    opts({
      readStateAt: async (url, account) => {
        asked.push(url);
        assert.equal(account, ACCOUNT);
        if (down.has(url)) throw new Error(`${url} down`);
        return state(10);
      },
    }),
  );
  assert.equal((await env.readState(ACCOUNT)).block, 10);
  assert.deepEqual(asked, [R1, R2]);
  asked.length = 0;
  down.clear();
  await env.readState(ACCOUNT);
  assert.deepEqual(asked, [R2], "the one that answered is asked first next time");
  asked.length = 0;
  down.add(R1).add(R2);
  await assert.rejects(env.readState(ACCOUNT), /down/);
  assert.equal(asked.length, 2, "each once");

  const shape: string[] = [];
  const env2 = liveSafeAccountEnv(
    opts({
      readStateAt: async (url) => {
        shape.push(url);
        throw new SafeShapeError("not a Safe");
      },
    }),
  );
  await assert.rejects(env2.readState(ACCOUNT), SafeShapeError);
  assert.deepEqual(shape, [R1], "an answer, not an outage: never shopped around");
});

test("a floor: an answer below it moves on to the next RPC and is never the one asked first next time (5b2 Fable item)", async () => {
  const blocks: Record<string, number> = { [R1]: 9, [R2]: 12 };
  const asked: string[] = [];
  const env = liveSafeAccountEnv(
    opts({
      readStateAt: async (url) => {
        asked.push(url);
        return state(blocks[url]!);
      },
    }),
  );
  assert.equal((await env.readState(ACCOUNT, 10)).block, 12, "R1 answered but was behind the floor");
  assert.deepEqual(asked, [R1, R2]);
  asked.length = 0;
  await env.readState(ACCOUNT, 10);
  assert.deepEqual(asked, [R2], "the one that reached the floor is asked first");
  // R2 falls behind too: none reaches the floor -> the highest, which readAccount refuses as behind.
  blocks[R2] = 8;
  asked.length = 0;
  assert.equal((await env.readState(ACCOUNT, 10)).block, 9, "the highest of the answers below it");
  assert.deepEqual(asked, [R2, R1]);
  asked.length = 0;
  await env.readState(ACCOUNT, 10);
  assert.deepEqual(asked, [R2, R1], "an answer below the floor never becomes the sticky first");
  // No floor (0 or absent) takes the first answer, as before.
  asked.length = 0;
  assert.equal((await env.readState(ACCOUNT)).block, 8);
  assert.deepEqual(asked, [R2]);
});

test("a floor: a shape answer still stops at once, and an outage below the floor keeps the best answer", async () => {
  const asked: string[] = [];
  const env = liveSafeAccountEnv(
    opts({
      readStateAt: async (url) => {
        asked.push(url);
        if (url === R1) return state(5);
        throw new Error("R2 down");
      },
    }),
  );
  assert.equal((await env.readState(ACCOUNT, 10)).block, 5, "below the floor, but the only answer");
  assert.deepEqual(asked, [R1, R2]);
  const shape: string[] = [];
  const env2 = liveSafeAccountEnv(
    opts({
      readStateAt: async (url) => {
        shape.push(url);
        if (url === R1) return state(5);
        throw new SafeShapeError("not a Safe");
      },
    }),
  );
  await assert.rejects(env2.readState(ACCOUNT, 10), SafeShapeError);
  assert.deepEqual(shape, [R1, R2]);
});

test("readAccount hands the env its floor: the device's landing block or minBlock, whichever is higher", async () => {
  const { readAccount } = await import("../src/lib/auth/safe-account.js");
  const floors: Array<number | undefined> = [];
  const env = liveSafeAccountEnv(
    opts({
      readStateAt: async () => state(50),
    }),
  );
  const seen = { ...env, readState: async (a: string, floor?: number) => (floors.push(floor), env.readState(a, floor)) };
  const account = `0x${"cd".repeat(20)}`;
  env.marks.raiseFloor(account, 30);
  await readAccount(seen, account, 40);
  await readAccount(seen, account, 20);
  await readAccount(seen, account);
  assert.deepEqual(floors, [40, 30, 30]);
});

test("the funds read: in turn, the first answer at or above the plan read's block; else the highest (the pipeline refuses it)", async () => {
  const answers: Record<string, SafeSelfPayFunds | Error> = {
    [R1]: { block: 9, balanceWei: 1n, depositWei: 0n },
    [R2]: { block: 12, balanceWei: 2n, depositWei: 0n },
  };
  const asked: string[] = [];
  const env = liveSafeAccountEnv(
    opts({
      payer: "account",
      confirmSelfPay: async () => true,
      readStateAt: async () => state(11),
      readFundsAt: async (url) => {
        asked.push(url);
        const a = answers[url]!;
        if (a instanceof Error) throw a;
        return a;
      },
    }),
  );
  await env.readState(ACCOUNT);
  assert.equal((await env.selfPay!.readFunds(ACCOUNT)).block, 12, "R1 was behind the plan read");
  assert.deepEqual(asked, [R1, R2]);
  asked.length = 0;
  answers[R2] = { block: 10, balanceWei: 2n, depositWei: 0n };
  assert.equal((await env.selfPay!.readFunds(ACCOUNT)).block, 10, "none reached it: the highest");
  answers[R1] = new Error("down");
  answers[R2] = new Error("down too");
  await assert.rejects(env.selfPay!.readFunds(ACCOUNT), /down/);
  // An answer exactly at the plan read's block is taken.
  answers[R1] = { block: 11, balanceWei: 1n, depositWei: 0n };
  asked.length = 0;
  assert.equal((await env.selfPay!.readFunds(ACCOUNT)).block, 11);
  assert.deepEqual(asked, [R1]);
  // Another account's plan read is not this one's floor.
  answers[R1] = { block: 3, balanceWei: 1n, depositWei: 0n };
  asked.length = 0;
  assert.equal((await env.selfPay!.readFunds(`0x${"bb".repeat(20)}`)).block, 3);
  assert.deepEqual(asked, [R1]);
});

test("the funds floor is the HIGHEST block the account was read at: a later read from an RPC behind does not lower it", async () => {
  const blocks = [11, 8];
  const asked: string[] = [];
  const env = liveSafeAccountEnv(
    opts({
      payer: "account",
      confirmSelfPay: async () => true,
      readStateAt: async () => state(blocks.shift()!),
      readFundsAt: async (url) => {
        asked.push(url);
        return { block: url === R1 ? 9 : 12, balanceWei: 1n, depositWei: 0n };
      },
    }),
  );
  await env.readState(ACCOUNT);
  await env.readState(ACCOUNT);
  assert.equal((await env.selfPay!.readFunds(ACCOUNT)).block, 12, "9 is behind the read at 11");
  assert.deepEqual(asked, [R1, R2]);
});

test("hooks: the unlock sheet passes through; the offer to pay builds a self-pay env only on a yes", async () => {
  const whys: string[] = [];
  let answer = true;
  const env = liveSafeAccountEnv(
    opts({
      unlock: async () => true,
      offerSelfPay: async (why) => (whys.push(why), answer),
      confirmSelfPay: async () => true,
    }),
  );
  assert.equal(await env.sponsorHooks!.unlock!(), true);
  const alt = await env.sponsorHooks!.offerSelfPay!("unavailable");
  assert.ok(alt);
  assert.equal(alt!.transport.payer, "account");
  assert.equal(alt!.marks, env.marks);
  assert.ok(alt!.selfPay);
  answer = false;
  assert.equal(await env.sponsorHooks!.offerSelfPay!("not_payable"), null);
  assert.deepEqual(whys, ["unavailable", "not_payable"]);

  // The offered env reads funds against the plan read the SPONSOR env made (5b3, Fable Q10): one read state.
  const funds: string[] = [];
  const shared = liveSafeAccountEnv(
    opts({
      offerSelfPay: async () => true,
      confirmSelfPay: async () => true,
      readStateAt: async () => state(11),
      readFundsAt: async (url) => (funds.push(url), { block: url === R1 ? 9 : 12, balanceWei: 1n, depositWei: 0n }),
    }),
  );
  await shared.readState(ACCOUNT);
  const offered = await shared.sponsorHooks!.offerSelfPay!("unavailable");
  assert.equal((await offered!.selfPay!.readFunds(ACCOUNT)).block, 12, "R1 at 9 is behind the sponsor env's read at 11");
  assert.deepEqual(funds, [R1, R2]);

  // Without the ask, or without an RPC that serves logs, nothing can be self-paid: no offer at all.
  const noAsk = liveSafeAccountEnv(opts({ offerSelfPay: async () => true }));
  assert.equal(noAsk.sponsorHooks?.offerSelfPay, undefined);
  const noLogs = liveSafeAccountEnv(opts({ offerSelfPay: async () => true, confirmSelfPay: async () => true, logRpcs: [] }));
  assert.equal(noLogs.sponsorHooks?.offerSelfPay, undefined);
  const none = liveSafeAccountEnv(opts());
  assert.equal(none.sponsorHooks?.unlock, undefined);
});

test("refused: no read RPC; paying itself with no log RPC or no ask", () => {
  assert.throws(() => liveSafeAccountEnv(opts({ readRpcs: [] })), /RPC/);
  assert.throws(() => liveSafeAccountEnv(opts({ payer: "account", confirmSelfPay: async () => true, logRpcs: [] })), /RPC/);
  assert.throws(() => liveSafeAccountEnv(opts({ payer: "account" })), /ask/);
});
