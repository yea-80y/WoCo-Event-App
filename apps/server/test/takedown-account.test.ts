/**
 * A blocked account: closed to everything signed in, except what is named here.
 *
 * It reads the source, so a new route is closed by default and opening one means saying why.
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import http from "node:http";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { Wallet } from "ethers";
import { ACCOUNT_BLOCKED } from "@woco/shared";
import type { AppEnv } from "../src/types.js";
import { enableFeature } from "./helpers/features.js";
import { signedRequest } from "./helpers/signed-request.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

const SAFETY = "keeping the account safe: its keys, passkeys, recovery and sessions";
const THEIRS = "already the person's own: tickets, receipts, a name to let go, reading their own screens";
const PAID = "somebody who already paid: entry, a replacement, a refund, their order";
const STOPS = "takes something down or stops it";

const OPEN: Record<string, string> = {
  "index.ts POST /api/auth/whoami": THEIRS,
  "index.ts POST /api/auth/revoke-session": SAFETY,
  "index.ts POST /api/auth/revoke-all": SAFETY,
  "routes/attendee-gate.ts GET /status": THEIRS,
  "routes/attendee-gate.ts GET /seats": THEIRS,
  "routes/attendee-gate.ts POST /redeem": THEIRS,
  "routes/broadcast-jobs.ts GET /pacing": THEIRS,
  "routes/broadcast-jobs.ts GET /jobs": THEIRS,
  "routes/broadcast-jobs.ts GET /jobs/:id": THEIRS,
  "routes/broadcast-jobs.ts POST /jobs/:id/cancel": STOPS,
  "routes/campaign.ts GET /referrals/status": THEIRS,
  "routes/checkin.ts POST /:id/door-pass/challenge": PAID,
  "routes/checkin.ts POST /:id/door-pass": PAID,
  "routes/checkin.ts POST /:id/checkin-roster": PAID,
  "routes/checkin.ts GET /:id/checkin-status": PAID,
  "routes/checkin.ts POST /:id/resale/stop": STOPS,
  "routes/domains.ts POST /mine": THEIRS,
  "routes/domains.ts POST /remove": STOPS,
  "routes/etherna.ts GET /my-batch": THEIRS,
  "routes/event-cancel.ts POST /:id/cancel": PAID,
  "routes/event-cancel.ts GET /:id/cancellation": PAID,
  "routes/events.ts GET /mine": THEIRS,
  "routes/events.ts GET /:id/owned": THEIRS,
  "routes/events.ts POST /:id/unlist": STOPS,
  "routes/holdings.ts POST /mine": THEIRS,
  "routes/keyring.ts POST /refresh": SAFETY,
  "routes/keyring.ts POST /ring": SAFETY,
  "routes/ledger2-relay.ts POST /:id/ledger2/relay": PAID,
  "routes/marketing.ts GET /list": THEIRS,
  "routes/marketing.ts GET /list/meta": THEIRS,
  "routes/marketing.ts GET /domain": THEIRS,
  "routes/marketing.ts DELETE /domain": STOPS,
  "routes/marketing.ts POST /suppress": "somebody asked not to be emailed: that is never refused",
  "routes/objects.ts GET /mine": THEIRS,
  "routes/orders.ts GET /:id/attendee-keys": PAID,
  "routes/orders.ts GET /:id/orders": PAID,
  "routes/orders.ts GET /:id/orders/count": PAID,
  "routes/orders.ts POST /:id/orders/status": PAID,
  "routes/profiles.ts GET /name-status": THEIRS,
  "routes/profiles.ts POST /unbind-name": STOPS,
  "routes/recovery.ts POST /escrow": SAFETY,
  "routes/recovery.ts POST /escrow/clear": SAFETY,
  "routes/replace-ticket.ts POST /:id/tickets/replace": PAID,
  "routes/resale.ts GET /mine": THEIRS,
  "routes/resale.ts POST /withdraw": STOPS,
  "routes/safe-op.ts POST /sponsor": SAFETY,
  "routes/seat-moved.ts POST /:id/seat-moved": PAID,
  "routes/shops.ts GET /mine": THEIRS,
  "routes/shops.ts GET /spend-permissions/mine": THEIRS,
  "routes/shops.ts GET /:id/orders": PAID,
  "routes/shops.ts PATCH /:id/orders/:orderId": PAID,
  "routes/shops.ts POST /:id/spend-permission/:permId/revoke": SAFETY,
  "routes/sites.ts GET /mine": THEIRS,
  "routes/stripe.ts GET /account-status": THEIRS,
  "routes/stripe.ts GET /payouts": THEIRS,
  "routes/sub-ens.ts GET /owned": THEIRS,
  "routes/sub-ens.ts POST /relay-release": STOPS,
  "routes/undelivered.ts GET /summary": PAID,
  "routes/undelivered.ts GET /:id/undelivered": PAID,
  "routes/undelivered.ts GET /:id/undelivered/:sessionId/copy": PAID,
  "routes/undelivered.ts POST /:id/undelivered/:sessionId/resend": PAID,
};
/** Written with the check as a parameter, so a test can stand in for it. */
const OPEN_BY_DEFAULT: Record<string, string> = {
  "routes/device-grants.ts": SAFETY,
  "routes/safe-refresh.ts": SAFETY,
};
/** Checks a signature itself, because signing in is optional there. A blocked account may still BUY. */
const OPTIONAL_SIGN_IN = new Set(["middleware/auth.ts", "routes/shops.ts", "routes/stripe.ts"]);

function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap((f) => {
    const path = join(dir, f);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

test("every route left open to a blocked account is named here, with why", () => {
  const found: string[] = [];
  for (const path of sources()) {
    const file = relative(SRC, path);
    if (file === "middleware/auth.ts") continue;
    const src = readFileSync(path, "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "").replace(/^import .*$/gm, "");
    const uses = src.match(/\brequireAuthEvenIfBlocked\b/g)?.length ?? 0;
    const routes = [...src.matchAll(/\.(get|post|put|patch|delete)\(\s*"([^"]+)",[^\n]*?\brequireAuthEvenIfBlocked\b/g)].map(
      (m) => `${file} ${m[1]!.toUpperCase()} ${m[2]}`,
    );
    if (OPEN_BY_DEFAULT[file]) assert.equal(uses, 1, file);
    else {
      assert.equal(routes.length, uses, `${file}: a use this test cannot read as a route`);
      found.push(...routes);
    }
    if (/\btryVerifyAuth\(/.test(src)) assert.ok(OPTIONAL_SIGN_IN.has(file), `${file} checks a signature itself: refuse a blocked account there, or say why not`);
    if (/\bverifyDelegation\(/.test(src)) assert.ok(/^(middleware|lib)\/auth/.test(file), `${file} verifies a sign-in outside the sign-in check`);
  }
  assert.deepEqual(found.sort(), Object.keys(OPEN).sort());
});

enableFeature("walletLoginAllowed");
const dir = mkdtempSync(join(tmpdir(), "woco-blocked-"));
process.chdir(dir);
mkdirSync(join(dir, ".data"), { recursive: true });
const HOST = "test.woco.local";
process.env.ALLOWED_HOSTS = HOST;
process.env.BEE_URL = "http://127.0.0.1:1";
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
delete process.env.PROXY_URL;
const outbound: string[] = [];
const refuse = (what: unknown) => {
  outbound.push(String(what));
  throw new Error("no network in this suite");
};
globalThis.fetch = refuse as unknown as typeof fetch;
(http as unknown as Record<string, unknown>)["request"] = refuse;

const { requireAuth, requireAuthEvenIfBlocked, tryVerifyAuth } = await import("../src/middleware/auth.js");
const store = await import("../src/lib/takedown/store.js");
const { swarmRoutes } = await import("../src/routes/swarm.js");
const { profiles } = await import("../src/routes/profiles.js");

const app = new Hono<AppEnv>();
app.post("/closed", requireAuth, (c) => c.json({ ok: true, data: c.get("parentAddress") }));
app.post("/open", requireAuthEvenIfBlocked, (c) => c.json({ ok: true, data: c.get("parentAddress") }));
app.post("/buy", async (c) => c.json({ ok: (await tryVerifyAuth(c, await c.req.text())).ok }));
app.route("/api/swarm", swarmRoutes);
app.route("/api/profile", profiles);

const BAD = Wallet.createRandom() as unknown as Wallet;
const GOOD = Wallet.createRandom() as unknown as Wallet;
const ask = async (who: Wallet, path: string, method = "POST") => {
  const r = await signedRequest(app as unknown as Hono, HOST, who, method, path, method === "POST" ? {} : undefined);
  return { status: r.status, body: (await r.json()) as { ok: boolean; code?: string; data?: unknown } };
};

beforeEach(() => {
  for (const r of store.listTakedowns()) store.restoreTakedown(r.kind, r.id, "op", "next test");
});

test("blocked: refused by name where it publishes, let through where it must be, and back when it is lifted", async () => {
  assert.equal((await ask(BAD, "/closed")).status, 200);
  assert.ok(store.recordTakedown({ kind: "account", id: BAD.address, reason: "scam", by: "op" }).ok);
  for (const path of ["/closed", "/api/swarm/soc", "/api/swarm/bytes", "/api/profile/avatar"]) {
    const r = await ask(BAD, path);
    assert.deepEqual([r.status, r.body.code], [403, ACCOUNT_BLOCKED], path);
    assert.notEqual((await ask(GOOD, path)).body.code, ACCOUNT_BLOCKED, `${path}: somebody else`);
  }
  assert.deepEqual((await ask(BAD, "/open")).body, { ok: true, data: BAD.address });
  assert.equal((await ask(BAD, "/buy")).body.ok, true, "it can still buy a ticket");
  assert.equal((await ask(BAD, "/api/profile/name-status", "GET")).status, 200);
  assert.ok(store.restoreTakedown("account", BAD.address, "op", "appeal"));
  assert.equal((await ask(BAD, "/closed")).status, 200);
});

test("a block says nothing about the signature: a wrong one is still refused as one", async () => {
  assert.ok(store.recordTakedown({ kind: "account", id: BAD.address, reason: "scam", by: "op" }).ok);
  const r = await app.request("/open", { method: "POST", headers: { "x-session-address": BAD.address }, body: "{}" });
  assert.equal(r.status, 401);
});

test("its profile reads as an account that has none, before anything is read", async () => {
  assert.ok(store.recordTakedown({ kind: "account", id: BAD.address, reason: "scam", by: "op" }).ok);
  outbound.length = 0;
  for (const address of [BAD.address, BAD.address.toLowerCase()]) {
    const r = await app.request(`/api/profile/${address}`);
    assert.deepEqual([r.status, await r.json()], [200, { ok: true, data: null }]);
  }
  assert.deepEqual(outbound, []);
  await app.request(`/api/profile/${GOOD.address}`);
  assert.ok(outbound.length > 0, "anybody else's is read");
});

test("the list cannot be read: nobody is locked out, and nothing new is shown or sold meanwhile", async () => {
  const { eventVerdict, listRefusal } = await import("../src/lib/takedown/gate.js");
  renameSync(join(dir, ".data", "takedowns"), join(dir, ".data", "takedowns-aside"));
  writeFileSync(join(dir, ".data", "takedowns"), "not a folder");
  store._reloadForTest();
  assert.equal((await ask(GOOD, "/closed")).status, 200);
  assert.equal(eventVerdict("3f2b1c9e-1111-4222-8333-444455556666"), "unknown");
  assert.equal(listRefusal()?.status, 503);
});
