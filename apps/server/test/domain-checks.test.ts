/**
 * Reading a custom domain's DNS and checking it end to end (dns-check.ts, check.ts, serving-check.ts).
 *
 * What an organiser is told comes from here: a wrong diagnosis sends them to fix the wrong record, and a check that
 * reads live too early (or keeps reading live after they point the domain away) is a domain that does not work.
 *
 * MUTATION: drop any diagnosis branch, probe when the records lead elsewhere, let a token answer twice or for
 * another host, or accept a probe answer naming another host, and a case goes red.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseDns, type DnsReader } from "../src/lib/domains/dns-check.js";
import { checkDomain } from "../src/lib/domains/check.js";
import { answerProbe, issueProbeToken, probeServing, PROBE_PATH } from "../src/lib/domains/serving-check.js";

const TARGET = { ipv4: "203.0.113.7", cnameTarget: "sites.example.net" };

function reader(map: Record<string, { cname?: string[]; a?: string[]; aaaa?: string[]; txt?: string[] }>): DnsReader {
  return {
    cname: async (h) => map[h]?.cname ?? [],
    a: async (h) => map[h]?.a ?? [],
    aaaa: async (h) => map[h]?.aaaa ?? [],
    txt: async (h) => map[h]?.txt ?? [],
    ns: async () => [],
  };
}

// ── DNS ──────────────────────────────────────────────────────────────────────

test("a subdomain is right with a CNAME to us (any case, trailing dot), or an A record to us", async () => {
  assert.deepEqual(await diagnoseDns("tickets.mybar.com", TARGET, reader({ "tickets.mybar.com": { cname: ["Sites.Example.NET."] } })), { ok: true });
  assert.deepEqual(await diagnoseDns("tickets.mybar.com", TARGET, reader({ "tickets.mybar.com": { a: ["203.0.113.7"] } })), { ok: true });
});

test("a subdomain whose CNAME leads elsewhere says where", async () => {
  assert.deepEqual(
    await diagnoseDns("tickets.mybar.com", TARGET, reader({ "tickets.mybar.com": { cname: ["old-host.example.org."], a: ["198.51.100.1"] } })),
    { ok: false, problem: "points-elsewhere", found: ["old-host.example.org"] },
  );
});

test("nothing at the name yet", async () => {
  assert.deepEqual(await diagnoseDns("mybar.com", TARGET, reader({})), { ok: false, problem: "no-record" });
});

test("a root domain is right with our address alone; another address or an IPv6 one is named", async () => {
  assert.deepEqual(await diagnoseDns("mybar.com", TARGET, reader({ "mybar.com": { a: ["203.0.113.7"] } })), { ok: true });
  assert.deepEqual(
    await diagnoseDns("mybar.com", TARGET, reader({ "mybar.com": { a: ["203.0.113.7", "198.51.100.1"] } })),
    { ok: false, problem: "extra-address", found: ["198.51.100.1"] },
  );
  assert.deepEqual(
    await diagnoseDns("mybar.com", TARGET, reader({ "mybar.com": { a: ["203.0.113.7"], aaaa: ["2001:db8::1"] } })),
    { ok: false, problem: "ipv6-elsewhere", found: ["2001:db8::1"] },
  );
  assert.deepEqual(
    await diagnoseDns("mybar.com", TARGET, reader({ "mybar.com": { a: ["198.51.100.1"] } })),
    { ok: false, problem: "points-elsewhere", found: ["198.51.100.1"] },
  );
  // A root's CNAME (flattened at some providers) is judged by the addresses it gives.
  assert.deepEqual(
    await diagnoseDns("mybar.com", TARGET, reader({ "mybar.com": { cname: ["other.example.org"], a: ["203.0.113.7"] } })),
    { ok: true },
  );
});

test("a DNS read that fails is not an answer", async () => {
  const failing: DnsReader = {
    cname: async () => { throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); },
    a: async () => [],
    aaaa: async () => [],
    txt: async () => [],
    ns: async () => [],
  };
  assert.deepEqual(await diagnoseDns("mybar.com", TARGET, failing), { ok: false, unreadable: true });
});

// ── Proof of control ─────────────────────────────────────────────────────────

test("a proof value is random per claim, read only under _woco-verify, and a failed read is no proof", async () => {
  const { newProofValue, txtHasValue } = await import("../src/lib/domains/proof.js");
  const { proofRecord } = await import("@woco/shared/site/custom-domain");
  const v = newProofValue();
  assert.match(v, /^woco-verify=[0-9a-f]{32}$/);
  assert.notEqual(newProofValue(), v);

  assert.deepEqual(proofRecord("mybar.com", v), { hostname: "_woco-verify.mybar.com", type: "TXT", name: "_woco-verify", value: v });
  assert.equal(proofRecord("tickets.mybar.com", v).name, "_woco-verify.tickets");
  assert.equal(proofRecord("thevenue.co.uk", v).name, "_woco-verify");

  assert.equal(await txtHasValue("mybar.com", v, reader({ "_woco-verify.mybar.com": { txt: ["other", ` ${v} `] } })), true);
  assert.equal(await txtHasValue("mybar.com", v, reader({ "_woco-verify.mybar.com": { txt: [newProofValue()] } })), false);
  assert.equal(await txtHasValue("mybar.com", v, reader({ "mybar.com": { txt: [v] } })), false, "only under _woco-verify");
  const failing = { ...reader({}), txt: async () => { throw new Error("SERVFAIL"); } };
  assert.equal(await txtHasValue("mybar.com", v, failing), false);
});

test("the system reader: no such record reads as none, a timeout throws, a long TXT record's chunks join", async () => {
  const { dnsReaderFrom } = await import("../src/lib/domains/dns-check.js");
  const fail = (code: string) => async () => { throw Object.assign(new Error(code), { code }); };
  const r = dnsReaderFrom({
    resolveCname: fail("ENODATA") as never,
    resolve4: fail("ENOTFOUND") as never,
    resolve6: fail("ETIMEOUT") as never,
    resolveTxt: (async () => [["woco-verify=", "abc"], ["v=spf1 -all"]]) as never,
    resolveNs: (async () => ["ns1.example.net"]) as never,
  });
  assert.deepEqual(await r.ns("mybar.com"), ["ns1.example.net"]);
  assert.deepEqual(await r.cname("mybar.com"), []);
  assert.deepEqual(await r.a("mybar.com"), []);
  await assert.rejects(r.aaaa("mybar.com"), /ETIMEOUT/);
  assert.deepEqual(await r.txt("_woco-verify.mybar.com"), ["woco-verify=abc", "v=spf1 -all"]);
});

// ── The whole check ──────────────────────────────────────────────────────────

const NOW = () => new Date("2026-12-28T20:00:00Z");

function probeSpy(answer: boolean) {
  const calls: string[] = [];
  return { calls, probe: async (h: string) => { calls.push(h); return answer; } };
}

test("live only when the records are right AND visitors reach the page over HTTPS", async () => {
  const ok = reader({ "mybar.com": { a: ["203.0.113.7"] } });
  const yes = probeSpy(true);
  assert.deepEqual(await checkDomain({ hostname: "mybar.com" }, TARGET, { reader: ok, probe: yes.probe, now: NOW }), {
    hostname: "mybar.com", verified: true, live: true, checkedAt: "2026-12-28T20:00:00.000Z",
  });
  const no = probeSpy(false);
  const securing = await checkDomain({ hostname: "mybar.com" }, TARGET, { reader: ok, probe: no.probe, now: NOW });
  assert.equal(securing.live, false);
  assert.equal(securing.verified, true);
  assert.equal(securing.problem, "securing");
});

test("records that lead elsewhere are never probed: a certificate outlives a DNS change", async () => {
  const away = reader({ "mybar.com": { a: ["198.51.100.1"] } });
  const spy = probeSpy(true);
  const r = await checkDomain({ hostname: "mybar.com", provider: "GoDaddy" }, TARGET, { reader: away, probe: spy.probe, now: NOW });
  assert.equal(r.live, false);
  assert.equal(r.problem, "points-elsewhere");
  assert.deepEqual(spy.calls, []);
  const none = probeSpy(true);
  await checkDomain({ hostname: "mybar.com", provider: "Cloudflare" }, TARGET, { reader: reader({}), probe: none.probe, now: NOW });
  assert.deepEqual(none.calls, [], "no records at all: nothing to probe, even on Cloudflare");
});

test("behind Cloudflare's proxy, DNS shows Cloudflare: there the end-to-end check is the evidence", async () => {
  const proxied = reader({ "tickets.mybar.com": { a: ["198.51.100.9"] } });
  const spy = probeSpy(true);
  const r = await checkDomain({ hostname: "tickets.mybar.com", provider: "Cloudflare" }, TARGET, { reader: proxied, probe: spy.probe, now: NOW });
  assert.equal(r.live, true);
  assert.deepEqual(spy.calls, ["tickets.mybar.com"]);
  const down = await checkDomain({ hostname: "tickets.mybar.com", provider: "Cloudflare" }, TARGET, { reader: proxied, probe: probeSpy(false).probe, now: NOW });
  assert.equal(down.live, false);
  assert.equal(down.problem, "points-elsewhere");
});

// ── The "it's live" email ────────────────────────────────────────────────────

test("the live email names the domain and its www, escaped, and is skipped with no address", async () => {
  const { buildLiveNotice, createLiveNotifier } = await import("../src/lib/domains/live-notice.js");
  const msg = buildLiveNotice("mybar.com", "www.mybar.com");
  assert.equal(msg.subject, "mybar.com is live");
  assert.match(msg.text, /live at mybar\.com/);
  assert.match(msg.text, /www\.mybar\.com are sent there too/);
  assert.match(msg.html, /href="https:\/\/mybar\.com"/);
  assert.doesNotMatch(buildLiveNotice("a.com", null).text, /sent there too/);
  assert.match(buildLiveNotice('x"><b>.com', null).html, /x&quot;&gt;&lt;b&gt;\.com/);

  const sent: string[] = [];
  const entry = { hostname: "mybar.com", ownerAddress: "0xabc", feedManifestHash: "", contentHash: "", verified: true, createdAt: "" };
  const notify = createLiveNotifier(
    { organiserEmail: async () => "org@example.com", send: async (m) => { sent.push(`${m.to} ${m.subject}`); } },
    async () => "www.mybar.com",
  );
  await notify(entry);
  assert.deepEqual(sent, ["org@example.com mybar.com is live"]);
  const silent = createLiveNotifier({ organiserEmail: async () => null, send: async (m) => { sent.push(m.to); } }, async () => null);
  await silent(entry);
  assert.equal(sent.length, 1);
});

// ── The end-to-end request ───────────────────────────────────────────────────

test("a probe token answers once, for its own host, before it expires", () => {
  const t = issueProbeToken("mybar.com", 1_000);
  assert.equal(answerProbe("other.com", t, 1_001), false);
  assert.equal(answerProbe("mybar.com", t, 1_001), true);
  assert.equal(answerProbe("mybar.com", t, 1_002), false, "used");
  const late = issueProbeToken("mybar.com", 1_000);
  assert.equal(answerProbe("mybar.com", late, 61_000), false, "expired");
  assert.equal(answerProbe("mybar.com", "not-a-token", 1_001), false);
});

test("the probe asks OUR address for the domain by name, and passes only on this process's answer", async () => {
  const seen: Array<{ ip: string; hostname: string; path: string }> = [];
  const relay = async (o: { ip: string; hostname: string; path: string }) => {
    seen.push(o);
    const token = o.path.slice(PROBE_PATH.length);
    return answerProbe(o.hostname, token)
      ? { status: 200, body: JSON.stringify({ ok: true, hostname: o.hostname }) }
      : { status: 404, body: "Not found" };
  };
  assert.equal(await probeServing("mybar.com", "203.0.113.7", relay), true);
  assert.deepEqual(seen.map((s) => [s.ip, s.hostname, s.path.startsWith(PROBE_PATH)]), [["203.0.113.7", "mybar.com", true]]);

  const otherServer = async () => ({ status: 200, body: JSON.stringify({ ok: true, hostname: "someone-else.com" }) });
  assert.equal(await probeServing("mybar.com", "203.0.113.7", otherServer), false);
  assert.equal(await probeServing("mybar.com", "203.0.113.7", async () => ({ status: 404, body: "" })), false);
  assert.equal(await probeServing("mybar.com", "203.0.113.7", async () => null), false, "TLS refused (wrong certificate)");
  assert.equal(await probeServing("mybar.com", "203.0.113.7", async () => ({ status: 200, body: "<html>" })), false);
  const errorPage = async () => ({ status: 503, body: JSON.stringify({ ok: true, hostname: "mybar.com" }) });
  assert.equal(await probeServing("mybar.com", "203.0.113.7", errorPage), false, "only a 200 passes");
});

test("the probe's request goes to our address with the domain as SNI and Host, so the certificate is checked for it", async () => {
  const { probeRequestOptions } = await import("../src/lib/domains/serving-check.js");
  const o = probeRequestOptions("203.0.113.7", "mybar.com", "/.well-known/woco-domain/t", 20_000);
  assert.equal(o.host, "203.0.113.7");
  assert.equal(o.port, 443);
  assert.equal(o.servername, "mybar.com");
  assert.deepEqual(o.headers, { Host: "mybar.com" });
  assert.equal(o.method, "GET");
  assert.equal(o.timeout, 20_000);
});
