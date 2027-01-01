/**
 * Every `.data` store lands owner-only, on the write that CREATES it (#130).
 *
 * The 0600-by-construction guarantee lives in `writeJsonAtomic`, but twenty-odd
 * stores wrote their own `writeFileSync(file, json)` with no mode, so a fresh
 * deployment created them at the container umask — 0644 — until an operator ran
 * the runbook sweep. That is not hypothetical: the door-scanner smoke test on
 * 2026-08-09 found `checkin-rosters/*.json` and `checkins/*.json` at 0644, minutes
 * old, on a VM where every older file was 0600.
 *
 * Two guarantees are pinned here:
 *
 *   1. PER STORE. Drive each store's real write path against a temp cwd and check
 *      what actually landed on disk. `.data` itself must be 0700, and every file
 *      and directory under it 0600 / 0700 — so a store that writes a file this
 *      test does not know the name of is still caught.
 *
 *   2. THE RATCHET. No module may reach for a raw file-write primitive again.
 *      This is the guarantee that matters: the mode was fixed once before, in
 *      2026-07, and the stores added AFTER that fix are exactly the ones that
 *      shipped at 0644. A sweep that is not enforced is a sweep that decays.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const OWNER = "0x1111111111111111111111111111111111111111";
const BYTES32 = `0x${"ab".repeat(32)}`;

let dir: string;
let dataDir: string;
let originalCwd: string;

before(() => {
  originalCwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), "woco-store-modes-"));
  dataDir = join(dir, ".data");
  // Each store captures `join(process.cwd(), ".data")` at module load, so the
  // chdir has to happen before the first dynamic import below.
  process.chdir(dir);
  process.env.CHECKIN_PASS_SECRET ??= "test-door-pass-secret";
});

after(() => {
  process.chdir(originalCwd);
});

// ---------------------------------------------------------------------------
// 1. Per store
// ---------------------------------------------------------------------------

/** Everything under `.data` that is not owner-only, as "path mode" strings. */
function looseModes(root: string): string[] {
  const bad: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      const mode = statSync(p).mode & 0o777;
      const want = entry.isDirectory() ? 0o700 : 0o600;
      if (mode !== want) bad.push(`${relative(root, p)} is ${mode.toString(8)}, want ${want.toString(8)}`);
      if (entry.isDirectory()) walk(p);
    }
  };
  walk(root);
  return bad;
}

/**
 * `campaign/badges.ts` and `shop/spend-permission.ts` are absent, for different
 * reasons. Badges write no `.data` file at all — they are signed Swarm records
 * (`campaign/issuer.ts`), so there is no mode to check. `shop/spend-permission`
 * writes one, but only behind a verified USDC transfer, so driving it here would
 * mean mocking a chain. The ratchet below is what covers that one.
 */
const CASES: Array<{ store: string; drive: () => Promise<unknown> | unknown }> = [
  {
    store: "sender-pacing",
    drive: async () => {
      const m = await import("../src/lib/sender-pacing/index.js");
      m.admit(OWNER, "job:u1", 100);
      m.recordPlatformAccepted(1);
      m.flushPacing();
    },
  },
  {
    store: "ledger3-mint/keys",
    drive: async () => {
      process.env.LEDGER3_MINT_SEED_SECRET = "5e".repeat(32);
      const m = await import("../src/lib/ledger3-mint/keys.js");
      m.orderKeys({ id: "cs_test_storemodes01", contract: { chainId: 8453, address: OWNER }, onChainEventId: BYTES32, quantity: 1 });
    },
  },
  {
    store: "sent-site/store",
    drive: async () => {
      const m = await import("../src/lib/sent-site/store.js");
      assert.equal(m.putPiece("ab".repeat(16), 1, "AAAA", OWNER), "ok");
    },
  },
  {
    store: "help/outbox",
    drive: async () => {
      const m = await import("../src/lib/help/outbox.js");
      assert.ok(m.addHelpRequest({ phone: "07700 900123" }, null));
    },
  },
  {
    store: "takedown/store",
    drive: async () => {
      const m = await import("../src/lib/takedown/store.js");
      m.recordTakedown({ kind: "event", id: "ev_modes_01", reason: "other", by: "test" });
      m.restoreTakedown("event", "ev_modes_01", "test", "over");
      m.recordTakedown({ kind: "event", id: "ev_modes_02", reason: "other", by: "test" });
      assert.equal(readdirSync(join(dataDir, "takedowns")).length, 2, "one down, and the folder of what was put back");
    },
  },
  {
    store: "auth/revocation",
    drive: async () => {
      const m = await import("../src/lib/auth/revocation.js");
      m.revokeSession("nonce-1", new Date(Date.now() + 3_600_000).toISOString());
    },
  },
  {
    store: "auth/device-grants",
    drive: async () => {
      const m = await import("../src/lib/auth/device-grants.js");
      const sh = await import("@woco/shared");
      const { Wallet } = await import("ethers");
      const owner = Wallet.createRandom();
      const grant = {
        parent: OWNER,
        grantee: Wallet.createRandom().address.toLowerCase(),
        credentialTag: BYTES32,
        issuedAt: Math.floor(Date.now() / 1000),
        nonce: BYTES32,
      };
      const grantSig = await owner.signTypedData(
        sh.DEVICE_GRANT_DOMAIN,
        sh.DEVICE_GRANT_TYPES as unknown as Record<string, Array<{ name: string; type: string }>>,
        grant,
      );
      const r = await m.submitDeviceGrant(OWNER, { grant, grantSig }, async () => true);
      if (!r.ok) throw new Error(`device grant not written: ${r.refusal}`);
    },
  },
  {
    store: "safe-gas/monthly-changes",
    drive: async () => {
      const m = await import("../src/lib/safe-gas/monthly-changes.js");
      new m.MonthlyChanges({ add: 1, removal: 1 }, 1_000).record(OWNER, "add", Date.now());
    },
  },
  {
    store: "issuer/binding",
    drive: async () => {
      const m = await import("../src/lib/issuer/binding.js");
      const sh = await import("@woco/shared");
      const { privateKey, address } = sh.deriveIssuingKey(BYTES32, 0);
      const sig = sh.signPersonalMessage(sh.buildIssuerBindingMessage(OWNER, 0), privateKey);
      m.verifyAndPinIssuerBinding(OWNER, { issuer: address, gen: 0, sig }, [address], "event-create");
    },
  },
  {
    store: "event/feed-signer-record",
    drive: async () => {
      const m = await import("../src/lib/event/feed-signer-record.js");
      m.recordEventFeedSigner("store-modes-event", OWNER, OWNER);
    },
  },
  {
    store: "issuer/registry",
    drive: async () => {
      const m = await import("../src/lib/issuer/registry.js");
      const sh = await import("@woco/shared");
      const feeds = await import("../src/lib/swarm/feeds.js");
      feeds.__feedWriteTestHooks.setBaseBackoffMs(1);
      const { Wallet } = await import("ethers");
      const wallet = new Wallet(`0x${"07".repeat(32)}`);
      const parent = wallet.address.toLowerCase();
      const { privateKey, address } = sh.deriveIssuingKey(BYTES32, 0);
      const base = {
        parent, issuer: address, gen: 0,
        certLogOwner: sh.ZERO_ADDRESS, reason: "seed", issuedAt: "2026-09-01T12:00:00Z",
      };
      const parentSig = await wallet.signTypedData(
        { ...sh.ISSUER_REGISTRY_DOMAIN },
        sh.ISSUER_STATEMENT_TYPES as never,
        base,
      );
      await m.relayIssuerStatement(parent, {
        format: "woco.issuer-statement.v1",
        ...base,
        parentSig,
        bindingSig: sh.signPersonalMessage(sh.buildIssuerBindingMessage(parent, 0), privateKey),
      });
    },
  },
  {
    // The store caught at 0644 in production: three files, two of them in
    // subdirectories the writer creates itself.
    store: "checkin/store",
    drive: async () => {
      const m = await import("../src/lib/checkin/store.js");
      m.issueDoorPass("event-1", Math.floor(Date.now() / 1000) + 3600);
      m.storeRoster("event-1", { iv: "aa", ciphertext: "bb", updatedAt: new Date().toISOString() });
      m.mergeCheckins("event-1", [
        { seriesId: "series-1", edition: 1, at: new Date().toISOString(), deviceId: "dev-1", method: "scan" },
      ]);
    },
  },
  {
    // Door entries (live door attendee list): a directory the writer creates itself.
    store: "checkin/door-entries",
    drive: async () => {
      const m = await import("../src/lib/checkin/door-entries.js");
      m.startDoorEntries("event-1", "e".repeat(32), "ab".repeat(1216));
      m.removeDoorEntries("event-1", [{ seriesId: "series-1", edition: 1 }]);
    },
  },
  {
    // Held tickets (#983): one file per sale in a directory the writer creates itself.
    store: "ticket-hold/store",
    drive: async () => {
      const m = await import("../src/lib/ticket-hold/store.js");
      const { deriveXWingKeypairFromSeed } = await import("@woco/shared/crypto/xwing");
      const key = deriveXWingKeypairFromSeed("0x" + "4d".repeat(32)).publicKey;
      const held = await m.holdTickets(
        { sessionId: "cs_test_modes00000001", eventId: "event-1", seriesId: "series-1", orderKeyRef: "ab".repeat(32), tickets: [{ edition: 1, qrContent: "q" }] },
        async () => key,
      );
      assert.equal(held, true, "the copy must actually land for its mode to be checked");
    },
  },
  {
    store: "domains/service",
    drive: async () => {
      const m = await import("../src/lib/domains/service.js");
      // `.test` never resolves and detectProvider swallows the DNS failure.
      await m.registerDomain("example.test", { siteId: "site-1" }, "feed-1", "hash-1", OWNER);
    },
  },
  {
    store: "etherna/batches",
    drive: async () => {
      const m = await import("../src/lib/etherna/batches.js");
      const now = new Date().toISOString();
      m.saveUserBatch(OWNER, {
        batchId: "batch-1",
        depth: 20,
        ttlDays: 30,
        purchasedAt: now,
        expiresAt: now,
        paidUntil: now,
        gateway: "https://gateway.etherna.io",
      });
    },
  },
  {
    store: "etherna/relay-ledger",
    drive: async () => {
      const m = await import("../src/lib/etherna/relay-ledger.js");
      m.noteFailover("ab".repeat(32), "cd".repeat(20), "ef".repeat(32), OWNER);
    },
  },
  {
    store: "event/listing-state",
    drive: async () => {
      const m = await import("../src/lib/event/listing-state.js");
      m.setListed("event-1", true);
    },
  },
  {
    store: "event/onchain-registry",
    drive: async () => {
      const m = await import("../src/lib/event/onchain-registry.js");
      m.recordOnChainEventId("event-1", "series-1", BYTES32);
      m.recordPendingRegistration("event-1", "series-2", { txHash: BYTES32, nonce: 1, chainId: 421614 });
    },
  },
  {
    store: "event/reservation-store",
    drive: async () => {
      const m = await import("../src/lib/event/reservation-store.js");
      await m.reserve("event-1", "series-1", 1, async () => 10);
    },
  },
  {
    store: "gate/store",
    drive: async () => {
      const m = await import("../src/lib/gate/store.js");
      m.bindTicket({ seriesId: "series-1", edition: 1, eventId: "event-1", parentAddress: OWNER, route: "claim" });
    },
  },
  {
    store: "marketing/consumed-webhook-events",
    drive: async () => {
      const m = await import("../src/lib/marketing/consumed-webhook-events.js");
      m.checkAndConsumeWebhookEvent("msg_1");
    },
  },
  {
    store: "marketing/send-cap",
    drive: async () => {
      const m = await import("../src/lib/marketing/send-cap.js");
      m.recordSend(OWNER, 1);
    },
  },
  {
    store: "marketing/sending-domain-store",
    drive: async () => {
      const m = await import("../src/lib/marketing/sending-domain-store.js");
      const now = new Date().toISOString();
      m.putDomain(OWNER, {
        resendDomainId: "rd_1",
        domain: "example.test",
        fromLocalPart: "hello",
        status: "pending",
        records: [],
        createdAt: now,
        updatedAt: now,
      });
    },
  },
  {
    store: "payment/quote",
    drive: async () => {
      const m = await import("../src/lib/payment/quote.js");
      m.consumeQuote("quote-1");
    },
  },
  {
    store: "payment/tx-registry",
    drive: async () => {
      const m = await import("../src/lib/payment/tx-registry.js");
      m.checkAndConsumeTxHash(BYTES32);
    },
  },
  {
    store: "shop/quote",
    drive: async () => {
      const m = await import("../src/lib/shop/quote.js");
      m.consumeShopQuote("shop-quote-1");
    },
  },
  {
    store: "stripe/accounts",
    drive: async () => {
      const m = await import("../src/lib/stripe/accounts.js");
      m.setStripeAccount(OWNER, "acct_1", false, "gbp");
    },
  },
  {
    store: "campaign/referral-arm",
    drive: async () => {
      const m = await import("../src/lib/campaign/referral-arm.js");
      m.armReferral(OWNER, "0x2222222222222222222222222222222222222222", OWNER);
    },
  },
  {
    store: "stripe/payout-intents",
    drive: async () => {
      const m = await import("../src/lib/stripe/payout-intents.js");
      m.saveIntent({
        stripeAccountId: "acct_1",
        currency: "gbp",
        sessionIds: ["cs_1"],
        forcedSessionIds: [],
        amount: 1000,
        idempotencyKey: "key-1",
        createdAt: new Date().toISOString(),
      });
    },
  },
  {
    store: "stripe/pending-refunds",
    drive: async () => {
      const m = await import("../src/lib/stripe/pending-refunds.js");
      m.recordPendingRefund({
        sessionId: "cs_1",
        paymentIntentId: "pi_1",
        reason: "test",
        metadata: {},
        error: "stripe down",
      });
    },
  },
  {
    store: "event/cancellations",
    drive: async () => {
      const m = await import("../src/lib/event/cancellations.js");
      m.recordCancellation({ eventId: "ev_1", by: "ops:test", feeReturned: false });
    },
  },
  {
    store: "stripe/ticket-sales",
    drive: async () => {
      const m = await import("../src/lib/stripe/ticket-sales.js");
      m.recordSaleStub({
        sessionId: "cs_1",
        paymentIntentId: "pi_1",
        connectedAccountId: "acct_1",
        quantity: 1,
        amountTotal: 1000,
        currency: "gbp",
      });
    },
  },
  {
    store: "stripe/payout-ledger",
    drive: async () => {
      const m = await import("../src/lib/stripe/payout-ledger.js");
      m.recordHeld({
        sessionId: "cs_1",
        stripeAccountId: "acct_1",
        organiserAddress: OWNER,
        kind: "event",
        currency: "gbp",
        grossAmount: 1000,
        releaseAfter: new Date().toISOString(),
      });
    },
  },
  {
    store: "campaign/earnings-journal",
    drive: async () => {
      const m = await import("../src/lib/campaign/earnings-journal.js");
      m.appendJournal({ kind: "withhold", id: "rw_1", scope: "sale", key: "cs_1", reason: "test", by: "ops", at: new Date().toISOString() });
    },
  },
  {
    store: "stripe/requirement-nudge",
    drive: async () => {
      const m = await import("../src/lib/stripe/requirement-nudge.js");
      const now = new Date().toISOString();
      m.setNudgeState("acct_1", { signature: "sig", firstDueAt: now, lastNotifiedAt: now });
    },
  },
  {
    store: "stripe/session-registry",
    drive: async () => {
      const m = await import("../src/lib/stripe/session-registry.js");
      m.checkAndConsumeSession("cs_1");
    },
  },
  {
    store: "swarm/storage-ledger",
    drive: async () => {
      const m = await import("../src/lib/swarm/storage-ledger.js");
      m.recordUpload(OWNER, { ref: "ab".repeat(32), bytes: 1, kind: "test", batchId: "batch-1", target: "wocoBee" });
    },
  },
  {
    store: "swarm/stored-addresses",
    drive: async () => {
      const m = await import("../src/lib/swarm/stored-addresses.js");
      const { xwing } = await import("@woco/shared/crypto/xwing");
      const before = { batch: process.env.ETHERNA_PLATFORM_BATCH, key: process.env.STORED_ADDRESSES_SEAL_KEY };
      process.env.ETHERNA_PLATFORM_BATCH = "cd".repeat(32);
      process.env.STORED_ADDRESSES_SEAL_KEY = Buffer.from(xwing.keygen(new Uint8Array(32).fill(7)).publicKey).toString("hex");
      try {
        m.noteStored({ kind: "soc", address: "ab".repeat(32), batchId: "cd".repeat(32) });
        await m.flushStoredAddresses();
      } finally {
        if (before.batch === undefined) delete process.env.ETHERNA_PLATFORM_BATCH;
        else process.env.ETHERNA_PLATFORM_BATCH = before.batch;
        if (before.key === undefined) delete process.env.STORED_ADDRESSES_SEAL_KEY;
        else process.env.STORED_ADDRESSES_SEAL_KEY = before.key;
      }
      assert.equal(readdirSync(join(dataDir, "stored-addresses")).length, 1, "the case wrote its file");
    },
  },
];

/** Already-blamed paths, so one loose store fails one test and not every test after it. */
const reported = new Set<string>();

for (const c of CASES) {
  test(`${c.store} creates its store owner-only`, async () => {
    await c.drive();
    // The whole tree, not just this store's file: earlier cases have already
    // passed, so a NEW offender belongs to the store just driven — including
    // files it names itself, like the per-event check-in rosters.
    const fresh = looseModes(dataDir).filter((p) => !reported.has(p));
    for (const p of fresh) reported.add(p);
    assert.deepEqual(fresh, []);
  });
}

test(".data itself is owner-only, created by the first store that needed it", () => {
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
});

/**
 * The stores an operator reads by hand (`docs/NEXT.md`: "ledger = docker compose
 * exec server cat .data/storage-ledger.json") stay indented. Moving a store onto
 * a shared writer must not silently reformat its file.
 */
test("the hand-read stores keep their indentation, and the machine-read ones stay compact", () => {
  assert.match(readFileSync(join(dataDir, "storage-ledger.json"), "utf-8"), /\n {2}"0x/);
  assert.match(readFileSync(join(dataDir, "stripe-accounts.json"), "utf-8"), /\n {2}"0x/);
  assert.doesNotMatch(readFileSync(join(dataDir, "consumed-stripe-sessions.json"), "utf-8"), /\n/);
});

// ---------------------------------------------------------------------------
// 2. The ratchet
// ---------------------------------------------------------------------------

/**
 * Raw write primitives, matched on the CALL rather than the import, so the style
 * a new async store would naturally use — `import { writeFile } from
 * "node:fs/promises"` — is caught as readily as `fs.writeFile(`. An earlier
 * version keyed on the `fs.` prefix and would have missed it; `domains/service.ts`
 * was one import-rename away from slipping through.
 *
 * `openSync` is here because that is how a store would hand-roll its way around
 * `writeFileSync` and still create a 0644 file. A renamed import
 * (`writeFileSync as wf`) still slips, but that is sabotage, not an accident.
 */
const RAW_WRITE = /\b(writeFileSync|appendFileSync|writeFile|appendFile|openSync|createWriteStream)\s*\(/;

/**
 * Every file allowed to write bytes itself, and why. A new entry here is a
 * deliberate decision to opt out of the 0600 guarantee — not a formality.
 */
const ALLOWED: Record<string, string> = {
  "lib/marketing/persist.ts": "the implementation — openSync + fchmod IS the guarantee",
  "lib/email/broadcast-jobs.ts": "sealed recipient chunks are ciphertext, not JSON, and pass mode 0600 explicitly",
};

/** Comments talk about `writeFileSync` a lot; only code counts. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("no module writes files itself — writeJsonAtomic is the only way into .data", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const offenders: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".ts") && RAW_WRITE.test(stripComments(readFileSync(p, "utf-8")))) {
        offenders.push(relative(srcRoot, p));
      }
    }
  };
  walk(srcRoot);

  assert.deepEqual(
    offenders.sort(),
    Object.keys(ALLOWED).sort(),
    "a module writes files directly. Use writeJsonAtomic — or, if it genuinely " +
      "cannot, add it to ALLOWED with the reason. Stale entries belong here too: " +
      "a file that stopped writing must leave the list.",
  );
});
