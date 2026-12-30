/** Who gets into the safety desk. Each refusal is one way somebody else could try. */

import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { SignJWT, UnsecuredJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { deskConfig, deskGuard, type DeskEnv } from "../src/lib/desk/access.js";

const AUD = "a".repeat(64), ME = "me@example.com";
const ENV = { DESK_HOST: "desk.example.com", DESK_ACCESS_TEAM: "team", DESK_ACCESS_AUD: AUD, DESK_PEOPLE: ` ${ME.toUpperCase()}, two@example.com ` };
const { config } = deskConfig(ENV);
const ours = await generateKeyPair("RS256"), theirs = await generateKeyPair("RS256");
const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(ours.publicKey)), kid: "k1", alg: "RS256" }] });

interface Made { claims?: Record<string, unknown>; aud?: string; iss?: string; exp?: string | null; key?: CryptoKey }
const token = ({ claims = { email: ME }, aud = AUD, iss = "https://team.cloudflareaccess.com", exp = "5m", key = ours.privateKey }: Made = {}) => {
  const t = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuedAt().setAudience(aud).setIssuer(iss);
  return (exp ? t.setExpirationTime(exp) : t).sign(key);
};

const app = new Hono<DeskEnv>();
app.use("/desk/*", deskGuard(config, keys));
app.get("/desk/me", (c) => c.json({ me: c.get("deskPerson") }));
app.post("/desk/do", (c) => c.json({ me: c.get("deskPerson") }));

const ask = (path: string, jwt: string | null, headers: Record<string, string> = {}, method = "GET") =>
  app.request(path, { method, headers: { host: "desk.example.com", ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}), ...headers } });

test("a named person gets in, whatever the case of their address", async () => {
  const r = await ask("/desk/me", await token({ claims: { email: "Me@Example.com" } }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { me: ME });
  assert.equal(r.headers.get("cache-control"), "no-store");
});

test("nobody else does", async () => {
  const bad: Array<[string, string | null]> = [
    ["no token", null],
    ["not a token", "x.y.z"],
    ["signed by another key", await token({ key: theirs.privateKey })],
    ["not signed at all", new UnsecuredJWT({ email: ME }).setAudience(AUD).setIssuer("https://team.cloudflareaccess.com").setIssuedAt().setExpirationTime("5m").encode()],
    ["made for another application", await token({ aud: "b".repeat(64) })],
    ["another account's", await token({ iss: "https://other.cloudflareaccess.com" })],
    ["run out", await token({ exp: "-5m" })],
    ["with no end", await token({ exp: null })],
    ["a person not named here", await token({ claims: { email: "three@example.com" } })],
    ["a machine", await token({ claims: { common_name: "robot" } })],
    ["an address that is not text", await token({ claims: { email: [ME] } })],
  ];
  for (const [what, jwt] of bad) assert.equal((await ask("/desk/me", jwt)).status, 401, what);
});

test("a good token opens nothing at another address of this server", async () => {
  assert.equal((await ask("/desk/me", await token(), { host: "events.example.com" })).status, 404);
});

test("another page cannot act in the person's name", async () => {
  const jwt = await token();
  for (const origin of [undefined, "https://evil.example", "null", "https://desk.example.com.evil.example", "http://desk.example.com"]) {
    assert.equal((await ask("/desk/do", jwt, origin ? { origin } : {}, "POST")).status, 403, String(origin));
  }
  assert.equal((await ask("/desk/do", jwt, { origin: "https://desk.example.com" }, "POST")).status, 200);
});

test("not set up, or half set up, there is no desk", async () => {
  assert.deepEqual(deskConfig({}), { config: null });
  for (const name of Object.keys(ENV)) {
    const { config: none, problem } = deskConfig({ ...ENV, [name]: "" });
    assert.equal(none, null, name);
    assert.ok(problem?.startsWith(name), name);
  }
  assert.equal(deskConfig({ ...ENV, DESK_PEOPLE: "everyone" }).config, null);
  assert.equal(deskConfig({ ...ENV, DESK_ACCESS_TEAM: "evil.example/x?" }).config, null);
  const off = new Hono<DeskEnv>();
  off.use("/desk/*", deskGuard(null, null));
  off.get("/desk/me", (c) => c.text("in"));
  assert.equal((await off.request("/desk/me", { headers: { host: "desk.example.com", "cf-access-jwt-assertion": await token() } })).status, 404);
});
