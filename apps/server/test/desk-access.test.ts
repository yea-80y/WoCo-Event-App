/** Who gets into the safety desk. Each refusal is one way somebody else could try. */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { SignJWT, UnsecuredJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey } from "jose";
import { _resetDeskForTest, deskConfig, deskHealth, watched } from "../src/lib/desk/access.js";
import { deskApp } from "../src/lib/desk/app.js";

const AUD = "a".repeat(64), ME = "me@example.com", HOST = "desk.example.com";
const ENV = { DESK_HOST: HOST, DESK_ACCESS_TEAM: "team", DESK_ACCESS_AUD: AUD, DESK_PEOPLE: ` ${ME.toUpperCase()}, two@example.com ` };
const config = deskConfig(ENV).config!;
const ours = await generateKeyPair("RS256"), theirs = await generateKeyPair("RS256");
const keys = watched(createLocalJWKSet({ keys: [{ ...(await exportJWK(ours.publicKey)), kid: "k1", alg: "RS256" }] }));
const NOW = () => Math.floor(Date.now() / 1000);

beforeEach(() => _resetDeskForTest());

interface Made { claims?: Record<string, unknown>; aud?: string; iss?: string; exp?: number | null; iat?: number | null; key?: CryptoKey; kid?: string }
const token = ({ claims = { email: ME }, aud = AUD, iss = "https://team.cloudflareaccess.com", exp = 300, iat = 0, key = ours.privateKey, kid = "k1" }: Made = {}) => {
  const t = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid }).setAudience(aud).setIssuer(iss);
  if (iat !== null) t.setIssuedAt(NOW() + iat);
  return (exp === null ? t : t.setExpirationTime(NOW() + exp)).sign(key);
};

const app = deskApp(config, keys);
const PAGE = { "sec-fetch-site": "same-origin" };
const CHANGE = { ...PAGE, origin: `https://${HOST}`, "content-type": "application/json" };
const ask = (path: string, jwt: string | null, headers: Record<string, string> = PAGE, method = "GET", on = app) =>
  on.request(path, { method, headers: { host: HOST, ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}), ...headers }, ...(method === "POST" ? { body: "{}" } : {}) });

test("a named person gets in, whatever the case of their address", async () => {
  const r = await ask("/api/me", await token({ claims: { email: "Me@Example.com" } }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, data: { person: ME } });
});

test("nobody else does", async () => {
  const bad: Array<[string, string | null]> = [
    ["no token", null],
    ["not a token", "x.y.z"],
    ["signed by another key", await token({ key: theirs.privateKey })],
    ["signed by a key nobody knows", await token({ kid: "k2" })],
    ["not signed at all", new UnsecuredJWT({ email: ME }).setAudience(AUD).setIssuer("https://team.cloudflareaccess.com").setIssuedAt().setExpirationTime("5m").encode()],
    ["made for another application", await token({ aud: "b".repeat(64) })],
    ["another account's", await token({ iss: "https://other.cloudflareaccess.com" })],
    ["run out", await token({ iat: -600, exp: -300 })],
    ["with no end", await token({ exp: null })],
    ["with no beginning", await token({ iat: null })],
    ["from the future", await token({ iat: 120, exp: 600 })],
    ["a person not named here", await token({ claims: { email: "three@example.com" } })],
    ["a machine", await token({ claims: { common_name: "robot" } })],
    ["an address that is not text", await token({ claims: { email: [ME] } })],
  ];
  for (const [what, jwt] of bad) assert.equal((await ask("/api/me", jwt)).status, 401, what);
});

test("every path is behind the lock, one that does not exist too", async () => {
  const paths = [...new Set(app.routes.map((r) => r.path.replaceAll("*", "anything")))];
  assert.ok(paths.includes("/api/me"));
  for (const path of [...paths, "/", "/api/content-reports", "//api/me", "/api/me/", "/%61pi/me"]) {
    for (const method of ["GET", "POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) assert.equal((await ask(path, null, CHANGE, method)).status, 401, `${method} ${path}`);
  }
});

test("a session longer than ours is refused, and told why: reloading would not help", async () => {
  assert.equal((await ask("/api/me", await token({ iat: -19 * 60 }))).status, 200);
  const r = await ask("/api/me", await token({ iat: -22 * 60, exp: 29 * 24 * 3600 }));
  assert.equal(r.status, 401);
  assert.match(((await r.json()) as { error: string }).error, /longer than the desk allows/);
  assert.match(((await (await ask("/api/me", null)).json()) as { error: string }).error, /reload/);
});

test("a clock a few seconds out shuts nobody out", async () => {
  assert.equal((await ask("/api/me", await token({ iat: 20 }))).status, 200);
});

test("Cloudflare's keys cannot be read: nobody gets in, it is not called a bad sign-in, and health goes red", async () => {
  let broken = true;
  const flaky: JWTVerifyGetKey = async (...a) => { if (broken) throw new TypeError("fetch failed"); return keys(...a); };
  const other = deskApp(config, watched(flaky));
  assert.equal((await ask("/api/me", await token(), PAGE, "GET", other)).status, 503);
  assert.equal(deskHealth(ENV).ok, true, "a moment is no alarm");
  assert.deepEqual([deskHealth(ENV, Date.now() + 11 * 60_000).ok, deskHealth(ENV, Date.now() + 11 * 60_000).cannotCheck], [false, true]);
  broken = false;
  assert.equal((await ask("/api/me", await token(), PAGE, "GET", other)).status, 200);
  assert.equal(deskHealth(ENV, Date.now() + 11 * 60_000).ok, true);
  await ask("/api/me", await token({ kid: "k2" }));
  assert.equal(deskHealth(ENV, Date.now() + 11 * 60_000).ok, true, "somebody's made-up token is no alarm");
});

test("a good token opens nothing at another address", async () => {
  for (const host of ["events.example.com", "desk.example.com.", "desk.example.com.evil.example"]) assert.equal((await ask("/api/me", await token(), { ...PAGE, host })).status, 404, host);
});

test("another page can neither read here nor act in the person's name, one of ours included", async () => {
  const jwt = await token();
  for (const site of ["same-site", "cross-site", "none", ""]) assert.equal((await ask("/api/me", jwt, site ? { "sec-fetch-site": site } : {})).status, 403, `read, ${site}`);
  for (const origin of ["", "https://evil.example", "null", "https://desk.example.com.evil.example", "http://desk.example.com", "https://gateway.example.com"]) {
    const { origin: _, ...rest } = CHANGE;
    assert.equal((await ask("/api/me", jwt, origin ? { ...rest, origin } : rest, "POST")).status, 403, `change, ${origin}`);
  }
  for (const type of ["text/plain", "application/x-www-form-urlencoded", ""]) assert.equal((await ask("/api/me", jwt, { ...CHANGE, "content-type": type }, "POST")).status, 403, type);
  assert.equal((await ask("/api/me", jwt, { ...CHANGE, "content-type": "application/json; charset=utf-8" }, "POST")).status, 200);
});

test("no answer may be kept, framed, read by another page or load anything, whatever it says", async () => {
  const good = await token();
  for (const [jwt, path, status] of [[good, "/api/me", 200], [null, "/api/me", 401], [good, "/nothing", 404]] as const) {
    const r = await ask(path, jwt, { ...PAGE, origin: "https://evil.example" });
    assert.equal(r.status, status);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("access-control-allow-origin"), null);
    assert.match(r.headers.get("content-security-policy") ?? "", /^default-src 'none';(?!.*img-src).*frame-ancestors 'none'/);
  }
});

test("a body too long is refused", async () => {
  const r = await app.request("/api/me", { method: "POST", headers: { host: HOST, "cf-access-jwt-assertion": await token(), ...CHANGE, "content-length": "70000" }, body: "x".repeat(70_000) });
  assert.equal(r.status, 413);
});

test("not set up, or half set up, there is no desk, and half is said", () => {
  assert.deepEqual(deskConfig({}), { config: null });
  assert.deepEqual([deskHealth({}).ok, deskHealth({}).configured], [true, false]);
  for (const name of Object.keys(ENV)) {
    const { config: none, problem } = deskConfig({ ...ENV, [name]: "" });
    assert.equal(none, null, name);
    assert.ok(problem?.startsWith(name), name);
    assert.equal(deskHealth({ ...ENV, [name]: "" }).ok, false, name);
  }
  assert.equal(deskConfig({ ...ENV, DESK_PEOPLE: "everyone" }).config, null);
  assert.equal(deskConfig({ ...ENV, DESK_ACCESS_TEAM: "evil.example/x?" }).config, null);
  assert.equal(deskConfig({ ...ENV, PUBLIC_API_BASE: `https://${HOST}` }).config, null, "never on the address every page may call");
  assert.ok(deskConfig({ ...ENV, PUBLIC_API_BASE: "https://events.example.com" }).config);
  for (const value of Object.values(ENV)) assert.equal(JSON.stringify(deskHealth(ENV)).indexOf(value), -1, "health is public");
});
