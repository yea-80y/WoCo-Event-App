/**
 * The event place picker (owner, 2026-10-15): one search box, manual entry only
 * when a search has ANSWERED and found nothing useful - never because it is slow -
 * and no event published or saved without a place or Online.
 *
 * The geocoder module runs under Node against a stubbed fetch. The components
 * declare `$state`, which Node cannot load, so they are checked by SOURCE SCAN.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { photonUrl, zoneBias, searchPlaces, cachedPlaces, type PlaceResult } from "../src/lib/geo/photon.js";
import type { LinkPlace } from "../src/lib/creator/events/event-drafts.js";
import { withLinkNames } from "../src/lib/creator/events/link-place.js";

const SRC = new URL("../src/", import.meta.url).pathname;
const read = (p: string) => readFileSync(SRC + p, "utf-8");
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const PUB_FEATURE = {
  properties: { name: "The Abington Public House", street: "Wellingborough Road", housenumber: "383", city: "Northampton", country: "United Kingdom", countrycode: "GB", osm_key: "amenity", osm_value: "pub" },
  geometry: { coordinates: [-0.8705699, 52.2457874] },
};

const found = async (properties: object) => {
  stubFetch(async () => json({ features: [{ properties: { countrycode: "GB", city: "Leeds", ...properties }, geometry: { coordinates: [-1.5, 53.8] } }] }));
  const r = await searchPlaces(`place ${JSON.stringify(properties)}`);
  assert.equal(r.status, "ok");
  return r.status === "ok" ? r.results[0]! : assert.fail();
};

test("a road is where a venue is, not its name", async () => {
  const road = await found({ name: "Mill Lane", osm_key: "highway", osm_value: "residential" });
  assert.deepEqual([road.label, road.venue, road.address], ["Mill Lane", undefined, "Mill Lane"]);
  const house = await found({ street: "Mill Lane", housenumber: "12", osm_key: "place", osm_value: "house" });
  assert.deepEqual([house.venue, house.address, house.city, house.label], [undefined, "12 Mill Lane", "Leeds", "12 Mill Lane"]);
  const town = await found({ name: "Leeds", city: undefined, postcode: "LS1", osm_key: "place", osm_value: "city" });
  assert.deepEqual([town.city, town.venue, town.address, town.secondary], ["Leeds", undefined, undefined, ""]);
  const one = await found({ name: "Mill Lane", osm_key: "highway", postcode: "LS1 4AB" });
  assert.equal(one.secondary, "Leeds, LS1 4AB", "two roads of one name are told apart");
  const stop = await found({ name: "Mill Lane Stop", street: "Mill Lane", osm_key: "highway", osm_value: "bus_stop" });
  assert.deepEqual([stop.venue, stop.address], ["Mill Lane Stop", "Mill Lane"], "a bus stop has a name of its own");
});

test("what the map cannot name is called what the link calls it", () => {
  const link = { place: "x", venue: "The Old Mill", address: "12 Mill Lane, LS1 4AB", city: "Leeds" };
  const at = (change: Partial<PlaceResult>): PlaceResult => ({ label: "l", secondary: "s", city: "Leeds", lat: 1, lng: 2, ...change });
  const named = (change: Partial<PlaceResult>, from: LinkPlace = link) => { const r = withLinkNames(at(change), from); return [r.venue, r.address, r.city, r.lat]; };
  assert.deepEqual(named({ address: "Mill Lane" }), ["The Old Mill", "12 Mill Lane, LS1 4AB", "Leeds", 1], "a road: the link has the number");
  assert.deepEqual(named({}), ["The Old Mill", "12 Mill Lane, LS1 4AB", "Leeds", 1], "only the town");
  assert.deepEqual(named({ address: "7 High Street" }), ["The Old Mill", "7 High Street", "Leeds", 1], "another road: the one they picked");
  assert.deepEqual(named({ address: "Mill Lane", city: "Maidstone" }), [undefined, "Mill Lane", "Maidstone", 1], "another town: nothing of the link's");
  assert.deepEqual(named({ city: "Mill Hill" }), [undefined, undefined, "Mill Hill", 1]);
  assert.deepEqual(named({ address: "Mill Lane", city: "London" }, { ...link, city: "Shoreditch, London" }).slice(0, 2), ["The Old Mill", "12 Mill Lane, LS1 4AB"], "the same town said more closely");
  assert.deepEqual(named({ address: "2 Mill Lane" }), ["The Old Mill", "2 Mill Lane", "Leeds", 1], "12 is not 2");
  assert.deepEqual(named({ venue: "The Mill", address: "Mill Lane" }), ["The Mill", "Mill Lane", "Leeds", 1], "a place with a name keeps it");
  assert.deepEqual(named({ address: "Mill Lane" }, { place: "x", venue: "The Old Mill", address: "" }), ["The Old Mill", "Mill Lane", "Leeds", 1]);
  assert.deepEqual(named({}, { place: "x" }), [undefined, undefined, "Leeds", 1], "a draft kept before links had an address");
});

type FetchFn = typeof fetch;
const realFetch = globalThis.fetch;
function stubFetch(fn: (url: string, init?: RequestInit) => Promise<Response>) {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => fn(String(input), init)) as FetchFn;
}
test.afterEach(() => { globalThis.fetch = realFetch; });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("the URL: towns-only adds the city layer; a bias ranks, rounded to ~1 km", () => {
  const venue = new URL(photonUrl("Abington Pub", "place"));
  assert.equal(venue.searchParams.get("q"), "Abington Pub");
  assert.equal(venue.searchParams.get("layer"), null);
  const town = new URL(photonUrl("Ketter", "town", { lat: 52.245787, lng: -0.870569 }));
  assert.equal(town.searchParams.get("layer"), "city");
  assert.equal(town.searchParams.get("lat"), "52.25");
  assert.equal(town.searchParams.get("lon"), "-0.87");
});

test("a first-time organiser's search leans toward their time zone, and an unknown zone adds nothing", () => {
  assert.ok(zoneBias("Europe/London"));
  assert.equal(zoneBias("Mars/Olympus"), undefined);
  assert.equal(zoneBias(undefined), undefined);
});

test("a search that answers returns its places, and the same query is then answered without the network", async () => {
  let calls = 0;
  stubFetch(async () => { calls++; return json({ features: [PUB_FEATURE] }); });
  const out = await searchPlaces("abington public house");
  assert.equal(out.status, "ok");
  assert.equal(out.status === "ok" && out.results[0]?.venue, "The Abington Public House");
  assert.equal(out.status === "ok" && out.results[0]?.countryCode, "GB");
  assert.ok(cachedPlaces("Abington Public House  "), "case and spacing do not miss the cache");
  await searchPlaces("Abington Public House");
  assert.equal(calls, 1);
});

test("a failed lookup is an ERROR, never 'no match' - so it cannot offer manual entry", async () => {
  stubFetch(async () => json({ message: "rate limited" }, 429));
  assert.deepEqual(await searchPlaces("failing query one"), { status: "error" });
  stubFetch(async () => { throw new TypeError("network down"); });
  assert.deepEqual(await searchPlaces("failing query two"), { status: "error" });
  assert.equal(cachedPlaces("failing query one"), undefined, "a failure is not remembered as an answer");
});

test("an empty answer is a real 'no match'", async () => {
  stubFetch(async () => json({ features: [] }));
  assert.deepEqual(await searchPlaces("joes barn nowhere"), { status: "ok", results: [] });
});

test("a search replaced by a newer one on the same box is superseded, not an error", async () => {
  stubFetch((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  }));
  const first = searchPlaces("slow first query");
  stubFetch(async () => json({ features: [PUB_FEATURE] }));
  const second = searchPlaces("second query");
  assert.deepEqual(await first, { status: "superseded" });
  assert.equal((await second).status, "ok");
});

test("the town box and the venue box do not cancel each other", async () => {
  let release!: () => void;
  stubFetch((url, init) => url.includes("layer=city")
    ? Promise.resolve(json({ features: [] }))
    : new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      release = () => resolve(json({ features: [PUB_FEATURE] }));
    }));
  const venue = searchPlaces("venue box query");
  const town = await searchPlaces("town box query", "town");
  assert.equal(town.status, "ok");
  release();
  assert.equal((await venue).status, "ok");
});

// ---------------------------------------------------------------------------
// The components
// ---------------------------------------------------------------------------

const SEARCH = code(read("lib/creator/events/PlaceSearch.svelte"));
const PICKER = code(read("lib/creator/events/LocationPicker.svelte"));
const EDITOR = code(read("lib/creator/events/EventEditor.svelte"));
const PANEL = code(read("lib/creator/events/EditEventPanel.svelte"));
const BUTTON = code(read("lib/creator/events/PublishButton.svelte"));

test("manual entry is offered only for the query a finished search answered", () => {
  assert.match(SEARCH, /const current = \$derived\(answered && answered\.query === query\.trim\(\) && !loading \? answered : null\);/);
  // Every place that offers it is behind an answered, successful search.
  const offers = [...SEARCH.matchAll(/onclick=\{manual\}|mousedown[^\n]*manual\(\)/g)].length;
  assert.equal(offers, 2, "the dropdown row and the no-match note - nowhere else");
  assert.match(SEARCH, /\{#if onmanual && current\?\.status === "ok"\}/);
  assert.match(SEARCH, /const noMatch = \$derived\(current\?\.status === "ok" && results\.length === 0\);/);
  assert.match(SEARCH, /\{#if current\?\.status === "error"\}[\s\S]*?Try again[\s\S]*?\{:else if noMatch\}/, "an error offers a retry, not manual entry");
});

test("the place comes from the picker alone - no free-text location box is left", () => {
  for (const [name, src] of [["EventEditor", EDITOR], ["EditEventPanel", PANEL]] as const) {
    assert.doesNotMatch(src, /bind:value=\{location\}/, `${name} must not keep a separate location box`);
    assert.match(src, /<LocationPicker bind:geo bind:location(?: \{linkPlace\})? \/>/, `${name} must render the picker`);
  }
});

test("online, a picked place, or a venue with a picked town - each writes a place", () => {
  assert.match(PICKER, /if \(mode === "online"\) return \{ geo: \{ online: true \}, line: "Online" \};/);
  assert.match(PICKER, /if \(!venue \|\| !town\) return \{ geo: undefined, line: "" \};/, "manual entry needs the town's coordinates");
  assert.match(PICKER, /lat: town\.lat,\s*lng: town\.lng,/);
  assert.match(PICKER, /const g: EventGeo = \{ lat: place\.lat, lng: place\.lng \};/);
});

test("publish and save both wait for a place", () => {
  assert.match(BUTTON, /const hasPlace = \$derived\(eventHasPlace\(geo\)\);/);
  assert.match(BUTTON, /const canPublish = \$derived\(\s*title\.trim\(\) &&\s*hasPlace &&/);
  assert.match(PANEL, /const canSave = \$derived\(.*&& hasPlace\);/);
  assert.match(PANEL, /if \(geo && !geoEqual\(geo, event\.geo\)\) updates\.geo = geo;/, "an edit never sends an empty geo");
});
