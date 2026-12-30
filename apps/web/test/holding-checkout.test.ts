/**
 * The signed-in checkout (spec-receipt-note 5.1, slice 3c PR 3):
 * - the order's secret is made here, sealed to the account's CURRENT order key and never
 *   sent in the clear; what is sent is exactly what the server's own parser accepts, and
 *   the account's collection opens it;
 * - asking nothing: no key to hand, a half-done upgrade, a slow or failing key - no
 *   request, and the sale goes on as before;
 * - the key comes from the seed, or from the public record an unlock left - accepted
 *   only while a fresh anchor read equals the ring it was confirmed under ("no ring" only
 *   when the anchor also says none; Fable condition 4);
 * - back from paying, the collection runs forced, waits its turn, and tries again while
 *   the sale is still being issued;
 * - the buying flow's words (owner, 2026-11-25), pinned on source.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { holdingPublicValues, holdingPickupId } from "@woco/shared/holding/derive";
import { parseHoldingRequest } from "@woco/shared/holding/request";
import { inOrder } from "./order.ts";

// --- minimal in-memory IndexedDB, as identity-seed.test.ts ----------------------
function installFakeIndexedDB() {
  const data = new Map<string, unknown>();
  const stores = new Set<string>();
  const fire = (req: Record<string, unknown>, result?: unknown) =>
    queueMicrotask(() => {
      req.result = result;
      (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
    });
  const objectStore = () => ({
    get: (k: string) => { const req: Record<string, unknown> = {}; fire(req, data.has(k) ? data.get(k) : undefined); return req; },
    put: (v: unknown, k: string) => { const req: Record<string, unknown> = {}; data.set(k, v); fire(req); return req; },
    delete: (k: string) => { const req: Record<string, unknown> = {}; data.delete(k); fire(req); return req; },
    clear: () => { const req: Record<string, unknown> = {}; data.clear(); fire(req); return req; },
  });
  const db = {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore: (n: string) => { stores.add(n); return {}; },
    transaction: () => ({ objectStore }),
    onclose: null,
  };
  (globalThis as { indexedDB?: unknown }).indexedDB = {
    open: () => {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        req.result = db;
        (req.onupgradeneeded as ((e: unknown) => void) | undefined)?.({ target: req });
        (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
      });
      return req;
    },
  };
}
installFakeIndexedDB();

const { writePublicKeys, readPublicOrderKey, readPublicFeedSignerAddress } = await import("../src/lib/auth/identity-seed.ts");
const { publicOrderRecordOf, acceptOrderSealKey, orderSealKeyFor } = await import("../src/lib/holding/order-seal-key.ts");
type PublicOrderKeyRecord = Awaited<ReturnType<typeof publicOrderRecordOf>>;
const { checkoutHoldingRequest, CHECKOUT_HOLDING_BOUND_MS } = await import("../src/lib/holding/checkout-holding.ts");
const { holdingGenKeysOf } = await import("../src/lib/holding/account-copy.ts");
const { openSaleSecret, afterPurchase, AFTER_PURCHASE_RETRY_MS } = await import("../src/lib/holding/collect.ts");
const { ifLockFree, whenLockFree } = await import("../src/lib/utils/web-lock.ts");

const S0 = `0x${"51".repeat(32)}`;
const S1 = `0x${"52".repeat(32)}`;
const RING_A = "aa".repeat(32);
const RING_B = "bb".repeat(32);
const SEED_ADDR = "0x1111111111111111111111111111111111111111";
const PARENT = "0x2222222222222222222222222222222222222222";
const src = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

// ── The key: the seed's, or the record an unlock left ────────────────────────

test("an unlock's record is the current generation's order key, public half, stamped with its ring", async () => {
  const rec = await publicOrderRecordOf(S1, RING_A);
  const keys = await holdingGenKeysOf(S1);
  assert.equal(rec.orderPub, Buffer.from(keys.orderPublicKey).toString("hex"));
  assert.equal(rec.ringRef, RING_A);
  assert.match(rec.orderKeyRef, /^[0-9a-f]{64}$/);
  assert.notEqual((await publicOrderRecordOf(S0, RING_A)).orderPub, rec.orderPub, "another generation, another key");
});

test("a key is accepted only while a FRESH anchor equals its ring; 'no ring' only when the anchor also says none", async () => {
  const ringed = await publicOrderRecordOf(S1, RING_A);
  const unringed = await publicOrderRecordOf(S0, null);
  assert.ok(await acceptOrderSealKey(ringed, RING_A));
  assert.ok(await acceptOrderSealKey(unringed, null));
  for (const [rec, anchor, why] of [
    [ringed, RING_B, "the ring moved on"],
    [ringed, null, "the ring is gone"],
    [ringed, "error", "the chain did not answer"],
    [unringed, RING_A, "a ring appeared since (stricter than the cached signer's rule)"],
    [unringed, "error", "no answer is never 'none'"],
  ] as const) {
    assert.equal(await acceptOrderSealKey(rec, anchor), null, why);
  }
  // An email or Google account has no ring: no read, whatever the record says.
  assert.ok(await acceptOrderSealKey(unringed, "none"));
});

test("a damaged record is never sealed to: its key must give its own content address", async () => {
  const rec = await publicOrderRecordOf(S1, RING_A);
  const other = await publicOrderRecordOf(S0, RING_A);
  assert.equal(await acceptOrderSealKey({ ...rec, orderKeyRef: other.orderKeyRef }, RING_A), null);
  assert.equal(await acceptOrderSealKey({ ...rec, orderPub: other.orderPub }, RING_A), null);
  assert.equal(await acceptOrderSealKey({ ...rec, orderPub: rec.orderPub.slice(2) }, RING_A), null, "not a key at all");
});

test("the record on the device: read back only for the account that wrote it, and only when well formed", async () => {
  const order = await publicOrderRecordOf(S1, RING_A);
  await writePublicKeys(SEED_ADDR, { parent: PARENT, feedSignerAddress: "0x3333333333333333333333333333333333333333", order });
  assert.deepEqual(await readPublicOrderKey(SEED_ADDR, PARENT), order);
  assert.deepEqual(await readPublicOrderKey(SEED_ADDR.toUpperCase().replace("0X", "0x"), PARENT.toUpperCase().replace("0X", "0x")), order);
  assert.equal(await readPublicOrderKey(SEED_ADDR, "0x4444444444444444444444444444444444444444"), null, "another account");
  assert.equal(await readPublicFeedSignerAddress(SEED_ADDR, PARENT), "0x3333333333333333333333333333333333333333", "the feed signer as before");
  // A record written without one (receipts off, or before this build) gives none.
  await writePublicKeys(SEED_ADDR, { parent: PARENT, feedSignerAddress: "0x3333333333333333333333333333333333333333" });
  assert.equal(await readPublicOrderKey(SEED_ADDR, PARENT), null);
  for (const bad of [
    { ...order, orderPub: order.orderPub.toUpperCase() },
    { ...order, orderKeyRef: "zz" },
    { ...order, ringRef: "aa" },
    { ...order, ringRef: undefined },
  ]) {
    await writePublicKeys(SEED_ADDR, { parent: PARENT, feedSignerAddress: "0x3333333333333333333333333333333333333333", order: bad as never });
    assert.equal(await readPublicOrderKey(SEED_ADDR, PARENT), null, JSON.stringify(Object.keys(bad)));
  }
});

// ── The request ─────────────────────────────────────────────────────────────

// ── The key finder: the store's live state in, the rule applied (Fable 3c PR 3 condition 1) ──

type Unlock = { seedAddress: string; parent: string; secretHex: string; ringRef: string | null };
type Field = "kind" | "parent" | "seedAddress";
const OTHER: Record<Field, string> = { kind: "web3", parent: "0x3333333333333333333333333333333333333333", seedAddress: "0x4444444444444444444444444444444444444444" };

function finder(o: {
  kind?: string;
  unlock?: Unlock | null;
  confirmed?: boolean;
  afterConfirm?: "relock" | "reunlock";
  record?: PublicOrderKeyRecord | null;
  anchor?: string | null | "error";
  flip?: { after: number; field: Field };
  /** `auth.confirmDoors` (5b4b-3): every way into the account holds its keys. */
  doors?: boolean;
}) {
  const calls: string[] = [];
  let accountCalls = 0;
  let unlock = o.unlock ?? null;
  const run = () =>
    orderSealKeyFor<Unlock>({
      account: () => {
        accountCalls++;
        const a: Record<Field, string> = { kind: o.kind ?? "passkey", parent: PARENT, seedAddress: SEED_ADDR };
        if (o.flip && accountCalls > o.flip.after) a[o.flip.field] = OTHER[o.flip.field];
        return a;
      },
      unlocked: () => unlock,
      keysConfirmed: async () => {
        calls.push("confirmed");
        if (o.afterConfirm === "relock") unlock = null;
        if (o.afterConfirm === "reunlock" && unlock) unlock = { ...unlock };
        return o.confirmed ?? true;
      },
      secretOf: (u) => ({ secretHex: u.secretHex, ringRef: u.ringRef }),
      readRecord: async (s, p) => (calls.push(`record ${s === SEED_ADDR && p === PARENT}`), o.record ?? null),
      readAnchor: async (p) => (calls.push(`anchor ${p === PARENT}`), o.anchor === undefined ? RING_A : o.anchor),
      doorsSealed: async () => o.doors ?? true,
    });
  return { run, calls };
}
const hex = (k: Uint8Array | null) => (k ? Buffer.from(k).toString("hex") : null);
const unlockOf = (secretHex: string, ringRef: string | null): Unlock => ({ seedAddress: SEED_ADDR, parent: PARENT, secretHex, ringRef });

test("passkey: the confirmed unlock's key, only while a fresh anchor equals its ring", async () => {
  const s1 = await publicOrderRecordOf(S1, RING_A);
  const f = finder({ unlock: unlockOf(S1, RING_A) });
  assert.equal(hex(await f.run()), s1.orderPub);
  assert.deepEqual(f.calls, ["confirmed", "anchor true"], "the unlock's own key: the record is not read");
  for (const [anchor, why] of [[RING_B, "the ring moved"], ["error", "no answer"], [null, "the anchor says no ring"]] as const) {
    assert.equal(await finder({ unlock: unlockOf(S1, RING_A), anchor }).run(), null, why);
  }
  const s0 = await publicOrderRecordOf(S0, null);
  assert.equal(hex(await finder({ unlock: unlockOf(S0, null), anchor: null }).run()), s0.orderPub, "no ring, and the anchor agrees");
  assert.equal(await finder({ unlock: unlockOf(S0, null), anchor: RING_A }).run(), null, "a ring has been made since");
});

test("passkey: unconfirmed, locked, relocked meanwhile or another account's unlock - the record, under the same rule", async () => {
  const onDevice = await publicOrderRecordOf(S0, RING_A);
  const cases: [string, Parameters<typeof finder>[0]][] = [
    ["generation not confirmed", { unlock: unlockOf(S1, RING_A), confirmed: false }],
    ["locked", { unlock: null }],
    ["relocked while confirming", { unlock: unlockOf(S1, RING_A), afterConfirm: "relock" }],
    ["unlocked again while confirming", { unlock: unlockOf(S1, RING_A), afterConfirm: "reunlock" }],
    ["another seed's unlock", { unlock: { ...unlockOf(S1, RING_A), seedAddress: OTHER.seedAddress } }],
    ["another account's unlock", { unlock: { ...unlockOf(S1, RING_A), parent: OTHER.parent } }],
  ];
  for (const [why, o] of cases) {
    const f = finder({ ...o, record: onDevice });
    assert.equal(hex(await f.run()), onDevice.orderPub, why);
    assert.ok(f.calls.includes("record true") && f.calls.includes("anchor true"), why);
    assert.equal(await finder({ ...o, record: onDevice, anchor: RING_B }).run(), null, `${why}: the ring moved`);
    assert.equal(await finder({ ...o, record: onDevice, anchor: "error" }).run(), null, `${why}: no answer`);
  }
  assert.equal(await finder({ unlock: null, record: null }).run(), null, "no record on this device");
});

test("only an account every way into which holds its keys: an email door's key comes from a signature, so it is never sealed to - nothing read", async () => {
  // Its seed is keccak256 of one deterministic signature, whose public key every session shows: a secret sealed to it
  // could be opened by anyone who can break that key, for as long as the box is stored. Such a buyer gets the emailed
  // receipt instead (the server's guest plan: a random secret in the email link). 5b4b-3: asked of the ACCOUNT
  // (`doorsSealed`), never of the sign-in kind - a passkey sign-in on an account whose email door is still on is refused
  // too, and the kind alone decides nothing (owner rule (a)).
  for (const kind of ["passkey", "web3auth", "web3"]) {
    const f = finder({ kind, doors: false, unlock: unlockOf(S1, RING_A), record: await publicOrderRecordOf(S0, RING_A) });
    assert.equal(await f.run(), null, kind);
    assert.deepEqual(f.calls, [], `${kind}: no key check, record or anchor read`);
  }
  const s1 = await publicOrderRecordOf(S1, RING_A);
  assert.equal(hex(await finder({ kind: "web3auth", unlock: unlockOf(S1, RING_A) }).run()), s1.orderPub, "the kind is not a gate");
});

test("the doors are read before anything else, fresh, from the store", () => {
  const src = readFileSync(new URL("../src/lib/holding/order-seal-key.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function orderSealKeyFor"));
  assert.match(fn, /if \(!\(await d\.doorsSealed\(\)\) \|\| !same\(\)\) return null;/);
  inOrder(fn, "d.doorsSealed()", "d.unlocked()", "before the unlock is looked at");
  assert.doesNotMatch(fn, /"passkey"/, "no kind test");
});

test("never another account's key: a switch at any wait gives nothing", async () => {
  // How often each path reads the account: at the start, then after every wait (the doors' read included).
  const paths: [string, Parameters<typeof finder>[0], number][] = [
    ["passkey unlock", { unlock: unlockOf(S1, RING_A) }, 5],
    ["passkey record", { unlock: null, record: await publicOrderRecordOf(S0, RING_A) }, 5],
  ];
  for (const [path, o, reads] of paths) {
    for (const field of ["kind", "parent", "seedAddress"] as const) {
      for (let after = 1; after < reads; after++) {
        assert.equal(await finder({ ...o, flip: { after, field } }).run(), null, `${path}: ${field} changed after read ${after}`);
      }
      assert.ok(await finder({ ...o, flip: { after: reads, field } }).run(), `${path}: unchanged until it returned`);
    }
  }
});

const keyOf = async (secretHex: string) => (await holdingGenKeysOf(secretHex)).orderPublicKey;

test("the request: the server's parser accepts it, and the account's own collection opens its secret", async () => {
  const pub = await keyOf(S1);
  for (const n of [1, 3]) {
    const q = await checkoutHoldingRequest(n, { sealKey: async () => pub, paused: () => false });
    assert.ok(q, `an order of ${n}`);
    assert.deepEqual(parseHoldingRequest(q, n), q, "exactly what the server keeps");
    // Opened with the generation it was sealed to - and with that one only.
    const r = await openSaleSecret({ pickupId: q.pickupId, sealedR: q.sealedR }, [await holdingGenKeysOf(S0), await holdingGenKeysOf(S1)]);
    assert.ok(r);
    assert.equal(holdingPickupId(r), q.pickupId);
    const pv = holdingPublicValues(r, n);
    assert.deepEqual([q.holders, q.answerKeys, q.nkCommit, q.pickupSigner], [pv.holders, pv.answerKeys, pv.nkCommit, pv.pickupSigner]);
    assert.equal(await openSaleSecret({ pickupId: q.pickupId, sealedR: q.sealedR }, [await holdingGenKeysOf(S0)]), null);
    // The secret itself is nowhere in what is sent.
    assert.doesNotMatch(JSON.stringify(q), new RegExp(Buffer.from(r).toString("hex")));
  }
  const a = await checkoutHoldingRequest(1, { sealKey: async () => pub, paused: () => false });
  const b = await checkoutHoldingRequest(1, { sealKey: async () => pub, paused: () => false });
  assert.notEqual(a!.pickupId, b!.pickupId, "a fresh secret every time");
});

test("asking nothing: no key, a half-done upgrade, a failure or a slow key - no request, never a throw", async () => {
  const pub = await keyOf(S1);
  let asked = 0;
  assert.equal(await checkoutHoldingRequest(1, { sealKey: async () => (asked++, pub), paused: () => true }), null);
  assert.equal(asked, 0, "paused: the key is not even looked for");
  let calls = 0;
  assert.equal(await checkoutHoldingRequest(1, { sealKey: async () => pub, paused: () => calls++ > 0 }), null, "an upgrade begun while the key was found");
  assert.equal(await checkoutHoldingRequest(1, { sealKey: async () => null, paused: () => false }), null);
  assert.equal(await checkoutHoldingRequest(1, { sealKey: async () => { throw new Error("no"); }, paused: () => false }), null);
  assert.equal(await checkoutHoldingRequest(1, { sealKey: async () => new Uint8Array(12), paused: () => false }), null, "not a key");
  for (const n of [0, 101, 1.5]) {
    assert.equal(await checkoutHoldingRequest(n, { sealKey: async () => pub, paused: () => false }), null, String(n));
  }
  const t0 = Date.now();
  const slow = await checkoutHoldingRequest(1, { sealKey: () => new Promise((r) => setTimeout(() => r(pub), 2_000)), paused: () => false, boundMs: 50 });
  assert.equal(slow, null);
  assert.ok(Date.now() - t0 < 1_500, "Pay does not wait past the bound");
  assert.ok(CHECKOUT_HOLDING_BOUND_MS <= 5_000);
});

// ── Back from paying ─────────────────────────────────────────────────────────

type Report = { saved: number; erased: number; left: number; skipped: number; done: boolean; awaiting: number };
const report = (awaiting: number): Report => ({ saved: 0, erased: 0, left: 0, skipped: 0, done: true, awaiting });

test("after a purchase: a run now, again after each wait while a sale is still being issued, then the usual triggers", async () => {
  let runs = 0;
  const waits: number[] = [];
  const seq = [report(2), report(1), report(0), report(0)];
  await afterPurchase(async () => (runs++, seq.shift()!), async (ms) => void waits.push(ms));
  assert.equal(runs, 3);
  assert.deepEqual(waits, AFTER_PURCHASE_RETRY_MS.slice(0, 2));

  // A run that does not happen (no keys here, no session) ends it.
  let n = 0;
  await afterPurchase(async () => (n++, null), async () => assert.fail("no wait"));
  assert.equal(n, 1);

  // Bounded: still being issued after every try - it stops and leaves it to the next trigger.
  let tries = 0;
  const w: number[] = [];
  await afterPurchase(async () => (tries++, report(1)), async (ms) => void w.push(ms));
  assert.equal(tries, AFTER_PURCHASE_RETRY_MS.length + 1);
  assert.deepEqual(w, [...AFTER_PURCHASE_RETRY_MS]);

  // The live one: forced, through the same lock-respecting run - and one waiting per account per tab, at most.
  const live = src("../src/lib/holding/collect-live.ts");
  assert.match(live, /await afterPurchase\(\(\) => collectInBackground\(\{ force: true \}\)\);/);
  assert.match(live, /if \(forcedWaiting\.has\(parent\)\) return \{ ran: false \};\s*forcedWaiting\.add\(parent\);\s*try \{[\s\S]*?\} finally \{\s*forcedWaiting\.delete\(parent\);/);
});

test("a forced run waits for the one going and runs after it; an ordinary one is still dropped meanwhile", async () => {
  const order: string[] = [];
  let release!: () => void;
  const holder = ifLockFree("t:collect", () => new Promise<void>((r) => { order.push("first"); release = r; }), { locks: null });
  await new Promise((r) => setTimeout(r, 0));
  const queued = whenLockFree("t:collect", async () => void order.push("forced"), { locks: null, pollMs: 5 });
  assert.deepEqual(await ifLockFree("t:collect", async () => order.push("dropped"), { locks: null }), { ran: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["first"], "the forced run waits");
  release();
  await holder;
  await queued;
  assert.deepEqual(order, ["first", "forced"]);
  // And while the forced one holds it, an ordinary run is dropped.
  let open!: () => void;
  const forced = whenLockFree("t:collect", () => new Promise<void>((r) => (open = r)), { locks: null });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(await ifLockFree("t:collect", async () => 1, { locks: null }), { ran: false });
  open();
  await forced;
});

// ── The wiring and the words (source) ────────────────────────────────────────

const CLAIM = src("../src/lib/attendee/events/ClaimButton.svelte");
const PANEL = src("../src/lib/attendee/events/claim/StripePayPanel.svelte");
const STORE = src("../src/lib/auth/auth-store.svelte.ts");
const PURCHASED = src("../src/lib/attendee/events/EventPurchased.svelte");
const LOGIN = src("../src/lib/components/auth/LoginModal.svelte");
const LIVE = src("../src/lib/holding/checkout-holding.ts");

test("checkout sends a request only for a signed-in buyer with receipts on, made beside the order's sealing", () => {
  // Any failure on the way - the module, the store - is "no request", never a failed Pay.
  assert.match(CLAIM, /linkAccount && FEATURES\.holdingReceiptsAllowed\s*\? import\("\.\.\/\.\.\/holding\/checkout-holding\.js"\)\.then\(\(m\) => m\.liveCheckoutHolding\(clickedQuantity\)\)\.catch\(\(\) => null\)\s*: Promise\.resolve\(null\);/, "for the number pressed, not the one on screen after the hold wait");
  const live = LIVE.slice(LIVE.indexOf("export async function liveCheckoutHolding("));
  assert.match(live, /\} catch \(e\) \{\s*console\.warn\("\[receipts\] this sale goes on without a receipt:", e\);\s*return null;\s*\}/);
  const pay = CLAIM.slice(CLAIM.indexOf("async function handleStripeCheckout()"));
  inOrder(pay, "const holdingPrep", "sealBoxJson(", "started before the order is sealed");
  inOrder(pay, "const holding = await holdingPrep;", "await createCheckoutSession({");
  assert.match(pay, /\.\.\.\(holding \? \{ holding \} : \{\}\),/);
  assert.match(src("../src/lib/api/stripe.ts"), /\.\.\.\(params\.holding && params\.linkAccount \? \{ holding: params\.holding \} : \{\}\),/);
  // The live wiring: the flag, a session already here, the account re-checked, the upgrade pause.
  assert.match(live, /^export async function liveCheckoutHolding\(quantity: number\): Promise<HoldingRequestV1 \| null> \{\s*if \(!FEATURES\.holdingReceiptsAllowed\) return null;/);
  assert.match(live, /if \(!auth\.isAuthenticated\) return null;/);
  assert.match(LIVE, /paused: \(\) => auth\.parent\?\.toLowerCase\(\) !== parent \|\| receiptSavesPaused\(parent, auth\.kind\),/);
  assert.match(LIVE, /sealKey: \(\) => auth\.orderSealKey\(\),/);
});

test("the store finds the key asking nothing, and writes the record only with receipts on", () => {
  const key = STORE.slice(STORE.indexOf("async function _orderSealKeyIfPresent("), STORE.indexOf("\n}\n", STORE.indexOf("async function _orderSealKeyIfPresent(")));
  assert.doesNotMatch(key, /ensureAccountSetup|ensureSession|ensureIdentitySeed|ensureOrganiserUnlock|loginRequest|prompt: true|_freshMainPasskey/, "never a prompt");
  // The live state handed to `orderSealKeyFor` (behaviour tested above).
  assert.match(key, /return orderSealKeyFor\(\{/);
  assert.match(key, /account: \(\) => \(\{ kind: _kind, parent: _parent, seedAddress: _getSeedAddress\(\) \}\),/);
  assert.doesNotMatch(key, /seedIfPresent|bringSeed|_seedIfPresent/, "no email/Google seed: passkey accounts only");
  assert.match(key, /unlocked: \(\) => \{\s*_expireUnlockIfDue\(\);\s*return _unlocked;\s*\},/);
  assert.match(key, /keysConfirmed: \(\) => _currentKeysConfirmed\(\),/);
  assert.match(key, /doorsSealed: \(\) => _confirmDoors\(\{ fresh: true \}\),/, "the doors read fresh at each checkout");
  assert.match(key, /secretOf: \(u\) => \(\{ secretHex: currentSecretOf\(u\.seed, u\.chain\), ringRef: u\.chain\?\.ringRef \?\? null \}\),/);
  assert.match(key, /readRecord: \(seedAddress, parent\) => readPublicOrderKey\(seedAddress, parent\),/);
  assert.match(key, /readAnchor: \(parent\) => _readAnchor\(parent, \{ fresh: true \}\),/, "a FRESH anchor read");
  const write = STORE.slice(STORE.indexOf("async function _writePublicRecord("), STORE.indexOf("\n}\n", STORE.indexOf("async function _writePublicRecord(")));
  assert.match(write, /if \(!FEATURES\.holdingReceiptsAllowed\) \{\s*await writePublicKeys\(u\.seedAddress, \{ parent: u\.parent, feedSignerAddress \}\);\s*return;/, "off: as before");
  assert.match(write, /if \(!current\(\)\) return;\s*await writePublicKeys\(u\.seedAddress, \{ parent: u\.parent, feedSignerAddress, order \}\);/);
  assert.match(STORE, /void _writePublicRecord\(u, signer\.address, current\)/);
  // Never pulled into the eager bundle, nor the sites' (the store is shared).
  assert.doesNotMatch(STORE, /^import [^;]*holding\/(order-seal-key|checkout-holding)/m);
});

test("back from paying signed in, the collection is asked for, by the app's purchased page only", () => {
  assert.match(PURCHASED, /if \(FEATURES\.holdingReceiptsAllowed && _stash\.linked\) auth\.collectReceiptsAfterPurchase\(\);/);
  const after = STORE.slice(STORE.indexOf("function collectReceiptsAfterPurchase("));
  assert.match(after, /if \(!_receiptCollector \|\| !FEATURES\.holdingReceiptsAllowed\) return;/);
  assert.match(after, /m\.collectAfterPurchase\(\)/);
  // After the sign-in restored on the fresh page load (bounded), never before it.
  assert.match(after, /if \(!_ready && Date\.now\(\) - since < AFTER_PURCHASE_READY_WAIT_MS\) \{\s*setTimeout\(go, 250\);\s*return;\s*\}/);
});

test("signed out in the app: 'Sign in' or 'Continue as guest' first, in the buyer's words only", () => {
  assert.match(CLAIM, /const signInStep = \$derived\(FEATURES\.holdingReceiptsAllowed && loginRequest\.available && !linked && !guestChosen\);/);
  assert.match(CLAIM, /await requireAccountForAction\(\{ context: "checkout" \}\);/);
  const step = PANEL.slice(PANEL.indexOf("{#if signInStep}"), PANEL.indexOf("{:else}", PANEL.indexOf("{#if signInStep}")));
  assert.match(step, />Sign in to save this ticket to your WoCo account</);
  assert.match(step, /<button class="pay-guest" disabled=\{soldOut\} onclick=\{onGuest\}>Continue as guest<\/button>/, "a stalled sign-in never blocks paying as a guest");
  assert.match(LOGIN, /loginRequest\.context === "checkout"\}\s*<!--[^>]*-->\s*<p class="context-sub">Sign in to save this ticket to your WoCo account\.<\/p>/);
  // Never how the account keeps it (owner, 2026-11-25).
  const words = (s: string) => s.replace(/<!--[\s\S]*?-->/g, "");
  for (const text of [words(step), words(LOGIN.slice(LOGIN.indexOf('context === "checkout"'), LOGIN.indexOf("</p>", LOGIN.indexOf('context === "checkout"'))))]) {
    assert.doesNotMatch(text, /passkey|receipt|keys?\b|private|sealed/i);
  }
  // The email box waits for "Continue as guest"; the marketing choice stays where it was.
  assert.match(CLAIM, /showEmailInput=\{!hasEmailField && !signInStep\}/);
  // Wallet sign-in is off: no copy offers it.
  assert.doesNotMatch(CLAIM, /sign in with a wallet/);
});
