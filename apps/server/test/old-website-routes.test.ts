/**
 * `/api/old-website/{page,picture}`, the real routes: a page or a picture of somebody's old website,
 * for a signed-in browser, and never anything on our own network.
 * MUTATION: drop `requireAuth`, `fetchPublicPage`'s own check, a limiter, an account's or an internet address's own share, the
 * look at a picture's first bytes, or give a place back before its answer is taken - each fails here.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { Wallet } from "ethers";
import type { PageFetchDeps } from "../src/lib/url/public-page-fetch.js";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
let site: Server, port = 0, answer: RequestListener = (_, res) => { res.end(); };
let live: Hono, fake: Hono, hasty: Hono;
let signedRequest: typeof import("./helpers/signed-request.js").signedRequest;
let decodePage: typeof import("../src/routes/old-website.js").decodePage;
let health: typeof import("../src/routes/old-website.js").oldWebsitesHealth;

/** `old.example` stands for a public website; everything else is judged by the live rules. */
const deps: PageFetchDeps = {
  lookup: (_host, _options, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }]),
  permitsAddress: (a) => a === "127.0.0.1",
  permitsPort: () => true,
};

before(async () => {
  process.env.BEE_URL = "http://127.0.0.1:9";
  process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
  process.env.ALLOWED_HOSTS = HOST;
  process.env.EMAIL_HASH_SECRET = "test-secret-old-website";
  process.env.FEED_PRIVATE_KEY = Wallet.createRandom().privateKey;
  const dir = mkdtempSync(join(tmpdir(), "woco-old-website-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  ({ signedRequest } = await import("./helpers/signed-request.js"));
  const routes = await import("../src/routes/old-website.js");
  decodePage = routes.decodePage;
  health = routes.oldWebsitesHealth;
  live = new Hono().route("/api/old-website", routes.oldWebsiteRoutes());
  fake = new Hono().route("/api/old-website", routes.oldWebsiteRoutes(deps));
  hasty = new Hono().route("/api/old-website", routes.oldWebsiteRoutes(deps, 60));
  site = createServer((req, res) => answer(req, res));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
  port = (site.address() as AddressInfo).port;
});
after(() => { site.closeAllConnections(); site.close(); });

interface Answer { ok: boolean; error?: string; data?: { url?: string; html?: string; type?: string; base64?: string } }
const request = (what: "page" | "picture", url: unknown, o: { app?: Hono; parent?: Wallet; from?: string } = {}): Promise<Response> =>
  signedRequest(o.app ?? fake, HOST, (o.parent ?? Wallet.createRandom()) as Wallet, "POST", `/api/old-website/${what}`, { url }, o.from);
async function ask(...asked: Parameters<typeof request>): Promise<Answer & { status: number }> {
  const res = await request(...asked);
  return { status: res.status, ...((await res.json()) as Answer) };
}
const old = (path: string) => `http://old.example:${port}${path}`;
const send = (type: string, body: string | Buffer, status = 200): RequestListener => (_, res) => { res.writeHead(status, { "content-type": type }).end(body); };

test("nobody signed out may use our server to fetch", async () => {
  for (const what of ["page", "picture"]) {
    const res = await fake.request(`/api/old-website/${what}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: old("/") }) });
    assert.ok(res.status === 401 || res.status === 403, `${what}: ${res.status}`);
  }
});

test("an address on our own network is refused, by both", async () => {
  for (const what of ["page", "picture"] as const) for (const url of ["http://169.254.169.254/", "http://bee-node:1633/stamps", "http://localhost./", "http://[::1]/"]) {
    const got = await ask(what, url, { app: live });
    assert.deepEqual([got.status, got.error], [400, "No public web page was found at that address"], `${what} ${url}`);
  }
  assert.equal((await ask("page", "file:///etc/passwd", { app: live })).status, 400);
});

test("a page comes back as text, with the address it ended at", async () => {
  answer = (req, res) => (req.url === "/" ? res.writeHead(302, { location: "/whats-on" }).end() : send("text/html; charset=utf-8", "<p>Café</p>")(req, res));
  assert.deepEqual(await ask("page", old("/")), { status: 200, ok: true, data: { url: old("/whats-on"), html: "<p>Café</p>" } });
});

test("its letters are read the way it says they are written", () => {
  const latin = Buffer.from("<p>Caf\xe9</p>", "latin1");
  assert.equal(decodePage(latin, "text/html; charset=iso-8859-1"), "<p>Café</p>");
  assert.equal(decodePage(Buffer.concat([Buffer.from('<meta charset="windows-1252">'), latin]), "text/html"), '<meta charset="windows-1252"><p>Café</p>');
  for (const type of ["text/html", "text/html; charset=no-such-thing"]) assert.equal(decodePage(Buffer.from("<p>Café</p>"), type), "<p>Café</p>", type);
});

test("a long page and a long picture come back whole, whatever their letters", async () => {
  const text = "<p>\"Zażółć\" \\ 🎸\n\u2028</p>".repeat(20_000), photo = Buffer.concat([PNG, Buffer.from(Array.from({ length: 200_001 }, (_, i) => (i * 7) % 256))]);
  answer = (req, res) => (req.url === "/p" ? send("text/html; charset=utf-8", text) : send("image/png", photo))(req, res);
  assert.ok((await ask("page", old("/p"))).data!.html === text);
  assert.ok(Buffer.from((await ask("picture", old("/i"))).data!.base64!, "base64").equals(photo));
});

test("what is not a page is not sent back as one", async () => {
  answer = send("application/json", '{"secret":1}');
  assert.deepEqual([(await ask("page", old("/"))).status, (await ask("page", old("/"))).data], [422, undefined]);
  answer = send("text/html", "<p>gone</p>", 404);
  const gone = await ask("page", old("/"));
  assert.deepEqual([gone.status, gone.error, gone.data], [422, "That website answered 404", undefined]);
  for (const url of [undefined, 7, "", "not a url", `https://old.example/${"a".repeat(2048)}`]) assert.equal((await ask("page", url)).status, 400);
});

test("a picture is one by its first bytes, whatever it is called", async () => {
  answer = send("application/octet-stream", PNG);
  assert.deepEqual((await ask("picture", old("/a"))).data, { type: "image/png", base64: PNG.toString("base64") });
  for (const body of ["<svg onload=alert(1)></svg>", "<html></html>", ""]) {
    answer = send("image/png", body);
    assert.deepEqual([(await ask("picture", old("/a"))).status, (await ask("picture", old("/a"))).data], [422, undefined], body);
  }
  answer = send("image/jpeg", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8 * 1024 * 1024)]));
  assert.equal((await ask("picture", old("/a"))).error, "That picture is too large");
});

test("each account is limited, and another is not held up by it", async () => {
  answer = send("text/html", "<p>x</p>");
  const parent = Wallet.createRandom() as unknown as Wallet;
  const all = await Promise.all(Array.from({ length: 3 }, async () => { const out = []; for (let i = 0; i < 8; i++) out.push((await ask("page", old("/"), { parent })).status); return out; }));
  assert.deepEqual([all.flat().filter((s) => s === 200).length, all.flat().filter((s) => s === 429).length], [20, 4]);
  assert.equal((await ask("page", old("/"))).status, 200);
  assert.notEqual((await ask("picture", old("/"), { parent })).status, 429, "pictures are counted apart");
});

const until = async (true_: () => boolean) => { while (!true_()) await new Promise((r) => setTimeout(r, 5)); };

test("nine at once for everybody, three for one account and from one address, and a place that fails is given back", async () => {
  const held: (() => void)[] = [];
  answer = (req, res) => { held.push(() => send("text/html", "<p>x</p>")(req, res)); };
  const [one, ...others] = Array.from({ length: 3 }, () => Wallet.createRandom() as unknown as Wallet) as [Wallet, ...Wallet[]];
  const first = Array.from({ length: 3 }, () => ask("page", old("/"), { parent: one }));
  await until(() => held.length === 3);
  assert.equal((await ask("picture", old("/"), { parent: one, from: "203.0.113.9" })).status, 429, "its own share, wherever it asks from");
  assert.equal((await ask("page", old("/"))).status, 429, "another account at the same address: accounts cost nothing");
  first.push(...others.flatMap((parent, i) => Array.from({ length: 3 }, () => ask("page", old("/"), { parent, from: `203.0.113.${i + 1}` }))));
  await until(() => held.length === 9);
  const was = health();
  const busy = await ask("page", old("/"), { from: "203.0.113.8" });
  assert.deepEqual([busy.status, busy.error], [503, "Busy - try again in a moment"]);
  assert.deepEqual([was.open, health().turnedAway - was.turnedAway], [9, 1]);
  held.forEach((go) => go());
  assert.ok((await Promise.all(first)).every((r) => r.status === 200));
  answer = (_, res) => { res.destroy(); };
  for (let i = 0; i < 4; i++) assert.equal((await ask("page", old("/"), { parent: one })).status, 422);
  answer = send("image/png", "not one");
  for (let i = 0; i < 4; i++) assert.equal((await ask("picture", old("/"), { parent: one })).error, "That is not a picture we can use");
});

test("a place is held until the answer is taken, given up, or left too long", async () => {
  answer = send("image/png", Buffer.concat([PNG, Buffer.alloc(300_000)]));
  const parent = Wallet.createRandom() as unknown as Wallet;
  const taken = [await request("picture", old("/"), { parent }), await request("picture", old("/"), { parent }), await request("picture", old("/"), { parent })];
  assert.deepEqual(taken.map((r) => r.status), [200, 200, 200]);
  assert.equal((await ask("picture", old("/"), { parent })).status, 429, "nobody has read them yet");
  await taken[0]!.arrayBuffer();
  assert.equal((await ask("picture", old("/"), { parent })).status, 200, "one was read");
  await taken[1]!.body!.cancel();
  await taken[2]!.body!.cancel();
  for (let i = 0; i < 3; i++) taken[i] = await request("picture", old("/"), { parent });
  assert.deepEqual(taken.map((r) => r.status), [200, 200, 200], "two were given up");
  const slow = [0, 1, 2].map(() => request("picture", old("/"), { app: hasty, parent }));
  for (const r of await Promise.all(slow)) assert.equal(r.status, 200);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal((await ask("picture", old("/"), { app: hasty, parent })).status, 200);
  await assert.rejects((await slow[0]!).arrayBuffer(), /not taken in time/);
});

test("over a real connection: whole to who waits, and a place back from who hangs up", async () => {
  const photo = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 7)]);
  answer = send("image/png", photo);
  const listening = serve({ fetch: fake.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => { if ((listening as Server).listening) r(); else listening.once("listening", () => r()); });
  const origin = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  const parent = Wallet.createRandom() as unknown as Wallet, from = "203.0.113.70";
  const far = { request: (path: string, init: RequestInit) => fetch(`${origin}${path}`, init) } as unknown as Hono;
  try {
    const whole = await ask("picture", old("/"), { app: far, parent, from });
    assert.ok(Buffer.from(whole.data!.base64!, "base64").equals(photo));
    const left = await Promise.all([0, 1, 2].map(() => request("picture", old("/"), { app: far, parent, from })));
    assert.deepEqual(left.map((r) => r.status), [200, 200, 200]);
    assert.equal((await ask("picture", old("/"), { app: far, parent, from })).status, 429, "six megabytes do not fit in the wire");
    await Promise.all(left.map((r) => r.body!.cancel()));
    let again = 429;
    for (let i = 0; i < 200 && again === 429; i++) { await new Promise((r) => setTimeout(r, 10)); again = (await request("page", old("/"), { app: far, parent, from })).status; }
    assert.equal(again, 422, "a picture is no page, but it was fetched");
  } finally {
    (listening as Server).closeAllConnections();
    listening.close();
  }
});
