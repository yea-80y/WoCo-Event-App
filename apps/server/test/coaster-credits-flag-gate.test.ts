/**
 * Coaster credits are OFF (FEATURES.coasterCreditsAllowed, owner 2026-12-03) until the
 * rail is rebuilt for the coaster credits campaign. The app hides it; this is the
 * server half, which an old client meets instead: the relay refuses every write the
 * rail makes (sealed ones included), and the public credit counts answer "off".
 *
 * The flag is read at request time and not mocked: the claim is what this build serves.
 *
 * MUTATION: drop the X25519-box clause from `isCoasterPayload` and the sealed case goes
 * red; let it match the X-Wing box and the live-rails case does; delete the relay's
 * refusal or the social route's and their pins do.
 */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SEALED_BOX_VERSION } from "@woco/shared/crypto/sealed-box-shape";
import { ascending } from "./order.ts";

process.env.ALLOWED_HOSTS ??= "test.woco.local";
process.env.EMAIL_HASH_SECRET ??= "test-secret-coaster-gate";

let app: import("hono").Hono;
let shared: typeof import("@woco/shared");
let isCoasterPayload: typeof import("../src/lib/swarm/soc-relay-limits.js").isCoasterPayload;

const hex = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("hex");
const SUBJECT = `0x${"ab".repeat(32)}`;

before(async () => {
  process.chdir(mkdtempSync(join(tmpdir(), "woco-coaster-gate-test-")));
  const { Hono } = await import("hono");
  const { socialRoutes } = await import("../src/routes/social.js");
  shared = await import("@woco/shared");
  ({ isCoasterPayload } = await import("../src/lib/swarm/soc-relay-limits.js"));
  app = new Hono();
  app.route("/api/social", socialRoutes);
});

test("the flag is off", () => {
  assert.equal(shared.FEATURES.coasterCreditsAllowed, false);
});

test("every write the credits rail makes is recognised: its three formats and the sealed X25519 box", () => {
  assert.equal(isCoasterPayload(hex({ format: shared.CREDIT_STATEMENT_FORMAT, subject: SUBJECT })), true);
  assert.equal(isCoasterPayload(hex({ format: shared.CREDIT_SUBJECT_INDEX_FORMAT, entries: [] })), true);
  assert.equal(isCoasterPayload(hex({ format: shared.LAP_DIARY_FORMAT })), true);
  // A private statement or lap diary: no format, only the retired box.
  assert.equal(isCoasterPayload(hex({ ephemeralPublicKey: "aa", iv: "bb", ciphertext: "cc" })), true);
  assert.equal(isCoasterPayload(`0x${hex({ ephemeralPublicKey: "aa", iv: "bb", ciphertext: "cc", hint: 1 })}`), true);
});

test("nothing a live rail writes is caught: the X-Wing box, likes, follows, notices, plain content", () => {
  assert.equal(isCoasterPayload(hex({ v: SEALED_BOX_VERSION, enc: "aa", ct: "bb" })), false);
  assert.equal(isCoasterPayload(hex({ format: shared.LIKE_STATEMENT_FORMAT, subject: SUBJECT })), false);
  assert.equal(isCoasterPayload(hex({ format: shared.FOLLOW_STATEMENT_FORMAT, subject: SUBJECT })), false);
  assert.equal(isCoasterPayload(hex({ format: shared.ORGANISER_NOTICE_FORMAT })), false);
  assert.equal(isCoasterPayload(hex({ name: "a profile" })), false);
  // Half a box is not the box.
  assert.equal(isCoasterPayload(hex({ ephemeralPublicKey: "aa", ciphertext: "cc" })), false);
  assert.equal(isCoasterPayload("zz"), false);
  assert.equal(isCoasterPayload(""), false);
});

test("the public credit counts answer 'off', before any read", async () => {
  for (const path of ["count", "manifest"]) {
    const res = await app.request(`/api/social/${path}?format=${shared.CREDIT_STATEMENT_FORMAT}&subject=${SUBJECT}`);
    assert.equal(res.status, 400, path);
    assert.deepEqual(await res.json(), { ok: false, error: "coaster credits are off" }, path);
  }
});

test("likes and follows still pass the format check (they fail later, on the subject, with no read)", async () => {
  for (const format of [shared.LIKE_STATEMENT_FORMAT, shared.FOLLOW_STATEMENT_FORMAT]) {
    const res = await app.request(`/api/social/count?format=${format}&subject=not-a-subject`);
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /subject must be/, format);
  }
});

test("the relay refuses a coaster write after the rate gate and before anything is stamped", () => {
  const src = readFileSync(new URL("../src/routes/swarm.ts", import.meta.url), "utf8");
  const soc = src.slice(src.indexOf('swarmRoutes.post("/soc"'), src.indexOf('swarmRoutes.post("/bytes"'));
  const refusal = soc.indexOf("if (!FEATURES.coasterCreditsAllowed && isCoasterPayload(b.payload))");
  assert.ok(refusal > 0, "the /soc handler refuses coaster payloads");
  ascending("after the rate gate", soc.indexOf("if (!gate.allowed)"), refusal);
  assert.ok(refusal < soc.indexOf("routeSave("), "before the save is routed and stamped");
  assert.match(soc.slice(refusal, refusal + 200), /error: "coaster_credits_off" \}, 403\)/);
});
