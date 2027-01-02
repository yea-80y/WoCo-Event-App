import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beginDeploy, CLIENT_POINTER_HOLD_MS, nextIndexOf, TAKEN_MS, updateAddress, updateTaken } from "../src/lib/site/deploy-guard.ts";

const OWNER = "ab".repeat(20);
const update = (topic: string, index: number) => ({ owner: OWNER, topic, index });
const stored = (topic: string, index: number) => updateTaken(updateAddress(update(topic, index)));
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
  assert.equal(stored("b", 2), undefined);
  assert.equal(stored("other", 3), undefined);
  assert.equal(updateTaken(updateAddress({ ...update("b", 3), owner: "cd".repeat(20) })), undefined);
  assert.ok(!free("site:b"), "still held: none of those is the update it waits for");
  t.mock.timers.tick(4_000);
  assert.deepEqual(updateTaken(updateAddress({ ...update("b", 3), owner: `0x${OWNER.toUpperCase()}` })), update("b", 3));
  assert.ok(free("site:b"));
  assert.equal(stored("b", 3), undefined, "said once");

  beginDeploy("site:b")!(update("b", 4));
  t.mock.timers.tick(CLIENT_POINTER_HOLD_MS - 1);
  assert.ok(!free("site:b"), "the first one's clock has nothing to do with the second");
  t.mock.timers.tick(1);
  assert.ok(free("site:b"), "a browser that never signed holds nobody up for good");
  assert.ok(CLIENT_POINTER_HOLD_MS >= 5_000, "the hold covers the client's sign-and-post");
});

test("a signature later than the hold still counts, and frees no deploy but its own", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const feed = { owner: OWNER, topic: "late" };
  beginDeploy("site:late")!(update("late", 3));
  t.mock.timers.tick(CLIENT_POINTER_HOLD_MS);
  const second = beginDeploy("site:late");
  assert.ok(second, "nobody waits for it any more");
  assert.deepEqual(stored("late", 3), update("late", 3));
  assert.equal(beginDeploy("site:late"), null, "the second is still running");
  second(update("late", 4));
  assert.equal(nextIndexOf(feed, 3n), 4n, "a lookup that lags is not given 3 again");
});

test("an update number seen taken is not given out again while a lookup may lag, and one that storage lost is, after that", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const feed = { owner: OWNER, topic: "c" };
  assert.equal(nextIndexOf(feed, 0n), 0n);
  beginDeploy("site:c")!(update("c", 5));
  assert.equal(nextIndexOf(feed, 5n), 5n, "not signed yet");
  stored("c", 5);
  assert.equal(nextIndexOf(feed, 5n), 6n, "the lookup lags");
  assert.equal(nextIndexOf({ owner: "cd".repeat(20), topic: "c" }, 0n), 0n, "a page under a new key starts at the beginning");
  t.mock.timers.tick(TAKEN_MS - 1);
  assert.equal(nextIndexOf(feed, 5n), 6n);
  t.mock.timers.tick(1);
  assert.equal(nextIndexOf(feed, 5n), 5n, "2 minutes on it is not lag: nothing is there, and the next update fills the gap");

  beginDeploy("site:c")!(update("c", 5));
  stored("c", 5);
  assert.equal(nextIndexOf(feed, 9n), 9n, "somebody else moved it on");
});

test("both deploy routes hold the key when the pointer index went to the client, and say which build it is for", () => {
  for (const [file, assign] of [
    ["../src/routes/sites.ts", "multisiteFeed = {"],
    ["../src/routes/site.ts", "pageFeed = {"],
  ] as const) {
    const s = readFileSync(new URL(file, import.meta.url), "utf-8");
    const handOffs = s.split(assign).length - 1;
    const holds = s.split("toSign = {").length - 1;
    assert.ok(handOffs > 0 && holds === handOffs, `${file}: every client pointer hand-off sets the hold`);
    assert.match(s, /toSign\.build = \{ manifest: feedManifestHash, latestRef: contentHash, words: [^}]*, dest: [^}]* \};/, file);
    assert.match(s, /endDeploy\?\.\(toSign\);/, `${file}: release passes the hold`);
    assert.equal(s.split(/(?<!import .*)resolveFeedNextIndex\(/).length - 1, s.split(/nextIndexOf\(\{[^}]*\}, await resolveFeedNextIndex\(/).length - 1, `${file}: every index goes through nextIndexOf`);
  }
  const sites = readFileSync(new URL("../src/routes/sites.ts", import.meta.url), "utf-8");
  assert.match(sites, /failed\.find\(\(r\) => !isStorageBusy\(r\.reason\)\) \?\? failed\[0\]/, "a real fault outranks busy");
});
