import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beginDeploy, CLIENT_POINTER_HOLD_MS, nextIndexOf, updateAddress, updateSigned } from "../src/lib/site/deploy-guard.ts";

const OWNER = "ab".repeat(20);
const update = (topic: string, index: number) => ({ owner: OWNER, topic, index });
const free = (key: string) => {
  const end = beginDeploy(key);
  end?.();
  return end !== null;
};

test("a deploy claims its key once; a plain release frees it straight away", () => {
  const end = beginDeploy("site:a");
  assert.ok(end);
  assert.equal(beginDeploy("site:a"), null, "an overlapping deploy is refused");
  end();
  assert.ok(free("site:a"), "free after release");
});

test("a release that handed the pointer to the client keeps the key until that update is stored, or its time is up", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  beginDeploy("site:b")!(update("b", 3));
  updateSigned(updateAddress(update("b", 2)));
  updateSigned(updateAddress(update("other", 3)));
  updateSigned(updateAddress({ ...update("b", 3), owner: "cd".repeat(20) }));
  assert.ok(!free("site:b"), "still held: none of those is the update it waits for");
  t.mock.timers.tick(4_000);
  updateSigned(updateAddress({ ...update("b", 3), owner: `0x${OWNER.toUpperCase()}` }));
  assert.ok(free("site:b"));

  beginDeploy("site:b")!(update("b", 4));
  t.mock.timers.tick(CLIENT_POINTER_HOLD_MS - 1);
  assert.ok(!free("site:b"), "the first one's clock has nothing to do with the second");
  t.mock.timers.tick(1);
  assert.ok(free("site:b"), "a browser that never signed holds nobody up for good");
  assert.ok(CLIENT_POINTER_HOLD_MS >= 5_000, "the hold covers the client's sign-and-post");
});

test("an update number seen taken is never given out again, whatever a lookup still says", () => {
  const feed = { owner: OWNER, topic: "c" };
  assert.equal(nextIndexOf(feed, 0n), 0n);
  beginDeploy("site:c")!(update("c", 5));
  assert.equal(nextIndexOf(feed, 5n), 5n, "not signed yet");
  updateSigned(updateAddress(update("c", 5)));
  assert.equal(nextIndexOf(feed, 5n), 6n, "the lookup lags");
  assert.equal(nextIndexOf(feed, 9n), 9n, "somebody else moved it on");
  assert.equal(nextIndexOf({ owner: "cd".repeat(20), topic: "c" }, 0n), 0n, "a page under a new key starts at the beginning");
});

test("both deploy routes hold the key when the pointer index went to the client", () => {
  for (const [file, assign] of [
    ["../src/routes/sites.ts", "multisiteFeed = {"],
    ["../src/routes/site.ts", "pageFeed = {"],
  ] as const) {
    const s = readFileSync(new URL(file, import.meta.url), "utf-8");
    const handOffs = s.split(assign).length - 1;
    const holds = s.split("toSign = {").length - 1;
    assert.ok(handOffs > 0 && holds === handOffs, `${file}: every client pointer hand-off sets the hold`);
    assert.match(s, /endDeploy\?\.\(toSign\);/, `${file}: release passes the hold`);
    assert.equal(s.split(/(?<!import .*)resolveFeedNextIndex\(/).length - 1, s.split(/nextIndexOf\(\{[^}]*\}, await resolveFeedNextIndex\(/).length - 1, `${file}: every index goes through nextIndexOf`);
  }
  const sites = readFileSync(new URL("../src/routes/sites.ts", import.meta.url), "utf-8");
  assert.match(sites, /failed\.find\(\(r\) => !isStorageBusy\(r\.reason\)\) \?\? failed\[0\]/, "a real fault outranks busy");
});
