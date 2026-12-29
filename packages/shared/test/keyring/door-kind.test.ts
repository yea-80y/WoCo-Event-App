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

test("the read rule compares the bytes: this account's own record is a code; everything else is not (T2.7)", () => {
  const upper = (a: string) => a.toUpperCase().replace("0X", "0x");
  const text = `{"parent":"${A}","kind":"code"}`;
  const bytes = (s: string) => new TextEncoder().encode(s);
  assert.equal(doorKindOf(bytes(text), A), "code");
  assert.equal(doorKindOf(bytes(text), upper(A)), "code", "the account any case");
  const notCode: Record<string, string> = {
    "another account's door": `{"parent":"${B}","kind":"code"}`,
    "another kind": `{"parent":"${A}","kind":"passkey"}`,
    "the kind in another case": `{"parent":"${A}","kind":"Code"}`,
    "the account not in lower case": `{"parent":"${upper(A)}","kind":"code"}`,
    "the same JSON, keys the other way round": `{"kind":"code","parent":"${A}"}`,
    "the same JSON, spaced": `{"parent": "${A}", "kind": "code"}`,
    "an extra field": `{"parent":"${A}","kind":"code","at":1}`,
    "a key twice": `{"parent":"${A}","kind":"code","kind":"code"}`,
    "a byte after it": `${text}\n`,
    "zero bytes after it": `${text}\0\0`,
    "a byte before it": ` ${text}`,
    "cut short": text.slice(0, -1),
    "not JSON": "code",
    empty: "",
  };
  for (const [name, x] of Object.entries(notCode)) assert.equal(doorKindOf(bytes(x), A), "not-code", name);
  // One bit off anywhere in the record.
  for (let i = 0; i < text.length; i++) {
    const off = bytes(text);
    off[i]! ^= 1;
    assert.equal(doorKindOf(off, A), "not-code", `byte ${i}`);
  }
  assert.throws(() => doorKindOf(bytes(text), "0x1234"), /20-byte address/, "an account that is not one is a bug, not an answer");
});
