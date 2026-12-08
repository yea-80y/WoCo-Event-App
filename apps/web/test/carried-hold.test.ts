// Gap 1 (Fable 12-08 consult): a removal's write hold carried past its run under Safe, the quiet resume that settles
// it, and the gates that ask only about the signer THIS account signs with now.
import test from "node:test";
import assert from "node:assert/strict";
import { carriedHoldAt, dropCarriedHold, keepCarriedHold, takeCarriedHold } from "../src/lib/keyring/carried-hold.ts";
import { CARRIED_RESUME, resumeCarried, type CarriedResumeIo } from "../src/lib/keyring/account-keys.ts";
import { holdWritesBy, writesHeld, writesHeldBy } from "../src/lib/swarm/write-hold.ts";

const A = "0x" + "aa".repeat(20);
const OLD = "0x" + "f1".repeat(20);
const NEW = "0x" + "f2".repeat(20);
const B = "0x" + "b0".repeat(20);

test("the carrier: one per account, case aside; a second carried releases the first; take hands it over once; drop releases", () => {
  const out: string[] = [];
  keepCarriedHold(A.toUpperCase().replace("0X", "0x"), () => out.push("first"), 100);
  assert.equal(carriedHoldAt(A), 100);
  assert.equal(carriedHoldAt(A.toUpperCase().replace("0X", "0x")), 100);
  keepCarriedHold(A, () => out.push("second"), 200);
  assert.deepEqual(out, ["first"], "never two for one account");
  assert.equal(carriedHoldAt(A), 200);
  const r = takeCarriedHold(A);
  assert.equal(r?.at, 200, "handed over with when it was carried");
  assert.equal(carriedHoldAt(A), null, "taken: a run holds it now");
  assert.equal(takeCarriedHold(A), null);
  r!.release();
  assert.deepEqual(out, ["first", "second"]);
  const third = () => void out.push("third");
  keepCarriedHold(A, third, 300);
  keepCarriedHold(A, third, 400);
  assert.deepEqual(out, ["first", "second"], "carrying the same release again releases nothing");
  assert.equal(carriedHoldAt(A), 400);
  dropCarriedHold(A);
  dropCarriedHold(A);
  assert.deepEqual(out, ["first", "second", "third"]);
  assert.equal(carriedHoldAt(A), null);
});

test("the gates: held only for the signer this account signs with now - another account's, or keys this device left, never stop it", () => {
  assert.equal(writesHeldBy(OLD), false);
  const release = holdWritesBy(OLD);
  assert.equal(writesHeld(), true);
  assert.equal(writesHeldBy(OLD.slice(2).toUpperCase()), true);
  assert.equal(writesHeldBy(B), false, "another account signed in next: its gate is open");
  assert.equal(writesHeldBy(NEW), false, "a catch-up took the new keys: open, though the old ones stay held");
  assert.equal(writesHeldBy(null), false, "no signer here yet: nothing could be signed (every send is checked again)");
  assert.equal(writesHeldBy(undefined), false);
  release();
  assert.equal(writesHeldBy(OLD), false);
});

/** A fake io: `landed` answers in turn (the last repeats); the clock moves only by `sleep`. */
function io(landed: Awaited<ReturnType<CarriedResumeIo["landed"]>>[], over: Partial<CarriedResumeIo> = {}) {
  const log: string[] = [];
  let now = 1_000;
  let at: number | null = 1_000;
  let i = 0;
  const x: CarriedResumeIo = {
    landed: async () => {
      const l = landed[Math.min(i++, landed.length - 1)];
      log.push(`landed:${l}`);
      return l;
    },
    resume: async () => void log.push("resume"),
    recheck: async () => (log.push("recheck"), true),
    carriedAt: () => at,
    drop: () => {
      log.push("drop");
      at = null;
    },
    alive: () => true,
    now: () => now,
    sleep: async (ms) => {
      log.push(`sleep:${ms}`);
      now += ms;
    },
    ...over,
  };
  return { io: x, log, setAt: (v: number | null) => (at = v), now: () => now };
}

const PACE = { tries: 6, everyMs: 60_000, provenDeadMs: 4 * 60_000 };

test("quiet resume: the pace is about six waits a minute apart, and an op is dead ~4 min on (180 s life + margin)", () => {
  assert.deepEqual(CARRIED_RESUME, PACE);
});

test("quiet resume: not landed is believed only past an op's life on chain - then the hold goes; before it, kept", async () => {
  const f = io(["no"]);
  await resumeCarried(f.io, PACE);
  // 1000 + 4 x 60 s = 4 min after the carry: the fifth read is the first past the op's life.
  assert.deepEqual(f.log, ["landed:no", "sleep:60000", "landed:no", "sleep:60000", "landed:no", "sleep:60000", "landed:no", "sleep:60000", "landed:no", "drop"]);
  // Unread never releases, however long.
  const g = io(["error"]);
  await resumeCarried(g.io, PACE);
  assert.ok(!g.log.includes("drop"));
  assert.equal(g.log.filter((l) => l.startsWith("landed")).length, 6, "six tries, then it stops");
});

test("quiet resume: landed - each try resumes into the safe-head wait; once the run that took the keys released it, no more", async () => {
  const f = io(["yes"]);
  let n = 0;
  f.io.resume = async () => {
    f.log.push("resume");
    if (++n === 2) f.setAt(null);
  };
  await resumeCarried(f.io, PACE);
  assert.deepEqual(f.log, ["landed:yes", "resume", "sleep:60000", "landed:yes", "resume", "sleep:60000"]);
  // A resume that throws (a busy lock, an unread ring) is tried again; never a drop on its account.
  const g = io(["yes"], { resume: async () => { throw new Error("busy"); } });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await resumeCarried(g.io, PACE);
  } finally {
    console.warn = warn;
  }
  assert.equal(g.log.filter((l) => l === "landed:yes").length, 6);
  assert.ok(!g.log.includes("drop"));
});

test("quiet resume: no removal here any more - this device's keys are checked again BEFORE the hold goes; unread = kept", async () => {
  const f = io(["gone"]);
  await resumeCarried(f.io, PACE);
  assert.deepEqual(f.log, ["landed:gone", "recheck", "drop"]);
  let reads = 0;
  const g = io(["gone"], { recheck: async () => ++reads >= 3 });
  await resumeCarried(g.io, PACE);
  assert.equal(reads, 3);
  assert.deepEqual(g.log.filter((l) => l === "drop"), ["drop"], "dropped only after a read that answered");
});

test("quiet resume: the account changed here, or the hold is already settled - it stops at once and releases nothing", async () => {
  let live = true;
  const f = io(["no"], { alive: () => live });
  f.io.landed = async () => ((live = false), "no");
  await resumeCarried(f.io, { ...PACE, provenDeadMs: 0 });
  assert.ok(!f.log.includes("drop"), "never on another account's watch");
  const g = io(["no"]);
  g.setAt(null);
  await resumeCarried(g.io, PACE);
  assert.deepEqual(g.log, [], "nothing carried: nothing read");
  const h = io(["no"], { alive: () => false });
  await resumeCarried(h.io, PACE);
  assert.deepEqual(h.log, []);
});

test("quiet resume, live wiring (source): started after a run that left a hold carried; reads and releases as tested above", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const fn = (decl: string) => src.slice(src.indexOf(decl), src.indexOf("\n}\n", src.indexOf(decl)));
  const live = fn("function resumeCarriedIfHeld(");
  // One per account, only while one is carried.
  assert.match(live, /if \(carriedHoldAt\(parent\) === null \|\| resumingCarried\.has\(parent\)\) return;/);
  assert.match(live, /\.finally\(\(\) => resumingCarried\.delete\(parent\)\)/);
  // landed: no keys = unread; no removal here = gone; flipped = landed; else the same read as the unlock's resume.
  assert.match(live, /if \(!keys\) return "error";/);
  assert.match(live, /if \(!p \|\| p\.parent !== u\.parent\) return "gone";\s*if \(p\.phase === "flipped"\) return "yes";\s*if \(!p\.nextRing\) return "no";\s*return flipLandedRead\(h, u\.parent, p\);/);
  // The resume is the quiet one; a recheck that could not read decides nothing; the release is this account's.
  assert.match(live, /resume: async \(\) => void \(await rotateOnRemovalFor\(h, \[\], \{ resume: true, quiet: true \}\)\)/);
  assert.match(live, /const v = await verifyCurrentKeys\(h, null\);\s*if \(v === "unknown"\) return false;\s*h\.setVerdict\(v\);\s*return true;/);
  assert.match(live, /drop: \(\) => dropCarriedHold\(parent\)/);
  assert.match(live, /alive: \(\) => h\.parent\(\)\?\.toLowerCase\(\) === parent/);
  // Started from both ends of a run: after a throw, and after a run with nothing to do.
  const run = fn("export async function rotateOnRemovalFor(");
  assert.match(run, /if \(!res\.ran\) resumeCarriedIfHeld\(h, u\);/);
  assert.match(run, /if \(alive\(\)\) resumeCarriedIfHeld\(h, u\);\s*throw e;/);
  // And at every unlock, removal found here or not (F2): a loop that stopped (signed out and in, offline through its
  // tries, the seed locked) starts again. In the `finally`, so no early return skips it.
  const left = fn("async function removalLeftHere(");
  const fin = left.indexOf("} finally {");
  const restart = left.indexOf("const u = h.unlocked();\n    if (u) resumeCarriedIfHeld(h, u);", fin);
  assert.ok(fin > 0 && restart > fin, "restarted in removalLeftHere's finally");
  assert.ok(left.indexOf("if (!(await hasPendingRotation(seedAddr))) return;") > 0, "the no-pending return is inside the try");
  assert.ok(left.indexOf("if (!(await hasPendingRotation(seedAddr))) return;") < fin);
  // removalLeftHere runs at each unlock whose keys check ok.
  assert.match(src, /void removalLeftHere\(h, seedAddr\)\.then\(/);
});
