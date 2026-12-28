/**
 * "Your domains" rows from the account's own list + the chain (sub-ens/own-names.ts).
 *
 * The chain decides what is shown: a listed name counts only when this account holds it. Roles match the server's
 * `GET /api/sub-ens/owned` (profile, else url when it points at a Swarm collection, else free).
 *
 * MUTATIONS (each turns this file red):
 *  - drop the holder check -> "a listed name held by another account, or by nobody, is not shown";
 *  - compare the holder case-sensitively -> "the holder check ignores the address's case";
 *  - role from `points` instead of the Swarm reference -> "a name pointing outside Swarm is free";
 *  - drop the profile role -> "the profile name is the profile row, even when it points somewhere";
 *  - drop the de-duplication -> "a name listed twice is one row";
 *  - take a profile from an inconclusive scan -> "the profile's label is taken only from a conclusive read".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ownNameRows, ownProfileLabelOf } from "../src/lib/sub-ens/own-names.js";
import type { NameRecord } from "../src/lib/sub-ens/name-records.js";

const ME = "0xAbCdEf0000000000000000000000000000000001";
const OTHER = "0x1111111111111111111111111111111111111111";
const HASH = "ab".repeat(32);
const rec = (label: string, owner: string | null, swarmHash: string | null = null, points = swarmHash !== null): NameRecord =>
  ({ label, owner: owner?.toLowerCase() ?? null, points, swarmHash });

test("a listed name held by another account, or by nobody, is not shown", () => {
  const rows = ownNameRows({
    account: ME,
    records: [rec("mine", ME), rec("theirs", OTHER), rec("released", null)],
    profileLabel: null,
  });
  assert.deepEqual(rows.map((r) => r.label), ["mine"]);
});

test("the holder check ignores the address's case", () => {
  const rows = ownNameRows({ account: ME.toUpperCase().replace("0X", "0x"), records: [rec("mine", ME)], profileLabel: null });
  assert.equal(rows.length, 1);
});

test("a name pointing at a Swarm collection is a site address, with its own web address", () => {
  const [row] = ownNameRows({ account: ME, records: [rec("punkpub", ME, HASH)], profileLabel: null });
  assert.deepEqual(row, {
    label: "punkpub",
    ensName: "punkpub.woco.eth",
    role: "url",
    contentHash: HASH,
    previewUrl: "https://punkpub.woco.eth.limo",
  });
});

test("a name pointing nowhere is free, with no address to preview", () => {
  const [row] = ownNameRows({ account: ME, records: [rec("spare", ME)], profileLabel: null });
  assert.deepEqual(row, { label: "spare", ensName: "spare.woco.eth", role: "free" });
});

test("a name pointing outside Swarm is free, as the server lists it", () => {
  const [row] = ownNameRows({ account: ME, records: [rec("elsewhere", ME, null, true)], profileLabel: null });
  assert.equal(row?.role, "free");
  assert.equal(row?.previewUrl, undefined);
});

test("the profile name is the profile row, even when it points somewhere", () => {
  const rows = ownNameRows({
    account: ME,
    records: [rec("nabil", ME, HASH), rec("punkpub", ME, HASH)],
    profileLabel: "Nabil",
  });
  assert.deepEqual(rows.map((r) => [r.label, r.role]), [["nabil", "profile"], ["punkpub", "url"]]);
});

test("a profile name the account does not hold is not shown", () => {
  const rows = ownNameRows({ account: ME, records: [rec("nabil", OTHER)], profileLabel: "nabil" });
  assert.deepEqual(rows, []);
});

test("a name listed twice is one row, in the list's order", () => {
  const rows = ownNameRows({
    account: ME,
    records: [rec("second", ME), rec("First", ME), rec("second", ME)],
    profileLabel: null,
  });
  assert.deepEqual(rows.map((r) => r.label), ["second", "first"]);
});

// --- the profile's label (Fable 12-18, 2): "unknown" unless the read was conclusive ---

const profile = (subEnsLabel: unknown, scanClean = true) =>
  ({ status: "found", value: { subEnsLabel } as never, version: 3, scanClean }) as const;

test("the profile's label is taken only from a conclusive read", () => {
  assert.deepEqual(ownProfileLabelOf(profile("PunkPub")), { status: "found", label: "punkpub" });
  // An inconclusive scan may be an older profile without the current name.
  assert.deepEqual(ownProfileLabelOf(profile("punkpub", false)), { status: "unknown" });
  assert.deepEqual(ownProfileLabelOf({ status: "unavailable", reason: "down" }), { status: "unknown" });
  assert.deepEqual(ownProfileLabelOf(null), { status: "unknown" });
});

test("no profile, no label, or one that is not a label is no name", () => {
  assert.deepEqual(ownProfileLabelOf({ status: "absent" }), { status: "found", label: null });
  assert.deepEqual(ownProfileLabelOf(profile(undefined)), { status: "found", label: null });
  assert.deepEqual(ownProfileLabelOf(profile("not a label!")), { status: "found", label: null });
  assert.deepEqual(ownProfileLabelOf(profile(42)), { status: "found", label: null });
});
