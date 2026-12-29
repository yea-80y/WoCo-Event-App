/**
 * The door-kind record (two doors PR 1; Fable 12-12 Q2 step 5, plan check 12-29 Q1): its bytes are fixed so anyone
 * typing the code later rewrites the same chunk, and its read rule turns everything but an exact match into
 * "not a code" (T2.7).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DOOR_KIND_CODE, DOOR_KIND_TOPIC, doorKindOf, doorKindRecord, doorKindRecordBytes } from "../../src/keyring/door-kind.js";

const A = "0x" + "ab".repeat(20);
const B = "0x" + "cd".repeat(20);

test("FROZEN: the topic and the kind", () => {
  assert.equal(DOOR_KIND_TOPIC, "woco/door-kind/v1");
  assert.equal(DOOR_KIND_CODE, "code");
});

test("the payload is compact JSON, parent first, lowercase - the same bytes every time", () => {
  const upper = "0x" + "AB".repeat(20);
  const text = new TextDecoder().decode(doorKindRecordBytes(upper));
  assert.equal(text, `{"parent":"${A}","kind":"code"}`);
  assert.deepEqual(doorKindRecordBytes(A), doorKindRecordBytes(upper));
  assert.deepEqual(doorKindRecord(upper), { parent: A, kind: "code" });
  assert.deepEqual(Object.keys(doorKindRecord(A)), ["parent", "kind"]);
});

test("a parent that is not an address is refused at writing", () => {
  for (const bad of ["", "0x1234", "ab".repeat(20), "0x" + "zz".repeat(20)]) {
    assert.throws(() => doorKindRecordBytes(bad), /20-byte address/, bad);
  }
});

test("the read rule: an exact record for this account is a code; everything else is not (T2.7)", () => {
  assert.equal(doorKindOf({ parent: A, kind: "code" }, A), "code");
  assert.equal(doorKindOf({ kind: "code", parent: A }, A), "code", "key order is the writer's job, not the reader's");
  assert.equal(doorKindOf({ parent: A, kind: "code" }, A.toUpperCase().replace("0X", "0x")), "code", "the account any case");
  const notCode: unknown[] = [
    { parent: B, kind: "code" }, // another account's door
    { parent: A, kind: "passkey" },
    { parent: A, kind: "Code" },
    { parent: A.toUpperCase().replace("0X", "0x"), kind: "code" }, // the record must be canonical
    { parent: A, kind: "code", at: 1 }, // an extra field
    { parent: A },
    { kind: "code" },
    [A, "code"],
    "code",
    null,
    undefined,
    42,
  ];
  for (const x of notCode) assert.equal(doorKindOf(x, A), "not-code", JSON.stringify(x));
});
