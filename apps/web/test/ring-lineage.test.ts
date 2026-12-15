/**
 * "Is this ring our flip's, or built on it?" - one answer for the resume of a removal, its server step and the
 * Safe wait (`ring-lineage.ts`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NO_RING } from "@woco/shared/keyring/ring";
import { builtOnFlip, ringLinkReader, RING_LINEAGE_MAX_LINKS, type RingLink } from "../src/lib/keyring/ring-lineage.ts";

const REF = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const OLD = REF(1);
const NEXT = REF(2);
const flip = { prev: OLD, next: NEXT, gen: 1 };

function reader(rings: Record<string, RingLink>) {
  const asked: string[] = [];
  return {
    asked,
    read: async (ref: string) => {
      asked.push(ref);
      const r = rings[ref];
      if (!r) throw new Error(`no ring ${ref}`);
      return r;
    },
  };
}

test("the flip's own ring, or a chain of rings leading back to it, is built on it - no read for the ring itself", async () => {
  const r = reader({ [REF(3)]: { gen: 1, prev: NEXT }, [REF(4)]: { gen: 2, prev: REF(3) } });
  assert.equal(await builtOnFlip(r.read, NEXT, flip), true);
  assert.equal(r.asked.length, 0);
  assert.equal(await builtOnFlip(r.read, REF(3), flip), true, "a passkey given keys at the flip's generation");
  assert.equal(await builtOnFlip(r.read, REF(4), flip), true, "a later removal on top of it");
  const lettered = { prev: OLD, next: "ab".repeat(32), gen: 1 };
  assert.equal(await builtOnFlip(r.read, "AB".repeat(32), lettered), true, "refs compared without case");
  assert.equal(await builtOnFlip(r.read, "aB".repeat(32), { ...lettered, prev: "AB".repeat(32), next: NEXT }), false, "the old ring too");
});

test("not built on it: none, the old ring, another flip from the old ring, anything below the flip's generation", async () => {
  const r = reader({
    [REF(5)]: { gen: 1, prev: OLD },
    [REF(6)]: { gen: 2, prev: REF(5) },
    // Below the flip's generation, even one naming our ring as its prev (no honest writer makes it): stops there.
    [REF(7)]: { gen: 0, prev: NEXT },
    [REF(8)]: { gen: 1, prev: null },
  });
  assert.equal(await builtOnFlip(r.read, null, flip), false);
  assert.equal(await builtOnFlip(r.read, OLD, flip), false);
  assert.equal(await builtOnFlip(r.read, REF(5), flip), false, "the other flip from the same old ring");
  assert.equal(await builtOnFlip(r.read, REF(6), flip), false, "and anything built on that one");
  assert.equal(await builtOnFlip(r.read, REF(7), flip), false, "a lower generation stops the walk");
  assert.equal(await builtOnFlip(r.read, REF(8), flip), false, "the start of the history");
});

test("an unreadable ring or a history longer than the limit is no answer: it throws", async () => {
  await assert.rejects(builtOnFlip(reader({}).read, REF(9), flip), /no ring/);
  const loop = reader({ [REF(10)]: { gen: 1, prev: REF(11) }, [REF(11)]: { gen: 1, prev: REF(10) } });
  await assert.rejects(builtOnFlip(loop.read, REF(10), flip), /longer than a removal can follow/);
  assert.equal(loop.asked.length, RING_LINEAGE_MAX_LINKS);
});

test("one answer everywhere: the unlock's resume, the server step and the Safe wait all ask this (rule 5)", () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
  const keys = read("../src/lib/keyring/account-keys.ts");
  assert.match(keys, /const flipped = p\.phase === "flipped" \|\| \(!!p\.nextRing && \(await flipAnchored\(h, u\.parent, p\)\)\);/);
  const fn = (decl: string) => keys.slice(keys.indexOf(decl), keys.indexOf("\n}\n", keys.indexOf(decl)));
  // Landed only on a "yes"; the quiet resume after a carried hold (gap 1) reads the same answer, with unread apart.
  assert.match(fn("async function flipAnchored("), /return \(await flipLandedRead\(h, parent, p\)\) === "yes";/);
  const anchored = fn("async function flipLandedRead(");
  assert.match(anchored, /if \(anchor === "error"\) return "error";\s*if \(anchor === null\) return p\.prevRing === null \? "no" : "error";/, "unread is not landed");
  // Every attempt's ring (F4), and an unread history is not landed: the box is shown (Fable 2a sign-off R3).
  assert.match(anchored, /const rings = attemptRings\(p\);\s*if \(rings\.includes\(anchor\)\) return "yes";/);
  assert.match(anchored, /try \{\s*for \(const next of rings\) if \(await builtOnFlip\(read, anchor, \{ prev: p\.prevRing, next, gen: p\.gen \}\)\) return "yes";\s*return "no";\s*\} catch \(e\) \{[\s\S]*?return "error";\s*\}/);
  const rot = read("../src/lib/keyring/rotate.ts");
  // Asked before the "changed on another device" refusal.
  const asked = rot.indexOf('const landed = pending?.phase === "copying" ? await landedRing(s, anchor, pending) : null;');
  assert.ok(asked > 0 && asked < rot.indexOf("if (anchor !== held) throw new RotationRefusedError"));
  const safe = read("../src/lib/keyring/safe-keys.ts");
  assert.match(safe, /return sharedBuiltOnFlip\(\(r\) => io\.ring\(r\), ring, flip\);/);
  assert.doesNotMatch(safe, /for \(let links = 0;/, "no second copy of the walk");
});

test("the live reader: a stored ring's prev is the anchor value it replaced - bare hex, none for the zero value", async () => {
  const read = ringLinkReader(async (ref) => (ref === REF(3) ? { gen: 1, prev: `0x${NEXT}` } : { gen: 0, prev: NO_RING }));
  assert.deepEqual(await read(REF(3)), { gen: 1, prev: NEXT });
  assert.deepEqual(await read(REF(4)), { gen: 0, prev: null });
  assert.equal(await builtOnFlip(read, REF(3), flip), true);
});
