/** Bringing a hundred pictures over meets our own limit; the ones after it are waited for, not lost. */
import assert from "node:assert/strict";
import test from "node:test";
import { OldWebsiteError, patient } from "../src/lib/creator/reader/patient.js";

const failing = (times: number, error: Error) => { const c = { asked: 0, get: async () => { if (c.asked++ < times) throw error; return "picture"; } }; return c; };
const busy = new OldWebsiteError("Busy", true);

test("a busy moment is waited out, and not for ever", async () => {
  const twice = failing(2, busy);
  assert.equal(await patient(twice.get, () => true, [1, 1, 1]), "picture");
  assert.equal(twice.asked, 3);
  const always = failing(99, busy);
  await assert.rejects(patient(always.get, () => true, [1, 1, 1]), busy);
  assert.equal(always.asked, 4);
});

test("a picture that is not there is asked for once, and one nobody waits for no more is let go", async () => {
  const gone = failing(99, new OldWebsiteError("That website answered 404", false));
  await assert.rejects(patient(gone.get, () => true, [1, 1]), /404/);
  const left = failing(99, busy);
  await assert.rejects(patient(left.get, () => false, [1, 1]), busy);
  assert.deepEqual([gone.asked, left.asked], [1, 1]);
});
