/**
 * The routes a Safe account session reaches (Phase 5, slice 5a; Fable consult 12-03, answers 2-4).
 *
 *  - POST /api/auth/safe-refresh: a fresh owner read after a change the client made. `minBlock`
 *    is a 400 unless a non-negative safe integer, and the read is never made then; a read with
 *    no code is "behind", never an object (an empty owner list would read as "removal seen");
 *    an unknown read is 503; code that is not a Safe is 409. Only a Safe owner session.
 *  - /api/auth/device-grants on the Safe stack: the owner check is the Safe owner set, and a
 *    removal floors the key through `noteSafeOwnerRemoved` with the caller's owner key.
 *  - The organiser (Stripe) gate accepts exactly the stack's account kind.
 *  - Each factory is called with the constant in index.ts only.
 *
 * Auth is a stand-in middleware that sets what `requireAuth` would; the sign-in rule itself is
 * `safe-sign-in.test.ts`. The Safe owner read is mocked at its seam.
 */

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { Wallet, type TypedDataField } from "ethers";
import {
  DEVICE_GRANT_DOMAIN,
  DEVICE_GRANT_REVOKE_TYPES,
  DEVICE_GRANT_TYPES,
  credentialTagOf,
  type DeviceGrantMessage,
} from "@woco/shared";
import { safeAccountAddress } from "@woco/shared/safe/account";
import type { SafeOwnersRead } from "@woco/shared/safe/owner-read";

const originalCwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "woco-safe-routes-"));
process.chdir(dir);
after(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});
process.env.ALLOWED_HOSTS ??= "test.woco.local";

const signer = await import("../src/lib/auth/safe-signer.js");
const store = await import("../src/lib/auth/safe-accounts.js");
const grants = await import("../src/lib/auth/device-grants.js");
const { bindTicket } = await import("../src/lib/gate/store.js");
const budget = await import("../src/lib/auth/owner-read-budget.js");
const { safeRefreshRoutes } = await import("../src/routes/safe-refresh.js");
const { deviceGrantRoutes } = await import("../src/routes/device-grants.js");
const { accountKindOf, isAccountSession } = await import("../src/lib/auth/account-kind.js");
import type { AppEnv } from "../src/types.js";
type SafeFetchResult = import("../src/lib/auth/safe-signer.js").SafeFetchResult;

const types = (t: object) => t as unknown as Record<string, TypedDataField[]>;
const newNonce = () => `0x${randomBytes(32).toString("hex")}`;
const lc = (w: Wallet) => w.address.toLowerCase();
const dep = (owners: Wallet[], block: number, threshold = 1): SafeOwnersRead => ({
  block,
  deployed: true,
  owners: owners.map(lc).sort(),
  threshold,
});

let A: Wallet;
let B: Wallet;
let C: Wallet;
let PARENT: string;
let chain: () => SafeFetchResult;
let reads: number;
let ip: string;

beforeEach(() => {
  A = Wallet.createRandom();
  B = Wallet.createRandom();
  C = Wallet.createRandom();
  PARENT = safeAccountAddress(lc(A));
  ip = `10.${randomBytes(3).join(".")}`;
  signer._resetSafeSignerForTests();
  rmSync(join(dir, ".data"), { recursive: true, force: true });
  store._resetSafeAccountsForTests();
  grants.__resetDeviceGrantsForTest();
  reads = 0;
  chain = () => dep([A, B], 50);
  signer._setSafeOwnersFetchForTests(async () => {
    reads++;
    return chain();
  });
});

interface Who {
  parentKind?: AppEnv["Variables"]["parentKind"];
  rank?: "owner" | "device";
  key?: Wallet | null;
}
/** What `requireAuth` sets, without the signed request: the sign-in rule is tested elsewhere. */
function standIn(who: () => Who): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const w = who();
    const raw = await c.req.text();
    try {
      c.set("body", raw.length > 0 ? JSON.parse(raw) : {});
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    c.set("parentAddress", PARENT);
    c.set("parentKind", "parentKind" in w ? w.parentKind : "safe");
    c.set("sessionRank", w.rank ?? "owner");
    const key = w.key === undefined ? A : w.key;
    c.set("delegationSigner", key ? lc(key) : undefined);
    await next();
  };
}

let who: Who = {};
const app = new Hono<AppEnv>();
app.route("/api/auth/safe-refresh", safeRefreshRoutes(standIn(() => who)));
app.route("/api/auth/device-grants", deviceGrantRoutes("safe", standIn(() => who)));

async function post(path: string, body: string) {
  const r = await app.request(path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body });
  return { status: r.status, retryAfter: r.headers.get("retry-after"), json: (await r.json()) as Record<string, any> };
}
const refresh = (body: unknown) => post("/api/auth/safe-refresh", typeof body === "string" ? body : JSON.stringify(body));

// ── The refresh route ───────────────────────────────────────────────────────

test("refresh: a deployed read answers its block, owners and threshold", async () => {
  who = {};
  const r = await refresh({});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json, { ok: true, data: { block: 50, owners: [lc(A), lc(B)].sort(), threshold: 1 } });
});

test("refresh: minBlock above the read = 'behind'; at or below = the read", async () => {
  who = {};
  assert.deepEqual((await refresh({ minBlock: 51 })).json, { ok: true, data: "behind" });
  assert.equal((await refresh({ minBlock: 50 })).json.data.block, 50);
  assert.equal((await refresh({ minBlock: 0 })).json.data.block, 50);
});

test("refresh: a read with no code is 'behind', with or without minBlock - never an empty owner list", async () => {
  who = {};
  chain = () => ({ block: 80, deployed: false, owners: [], threshold: 0 });
  assert.deepEqual((await refresh({ minBlock: 10 })).json, { ok: true, data: "behind" });
  assert.deepEqual((await refresh({})).json, { ok: true, data: "behind" });
});

test("refresh: an unknown read is 503 chain_unavailable; code that is not a Safe is 409 not_safe", async () => {
  who = {};
  chain = () => "error";
  const e = await refresh({});
  assert.equal(e.status, 503);
  assert.equal(e.json.code, "chain_unavailable");
  chain = () => "not-safe";
  const n = await refresh({});
  assert.equal(n.status, 409);
  assert.equal(n.json.code, "not_safe");
});

test("refresh: minBlock must be a non-negative safe integer; anything else is 400 and no read is made", async () => {
  who = {};
  for (const v of [null, "123", 1.5, -1, 2 ** 53, true, [], {}, "0x10", Number.NaN]) {
    const r = await refresh(`{"minBlock":${JSON.stringify(v)}}`);
    assert.equal(r.status, 400, `minBlock ${JSON.stringify(v)}`);
    assert.equal(r.json.code, "bad_min_block");
  }
  assert.equal(reads, 0);
});

test("refresh: a body that is not a plain object is 400 and no read is made", async () => {
  who = {};
  for (const raw of ["null", "[]", "5", '"x"', "true"]) {
    const r = await refresh(raw);
    assert.equal(r.status, 400, raw);
    assert.equal(r.json.code, "bad_request");
  }
  assert.equal(reads, 0);
});

test("refresh: only a Safe OWNER session that named its key", async () => {
  for (const w of [{ parentKind: "kernel" as const }, { parentKind: undefined }, { rank: "device" as const }, { key: null }]) {
    who = w;
    const r = await refresh({});
    assert.equal(r.status, 403, JSON.stringify(w));
    assert.equal(r.json.code, "not_safe_owner_session");
  }
  assert.equal(reads, 0);
});

test("refresh: ten a minute per account, charged before the read; the eleventh is 429 with Retry-After", async () => {
  who = {};
  for (let i = 0; i < 10; i++) assert.equal((await refresh({})).status, 200);
  const r = await refresh({});
  assert.equal(r.status, 429);
  assert.equal(r.retryAfter, "60");
  assert.equal(reads, 10);
});

test("refresh: thirty a minute per IP across accounts, charged before the read; another IP is not held back", async () => {
  who = {};
  for (let n = 0; n < 3; n++) {
    PARENT = safeAccountAddress(lc(Wallet.createRandom()));
    for (let i = 0; i < 10; i++) assert.equal((await refresh({})).status, 200, `account ${n} call ${i}`);
  }
  PARENT = safeAccountAddress(lc(Wallet.createRandom()));
  const r = await refresh({});
  assert.equal(r.status, 429);
  assert.equal(r.json.code, "rate_limited");
  assert.equal(r.retryAfter, "60");
  assert.equal(reads, 30);
  ip = `10.${randomBytes(3).join(".")}`;
  assert.equal((await refresh({})).status, 200, "the same account from another IP");
});

test("refresh: the read draws the caller's owner-read budget; spent = 503 and no read", async () => {
  who = {};
  budget._resetOwnerReadBudgetForTests();
  while (budget.takeOwnerReadBudget(ip));
  const r = await refresh({});
  assert.equal(r.status, 503);
  assert.equal(r.json.code, "chain_unavailable");
  assert.equal(reads, 0);
  budget._resetOwnerReadBudgetForTests();
});

test("refresh: the presenter is the session's owner key, so a fresh account is recorded by its first read", async () => {
  who = { key: B };
  assert.equal((await refresh({})).status, 200);
  assert.deepEqual(store.getSafeOwnerRecord(PARENT)?.owners, [lc(A), lc(B)].sort());
});

// ── Device records on the Safe stack ────────────────────────────────────────

/** `minBlock`: the block the client planned its add on (5b4b-2 PR 3b) - the chain's default read is at 50. */
async function grantBody(by: Wallet, grantee: Wallet, minBlock = 50) {
  const g: DeviceGrantMessage = {
    parent: PARENT,
    grantee: lc(grantee),
    credentialTag: credentialTagOf(new TextEncoder().encode(grantee.address)),
    issuedAt: Math.floor(Date.now() / 1000),
    nonce: newNonce(),
  };
  const grantSig = await by.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_TYPES), g);
  return JSON.stringify({ grant: g, grantSig, minBlock });
}
async function revokeBody(by: Wallet, grantee: Wallet) {
  const revoke = { parent: PARENT, grantee: lc(grantee), nonce: newNonce() };
  return JSON.stringify({ revoke, revokeSig: await by.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_REVOKE_TYPES), revoke) });
}

const unlock = () =>
  bindTicket({ seriesId: `series-${PARENT}`, edition: 1, eventId: `event-${PARENT}`, route: "claim", parentAddress: PARENT });

test("device records (safe): an owner adds one; a key off the owner set cannot", async () => {
  unlock();
  who = {};
  const ok = await post("/api/auth/device-grants", await grantBody(A, B));
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const no = await post("/api/auth/device-grants", await grantBody(C, B));
  assert.equal(no.status, 403);
  assert.equal(no.json.code, "not-owner");
});

test("device records (safe): removing the first passkey (no record) floors it through the Safe read", async () => {
  who = { key: B };
  assert.equal((await refresh({})).status, 200); // B's session records the account
  chain = () => dep([B], 60); // A taken off onchain
  const r = await post("/api/auth/device-grants/revoke", await revokeBody(B, A));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.data, null);
  assert.equal(signer.safeKeyRemovedAt(PARENT, lc(A)), 60);
});

test("device records (safe): a device's own removal (no owner check) with the account's record lost: the caller's owner key records it, so the floor holds", async () => {
  unlock();
  who = {};
  assert.equal((await post("/api/auth/device-grants", await grantBody(A, B))).status, 200);
  // The Safe record is gone (a lost file, a fresh server); the device record is not.
  signer._resetSafeSignerForTests();
  rmSync(join(dir, ".data", "safe-accounts.json"), { force: true });
  store._resetSafeAccountsForTests();
  assert.equal(store.getSafeOwnerRecord(PARENT), undefined);
  chain = () => dep([A], 80);
  const r = await post("/api/auth/device-grants/revoke", await revokeBody(B, B)); // signed by the device itself
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(signer.safeKeyRemovedAt(PARENT, lc(B)), 80);
});

test("device records (safe): removing a recorded device that is off the set floors it", async () => {
  unlock();
  who = {};
  assert.equal((await post("/api/auth/device-grants", await grantBody(A, B))).status, 200);
  chain = () => dep([A], 70);
  const r = await post("/api/auth/device-grants/revoke", await revokeBody(A, B));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(signer.safeKeyRemovedAt(PARENT, lc(B)), 70);
});

// ── A grant reads the account fresh (5b4b-2 PR 3b; Fable 2b sign-off, note 2) ──

test("grant (safe): the owner check reads the account FRESH at or above the plan block - a passkey being added back is seen leaving, so its old sessions stay refused", async () => {
  unlock();
  who = {};
  assert.equal((await refresh({})).status, 200); // the account recorded with [A, B] at 50, the answer cached
  // B removed onchain; nothing read the account since (a cached answer still confirms A for a minute).
  chain = () => dep([A], 60);
  const before = reads;
  // The re-add of B, planned on a read at 60: its record is written before its op, so B is still off.
  const r = await post("/api/auth/device-grants", await grantBody(A, B, 60));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(reads, before + 1, "one chain read, never the cached answer");
  assert.ok(signer.safeKeyLeftAt(PARENT, lc(B)) !== undefined, "B recorded leaving: its sessions from before stay refused");
  assert.equal(signer.safeKeyRemovedAt(PARENT, lc(B)), 60);
});

test("grant (safe): a read below the plan block is 503 chain_unavailable and nothing is kept; the same signed grant lands once the read catches up", async () => {
  unlock();
  who = {};
  chain = () => dep([A], 50);
  const body = await grantBody(A, B, 55);
  const behind = await post("/api/auth/device-grants", body);
  assert.equal(behind.status, 503);
  assert.equal(behind.json.code, "chain_unavailable");
  assert.deepEqual(grants.listDeviceGrants(PARENT), []);
  chain = () => dep([A], 55);
  const ok = await post("/api/auth/device-grants", body);
  assert.equal(ok.status, 200, "its nonce was not used up by the refusal");
});

test("grant (safe): an unread account is 503 chain_unavailable; code that is not a Safe is 403 not-owner; nothing is kept", async () => {
  unlock();
  who = {};
  chain = () => "error";
  const unread = await post("/api/auth/device-grants", await grantBody(A, B));
  assert.equal(unread.status, 503);
  assert.equal(unread.json.code, "chain_unavailable");
  chain = () => "not-safe";
  const other = await post("/api/auth/device-grants", await grantBody(A, B));
  assert.equal(other.status, 403);
  assert.equal(other.json.code, "not-owner");
  assert.deepEqual(grants.listDeviceGrants(PARENT), []);
});

test("grant (safe): minBlock must be a positive safe integer - anything else is 400 and no chain read is made", async () => {
  unlock();
  who = {};
  for (const bad of ["absent", null, 0, -1, 1.5, "60", 2 ** 53, {}]) {
    const body = JSON.parse(await grantBody(A, B)) as Record<string, unknown>;
    if (bad === "absent") delete body.minBlock;
    else body.minBlock = bad;
    const before = reads;
    const r = await post("/api/auth/device-grants", JSON.stringify(body));
    assert.equal(r.status, 400, `minBlock ${JSON.stringify(bad)}`);
    assert.equal(r.json.code, "malformed");
    assert.equal(reads, before, `no read for ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(grants.listDeviceGrants(PARENT), []);
});

test("grant (safe): no code yet at the plan block goes on - the account whose first op is this add (Fable 3b consult Q2 rule 3)", async () => {
  unlock();
  who = {};
  chain = () => ({ block: 60, deployed: false, owners: [], threshold: 0 });
  const r = await post("/api/auth/device-grants", await grantBody(A, B, 60));
  assert.equal(r.status, 200, JSON.stringify(r.json)); // A is the counterfactual's own key
  // Kept - not a "behind" answer the client would read as done.
  assert.equal(r.json.data?.grant?.grantee, lc(B));
  assert.deepEqual(grants.listDeviceGrants(PARENT)?.map((g) => g.grant.grantee), [lc(B)]);
});

test("grant (safe): no code for an account already seen with owners keeps nothing (Fable 3b sign-off Q5)", async () => {
  unlock();
  who = {};
  assert.equal((await refresh({})).status, 200); // recorded with its owners at 50
  chain = () => ({ block: 60, deployed: false, owners: [], threshold: 0 });
  const r = await post("/api/auth/device-grants", await grantBody(A, C, 60));
  assert.notEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(grants.listDeviceGrants(PARENT), []);
});

test("grant (safe): a granter taken off inside the owner cache's minute is refused - the fresh read, not the cached one", async () => {
  unlock();
  who = {};
  assert.equal((await refresh({})).status, 200); // [A, B] at 50, cached
  chain = () => dep([B], 60);
  const r = await post("/api/auth/device-grants", await grantBody(A, C, 60));
  assert.equal(r.status, 403);
  assert.equal(r.json.code, "not-owner");
  assert.deepEqual(grants.listDeviceGrants(PARENT), []);
});

test("grant (safe): a session not a Safe owner key's, or a body that is not a grant, is refused before any chain read", async () => {
  unlock();
  for (const w of [{ parentKind: "kernel" as const }, { key: null }]) {
    who = w;
    const before = reads;
    const r = await post("/api/auth/device-grants", await grantBody(A, B));
    assert.equal(r.status, 403, JSON.stringify(w));
    assert.equal(r.json.code, "not-owner");
    assert.equal(reads, before, `no read for ${JSON.stringify(w)}`);
  }
  who = {};
  const body = JSON.parse(await grantBody(A, B)) as Record<string, any>;
  body.grant.grantee = "0x1234";
  const before = reads;
  const bad = await post("/api/auth/device-grants", JSON.stringify(body));
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, "malformed");
  assert.equal(reads, before, "no read for a grant that does not parse");
});

// ── The cap is the account's, as the chain has it (Fable 3b consult Q3) ─────

const anyOwner: import("../src/lib/auth/device-grants.js").OwnerCheck = async () => true;
async function capGrant(by: Wallet, grantee: string, listed?: string[]) {
  const body = JSON.parse(await grantBody(by, Wallet.createRandom())) as { grant: DeviceGrantMessage; grantSig: string };
  const grant = { ...body.grant, grantee: grantee.toLowerCase() };
  const grantSig = await by.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_TYPES), grant);
  return grants.submitDeviceGrant(PARENT, { grant, grantSig }, anyOwner, undefined, listed ? { listed } : {});
}
const keys = (n: number) => Array.from({ length: n }, () => Wallet.createRandom().address.toLowerCase());

test("cap (safe): records for keys off the account hold no slot - ten of them, and the eleventh is still accepted", async () => {
  // On the per-signer count the eleventh would be refused with fewer passkeys on the account than that.
  for (let i = 0; i < 10; i++) assert.equal((await capGrant(A, keys(1)[0], [lc(A), lc(B)])).ok, true);
  assert.equal((await capGrant(A, keys(1)[0], [lc(A), lc(B)])).ok, true);
});

test("cap (safe): twelve owners other than the new key = full, for EVERY signer - not ten per passkey", async () => {
  const full = keys(12);
  assert.deepEqual(await capGrant(A, keys(1)[0], full), { ok: false, refusal: "cap-reached" });
  assert.deepEqual(await capGrant(B, keys(1)[0], full), { ok: false, refusal: "cap-reached" }, "a second signer with no records of its own");
  // Eleven others: room for the twelfth, which only a recovery's add reaches (the app stops every other sooner).
  assert.equal((await capGrant(A, keys(1)[0], full.slice(1))).ok, true);
  // The new key listed already (a re-grant): it is not an extra owner.
  assert.equal((await capGrant(A, full[0], full)).ok, true);
  // No code yet: nothing listed.
  assert.equal((await capGrant(A, keys(1)[0], [])).ok, true);
});

test("cap (kernel): without a list, the live records under this signer, as before", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await capGrant(A, keys(1)[0])).ok, true);
  assert.deepEqual(await capGrant(A, keys(1)[0]), { ok: false, refusal: "cap-reached" });
  assert.equal((await capGrant(B, keys(1)[0])).ok, true, "per signer");
});

test("cap (safe): the route counts the owners of its fresh read", async () => {
  unlock();
  who = {};
  // The first passkey and ten added: room for a twelfth way in.
  const owners = [A, ...Array.from({ length: 10 }, () => Wallet.createRandom())];
  chain = () => dep(owners, 50);
  const r = await post("/api/auth/device-grants", await grantBody(A, B));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // Twelve: full.
  chain = () => dep([...owners, C], 51);
  const full = await post("/api/auth/device-grants", await grantBody(A, Wallet.createRandom(), 51));
  assert.equal(full.status, 409);
  assert.equal(full.json.code, "cap-reached");
});

// ── The shared codes (Fable 12-03 4e) ───────────────────────────────────────

test("the sponsor's refusal statuses cover exactly the shared code list", async () => {
  const { REFUSAL_STATUS } = await import("../src/lib/safe-gas/policy.js");
  const { SAFE_SPONSOR_REFUSALS, SAFE_REFRESH_REFUSALS } = await import("@woco/shared/safe/op-codes");
  assert.deepEqual(Object.keys(REFUSAL_STATUS).sort(), [...SAFE_SPONSOR_REFUSALS].sort());
  assert.equal(new Set(SAFE_REFRESH_REFUSALS).size, SAFE_REFRESH_REFUSALS.length);
});

// ── The organiser gate and the bindings ─────────────────────────────────────

test("the organiser gate accepts exactly the stack's account kind", () => {
  assert.equal(accountKindOf("kernel"), "kernel");
  assert.equal(accountKindOf("safe"), "safe");
  assert.equal(isAccountSession("safe", "safe"), true);
  assert.equal(isAccountSession("kernel", "kernel"), true);
  for (const k of ["kernel", "eoa", "smart-wallet", undefined] as const) assert.equal(isAccountSession("safe", k), false, String(k));
  for (const k of ["safe", "eoa", "smart-wallet", undefined] as const) assert.equal(isAccountSession("kernel", k), false, String(k));
});

test("each stack-taking route factory is called in index.ts only, with the constant; Stripe reads the constant", () => {
  const SRC = fileURLToPath(new URL("../src/", import.meta.url));
  const calls: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(".ts")) {
        const src = readFileSync(p, "utf8");
        for (const m of src.matchAll(/\b(deviceGrantRoutes|safeRefreshRoutes|safeOpRoutes)\(([^)]*)\)/g)) {
          if (/export function/.test(src.slice(Math.max(0, m.index! - 20), m.index))) continue;
          calls.push(`${relative(SRC, p).split(sep).join("/")}: ${m[0]}`);
        }
      }
    }
  };
  walk(SRC);
  assert.deepEqual(calls.sort(), [
    "index.ts: deviceGrantRoutes(ACCOUNT_STACK)",
    "index.ts: safeOpRoutes(safeSponsor)",
    "index.ts: safeRefreshRoutes()",
  ]);
  const stripe = readFileSync(join(SRC, "routes/stripe.ts"), "utf8");
  assert.match(stripe, /isAccountSession\(ACCOUNT_STACK, c\.get\("parentKind"\)\)/);
  assert.doesNotMatch(stripe, /parentKind"\) !== "kernel"/);
});
