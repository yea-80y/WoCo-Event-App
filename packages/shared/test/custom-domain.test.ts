/**
 * Which records an organiser adds for a custom domain (`src/site/custom-domain.ts`), and what counts as a domain.
 * The builders show these records and the server checks them, so a wrong plan is a domain that never connects.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { normaliseHostname, planDomain, registrableDomain } from "../src/site/custom-domain.js";

const TARGET = { ipv4: "203.0.113.7", cnameTarget: "sites.example.net" };

test("a root domain takes an A record, and its www comes with it as a CNAME", () => {
  assert.deepEqual(planDomain("mybar.com", TARGET), {
    primary: "mybar.com",
    partner: "www.mybar.com",
    records: [
      { hostname: "mybar.com", type: "A", name: "@", value: "203.0.113.7" },
      { hostname: "www.mybar.com", type: "CNAME", name: "www", value: "sites.example.net" },
    ],
  });
});

test("a www address is the primary, and its root comes with it; its own record is listed first", () => {
  const plan = planDomain("www.mybar.co.uk", TARGET);
  assert.equal(plan.primary, "www.mybar.co.uk");
  assert.equal(plan.partner, "mybar.co.uk");
  assert.deepEqual(plan.records.map((r) => [r.hostname, r.type, r.name]), [
    ["www.mybar.co.uk", "CNAME", "www"],
    ["mybar.co.uk", "A", "@"],
  ]);
});

test("any other subdomain takes one CNAME, named relative to the domain", () => {
  assert.deepEqual(planDomain("tickets.mybar.com", TARGET), {
    primary: "tickets.mybar.com",
    partner: null,
    records: [{ hostname: "tickets.mybar.com", type: "CNAME", name: "tickets", value: "sites.example.net" }],
  });
  assert.equal(planDomain("a.b.mybar.co.uk", TARGET).records[0].name, "a.b");
});

test("the registered domain keeps a country's second level", () => {
  assert.equal(registrableDomain("events.mybar.co.uk"), "mybar.co.uk");
  assert.equal(registrableDomain("mybar.com.au"), "mybar.com.au");
  assert.equal(registrableDomain("events.mybar.io"), "mybar.io");
  assert.equal(registrableDomain("mybar.com"), "mybar.com");
});

test("what an organiser pastes becomes a hostname", () => {
  assert.equal(normaliseHostname("  https://WWW.MyBar.com/events?x=1#top "), "www.mybar.com");
  assert.equal(normaliseHostname("mybar.com:443"), "mybar.com");
  assert.equal(normaliseHostname("mybar.com."), "mybar.com");
  assert.equal(normaliseHostname("tickets.my-bar.co.uk"), "tickets.my-bar.co.uk");
});

test("things that are not a domain anyone can point are refused", () => {
  for (const bad of [
    "", "mybar", "203.0.113.7", "*.mybar.com", "my bar.com", "-mybar.com", "mybar-.com", `${"a".repeat(64)}.com`,
    "events.woco-net.com", "woco-net.com", "name.eth", "name.eth.limo", "printer.local", "localhost",
  ]) {
    assert.equal(normaliseHostname(bad), null, bad);
  }
});
