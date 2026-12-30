// What search engines and link previews are told about the front page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const one = (re: RegExp) => {
  const all = [...page.matchAll(new RegExp(re, "g"))];
  assert.equal(all.length, 1, String(re));
  return all[0]![1]!;
};
const NAME = "WoCo World Computer";
const told = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]!));

test("the name comes first, and a result shows the title whole", () => {
  const title = one(/<title>([^<]*)<\/title>/);
  assert.ok(title.startsWith(`${NAME} - `), title);
  assert.ok(title.length <= 63, "measured at 575px; results are cut at about 600");
  assert.equal(one(/<meta property="og:title" content="([^"]*)"/), title);
});

test("our name stands above our results, not the gateway's", () => {
  assert.equal(told.length, 2);
  assert.deepEqual(told[0], {
    "@context": "https://schema.org", "@type": "WebSite", name: NAME, alternateName: ["WoCo", "woco.eth.limo"], url: "https://woco.eth.limo/",
  });
  assert.equal(one(/<meta property="og:site_name" content="([^"]*)"/), NAME);
});

test("the company is the site: same names and address, our logo, our own pages elsewhere", () => {
  assert.deepEqual(told[1], {
    "@context": "https://schema.org", "@type": "Organization", name: told[0].name, alternateName: told[0].alternateName, url: told[0].url,
    logo: one(/<meta property="og:image" content="([^"]*)"/), sameAs: ["https://www.linkedin.com/company/woco-world-computer"],
  });
});

test("the description says what WoCo does, in the front page's own words", () => {
  const said = one(/<meta name="description" content="([^"]*)"/);
  assert.equal(one(/<meta property="og:description" content="([^"]*)"/), said);
  assert.ok(said.length <= 160, String(said.length));
  const front = readFileSync(new URL("../src/lib/landing/Splitter.svelte", import.meta.url), "utf8").replace(/\s+/g, " ").toLowerCase();
  for (const words of ["ticketing and websites for event organisers", "sell tickets from your own page and build a following that stays yours", "no upfront cost, no monthly bill"]) {
    assert.ok(said.toLowerCase().includes(words) && front.includes(words), words);
  }
  assert.doesNotMatch(page, /noindex/);
});
