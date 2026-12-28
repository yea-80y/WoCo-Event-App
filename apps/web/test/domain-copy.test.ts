/**
 * The custom-domain card (creator/builder/DomainLinker.svelte): what it tells an organiser at each stage, the
 * provider steps it fills from the server's address, and the "Use a different domain" switch that used to leave the
 * old domain showing the page.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DomainCheck, DomainRecord } from "@woco/shared/site/custom-domain";
import { problemNote, recordsHeading, stageOf, STAGE_LABEL } from "../src/lib/creator/builder/domain-copy.js";
import { getProviderInstructions } from "../src/lib/creator/builder/domain-instructions.js";

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const check = (over: Partial<DomainCheck>): DomainCheck => ({ hostname: "yourvenue.com", verified: false, live: false, ...over });
const A: DomainRecord = { hostname: "yourvenue.com", type: "A", name: "@", value: "203.0.113.7" };

test("stage: live wins, securing only when the records are right, everything else is adding records", () => {
  assert.equal(stageOf(null), "add");
  assert.equal(stageOf(check({})), "add");
  assert.equal(stageOf(check({ problem: "points-elsewhere" })), "add");
  assert.equal(stageOf(check({ problem: "securing" })), "securing");
  assert.equal(stageOf(check({ live: true })), "live");
  assert.equal(stageOf(check({ live: true, problem: "securing" })), "live");
  assert.equal(STAGE_LABEL.live, "Live");
});

test("a domain pointed elsewhere: what it leads to, the value to change it to, the Cloudflare tip only on Cloudflare", () => {
  const n = problemNote(check({ problem: "points-elsewhere", found: ["198.51.100.20", "198.51.100.21"] }), A, "GoDaddy");
  assert.ok(n);
  assert.match(n.title, /yourvenue\.com still points somewhere else/);
  assert.match(n.body, /198\.51\.100\.20, 198\.51\.100\.21/);
  assert.match(n.body, /Change the record's value to 203\.0\.113\.7\./);
  assert.doesNotMatch(n.body, /grey cloud/);
  const cf = problemNote(check({ problem: "points-elsewhere", found: ["104.16.0.1"] }), A, "Cloudflare");
  assert.match(cf!.body, /DNS only \(grey cloud\)/);
  const unknown = problemNote(check({ problem: "points-elsewhere" }), undefined, undefined);
  assert.match(unknown!.body, /another address/);
  assert.doesNotMatch(unknown!.body, /Change the record/);
});

test("every other diagnosis names the hostname or the record to delete; live and unknown say nothing", () => {
  assert.match(problemNote(check({ problem: "extra-address", found: ["198.51.100.9"] }), A, undefined)!.body, /Delete the record with 198\.51\.100\.9/);
  const v6 = problemNote(check({ problem: "ipv6-elsewhere", found: ["2001:db8::1"] }), A, undefined)!;
  assert.match(v6.title, /AAAA/);
  assert.match(v6.body, /2001:db8::1/);
  assert.match(problemNote(check({ hostname: "www.yourvenue.com", problem: "no-record" }), undefined, undefined)!.title, /www\.yourvenue\.com/);
  assert.match(problemNote(check({ problem: "securing" }), A, undefined)!.body, /records are right/);
  assert.match(problemNote(check({ unreadable: true, problem: "no-record" }), A, undefined)!.title, /couldn't check/);
  assert.equal(problemNote(check({ live: true, problem: "securing" }), A, undefined), null);
  assert.equal(problemNote(check({}), A, undefined), null);
  assert.equal(problemNote(null, A, undefined), null);
});

test("the records heading names the provider, says how many, and turns to 'found' past the first stage", () => {
  assert.equal(recordsHeading(2, "GoDaddy"), "Add these 2 records at GoDaddy");
  assert.equal(recordsHeading(1, "Cloudflare"), "Add this record at Cloudflare");
  assert.equal(recordsHeading(1, "Unknown"), "Add this record at your domain provider");
  assert.equal(recordsHeading(1, undefined), "Add this record at your domain provider");
  assert.equal(recordsHeading(1, "Cloudflare", "securing"), "We found your record");
  assert.equal(recordsHeading(2, "GoDaddy", "live"), "We found your records");
});

test("provider steps carry the server's address, never a copy baked into the app", () => {
  const dns = { ipv4: "203.0.113.7", cnameTarget: "sites.example.test" };
  const source = src("lib/creator/builder/domain-instructions.ts");
  assert.doesNotMatch(source, /46\.225\.174\.72|sites\.woco-net\.com/);
  const names = [...source.matchAll(/^ {2}(?:"([^"]+)"|([A-Za-z0-9]+)): \{$/gm)].map((m) => m[1] ?? m[2]);
  assert.ok(names.length >= 10, `providers found: ${names.join(", ")}`);
  for (const name of [...names, "Unknown"]) {
    const s = getProviderInstructions(name, dns);
    const all = [...s.cnameSteps, ...(s.aRecordSteps ?? []), ...(s.nsSteps ?? []), s.gotcha ?? ""].join("\n");
    assert.doesNotMatch(all, /\{ip\}|\{target\}/, name);
    assert.match(all, /sites\.example\.test|203\.0\.113\.7/, name);
    assert.doesNotMatch(all, /—/, `${name}: owner copy uses " - "`);
  }
  assert.match(getProviderInstructions("GoDaddy", dns).aRecordSteps!.join("\n"), /203\.0\.113\.7/);
});

test("switching domain disconnects the old one unless it became the new one's www, and the card is the one card", () => {
  const card = src("lib/creator/builder/DomainLinker.svelte");
  const connect = card.slice(card.indexOf("async function connect()"), card.indexOf("async function disconnect("));
  assert.match(connect, /old\.hostname !== res\.hostname && old\.hostname !== res\.partner\?\.hostname/);
  assert.match(connect, /await removeDomain\(old\.hostname\)/);
  assert.ok(connect.indexOf("connectDomain(") < connect.indexOf("removeDomain("), "the new domain connects before the old one goes");
  assert.match(connect, /ensureOrganiserUnlock\(\)/);
  // A domain another account holds or held: the proof record is shown, never a bare error.
  assert.match(connect, /e instanceof DomainProofRequired/);
  assert.match(card, /\{@render recordTable\(\[proofShown\.record\], false\)\}/);
  assert.doesNotMatch(card, /#[0-9a-fA-F]{3,8}\b(?![\w-])/, "design tokens only");
  assert.doesNotMatch(card, /46\.225\.174\.72|sites\.woco-net\.com/);

  const eventBuilder = src("lib/creator/SiteBuilder.svelte");
  assert.match(eventBuilder, /<DomainLinker page=\{\{ kind: "event", id: createdEventId \}\}/);
  assert.doesNotMatch(eventBuilder, /verifyDomainDns|registerDomain|hostname\.split\('\.'\)\[0\]/);
  assert.match(src("lib/creator/builder/MultiSiteBuilder.svelte"), /<DomainLinker page=\{\{ kind: 'site', id: site\.siteId \}\}/);
});
