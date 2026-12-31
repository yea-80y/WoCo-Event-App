/**
 * `lib/url/public-page-fetch.ts`: a page whose address a caller chose, never one on our own network.
 *
 * MUTATION: judge the name instead of the resolved address, skip the check on a redirect, accept a
 * name when only SOME of its addresses are public, or count the body before unpacking it, and a case goes red.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, get, globalAgent, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { isPublicAddress } from "../src/lib/url/public-address.js";
import {
  PageAddressError,
  PageTimeoutError,
  fetchPublicPage,
  type PageFetchDeps,
  type PageRequest,
} from "../src/lib/url/public-page-fetch.js";

const PAGE = "<html><title>Gig</title></html>";
let server: Server;
let port = 0;
let hits: string[] = [];
let answer: RequestListener = (_, res) => { res.end(); };

before(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    answer(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});
after(() => { server.closeAllConnections(); server.close(); });

const REQUEST: PageRequest = {
  timeoutMs: 3000,
  maxBytes: 64 * 1024,
  headers: { "User-Agent": "test" },
  wantsType: (t) => t.includes("text/html"),
};

/** Names resolve from `names`; 127.0.0.1 stands in for a public address unless `permits` says otherwise. */
function deps(names: Record<string, string[]>, permits: (a: string) => boolean = (a) => a === "127.0.0.1") {
  const asked: string[] = [];
  const d: PageFetchDeps = {
    lookup: (host, _options, callback) => {
      asked.push(host);
      const found = names[host];
      if (!found) callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" }), []);
      else callback(null, found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
    },
    permitsAddress: permits,
    permitsPort: () => true,
  };
  return { d, asked };
}

function serve(handler: RequestListener): void {
  hits = [];
  answer = handler;
}
const html: RequestListener = (_, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE); };
const redirectTo = (location: string): RequestListener => (_, res) => { res.writeHead(302, { location }).end(); };
const site = (path = "/") => new URL(`http://site.example:${port}${path}`);

test("only addresses on the public internet are public", () => {
  for (const a of ["1.1.1.1", "46.225.174.72", "172.15.0.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a01:4f8::1"]) {
    assert.equal(isPublicAddress(a), true, a);
  }
  for (const a of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "127.0.0.2", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "192.0.0.1", "192.0.2.1", "192.88.99.1", "198.51.100.1", "203.0.113.1", "3fff::1",
    "::", "::1", "fe80::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::", "2001::1", "2001:db8::1", "bee-node", "",
  ]) {
    assert.equal(isPublicAddress(a), false, a || "(empty)");
  }
});

test("the live rules refuse internal addresses however they are written", async () => {
  for (const url of [
    "http://127.0.0.1/", "http://127.0.0.2/", "http://2130706433/", "http://0x7f.1/", "http://0.0.0.0/", "http://[::1]/",
    "http://[::ffff:127.0.0.1]/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/", "http://localhost/", "http://localhost./",
    "http://bee-node:1633/", "https://woco-net.com:8443/", "http://user:pass@woco-net.com/", "file:///etc/passwd", "ftp://woco-net.com/",
  ]) {
    await assert.rejects(fetchPublicPage(new URL(url), REQUEST), PageAddressError, url);
  }
});

test("a public name is read, from the address that was checked", async () => {
  serve(html);
  const { d, asked } = deps({ "site.example": ["127.0.0.1"] });
  const page = await fetchPublicPage(site("/gig"), REQUEST, d);
  assert.equal(page.status, 200);
  assert.equal(Buffer.from(page.body).toString(), PAGE);
  assert.deepEqual(hits, ["/gig"]);
  assert.deepEqual(asked, ["site.example"], "one lookup: a second could answer differently");
});

test("a name that resolves to our own network is refused before anything connects", async () => {
  serve(html);
  for (const addresses of [["127.0.0.1"], ["1.1.1.1", "127.0.0.1"], ["127.0.0.1", "1.1.1.1"], []]) {
    await assert.rejects(fetchPublicPage(site(), REQUEST, deps({ "site.example": addresses }, isPublicAddress).d), PageAddressError);
  }
  assert.deepEqual(hits, []);
});

test("a connection left open by other code is not reused: its address was never checked here", async () => {
  serve(html);
  const { d } = deps({ "site.example": ["127.0.0.1"] }, isPublicAddress);
  const agent = globalAgent;
  await new Promise<void>((done, fail) => {
    get(site("/other"), { agent, lookup: (_host, o, cb) => (o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)) }, (res) => {
      res.resume().on("end", () => setImmediate(done));
    }).on("error", fail);
  });
  assert.ok(Object.keys(agent.freeSockets).some((k) => k.startsWith("site.example:")), "the connection is there to be reused");
  await assert.rejects(fetchPublicPage(site(), REQUEST, d), PageAddressError);
  assert.deepEqual(hits, ["/other"]);
  agent.destroy();
});

test("an unknown name and an internal one read the same", async () => {
  const messages = await Promise.all([deps({}), deps({ "site.example": ["10.0.0.1"] }, isPublicAddress)].map(({ d }) =>
    fetchPublicPage(site(), REQUEST, d).then(() => "read", (e: Error) => `${e.name}: ${e.message}`)));
  assert.equal(messages[0], messages[1]);
  assert.match(messages[0]!, /^PageAddressError/);
});

test("a redirect is followed, and checked like the first address", async () => {
  const { d } = deps({ "site.example": ["127.0.0.1"], "internal.example": ["127.0.0.2"] });
  serve((req, res) => (req.url === "/old" ? redirectTo("/new")(req, res) : html(req, res)));
  const moved = await fetchPublicPage(site("/old"), REQUEST, d);
  assert.deepEqual([Buffer.from(moved.body).toString(), moved.url], [PAGE, site("/new").href], "and it says where it ended");
  assert.deepEqual(hits, ["/old", "/new"]);

  for (const to of [`http://127.0.0.2:${port}/`, `http://internal.example:${port}/`, "file:///etc/passwd", "http://[/"]) {
    serve(redirectTo(to));
    await assert.rejects(fetchPublicPage(site(), REQUEST, d), PageAddressError, to);
    assert.equal(hits.length, 1, to);
  }

  serve(redirectTo("/again"));
  await assert.rejects(fetchPublicPage(site(), REQUEST, d), /redirects too many times/);
  assert.equal(hits.length, 6);
});

test("a compressed page is unpacked, and the limit counts what it unpacks to", async () => {
  const { d } = deps({ "site.example": ["127.0.0.1"] });
  for (const [encoding, pack] of [["gzip", gzipSync], ["br", brotliCompressSync], ["deflate", deflateSync]] as const) {
    serve((_, res) => { res.writeHead(200, { "content-type": "text/html", "content-encoding": encoding }).end(pack(PAGE)); });
    assert.equal(Buffer.from((await fetchPublicPage(site(), REQUEST, d)).body).toString(), PAGE, encoding);
  }
  const bomb = gzipSync(Buffer.alloc(32 * 1024 * 1024));
  assert.ok(bomb.length < REQUEST.maxBytes, "small enough to pass a limit on the packed size");
  serve((_, res) => { res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }).end(bomb); });
  assert.equal((await fetchPublicPage(site(), REQUEST, d)).body.length, REQUEST.maxBytes);
});

test("only a successful page of the wanted type has a body", async () => {
  const { d } = deps({ "site.example": ["127.0.0.1"] });
  serve((_, res) => { res.writeHead(404, { "content-type": "text/html" }).end(PAGE); });
  assert.deepEqual(await fetchPublicPage(site(), REQUEST, d), { url: site().href, status: 404, contentType: "text/html", body: new Uint8Array(0) });
  serve((_, res) => { res.writeHead(200, { "content-type": "application/json" }).end("{}"); });
  assert.deepEqual(await fetchPublicPage(site(), REQUEST, d), { url: site().href, status: 200, contentType: "application/json", body: new Uint8Array(0) });
});

test("an answer that is not a page ends the import, whatever shape it has", { timeout: 5000 }, async () => {
  const { d } = deps({ "site.example": ["127.0.0.1"] });
  for (const raw of [
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n", // neither "response" nor "error"
    "not http at all\r\n\r\n",
    "",
  ]) {
    serve((req) => { req.socket.end(raw); });
    await assert.rejects(fetchPublicPage(site(), REQUEST, d), (e: Error) => e.message !== "" && !(e instanceof PageTimeoutError), JSON.stringify(raw));
  }
});

test("the deadline covers a server that never answers and a body that never ends", { timeout: 5000 }, async () => {
  const { d } = deps({ "site.example": ["127.0.0.1"] });
  const quick = { ...REQUEST, timeoutMs: 150 };
  serve(() => {});
  await assert.rejects(fetchPublicPage(site(), quick, d), PageTimeoutError);
  serve((_, res) => { res.writeHead(200, { "content-type": "text/html" }).write("<html>"); });
  await assert.rejects(fetchPublicPage(site(), quick, d), PageTimeoutError);
});
