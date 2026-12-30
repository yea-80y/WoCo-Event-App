/**
 * `doorsSealed` (5b4b-3, Fable design consult 12-08 Q3): Fable's table, one row per case, plus the edges the
 * table leaves implicit (the login itself listed, an empty or unread list, case).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { doorsDurable, doorsReason, doorsSealed, removalLeaves } from "../../src/keyring/doors.js";

const P = "0x" + "a1".repeat(20);
const P1 = P;
const P2 = "0x" + "b2".repeat(20);
const P3 = "0x" + "c3".repeat(20);
const E = "0x" + "e3".repeat(20);

const own = { key: P, ownSeed: true };
const carried = { key: P, ownSeed: false };

test("the table (Fable Q3)", () => {
  const rows: Array<[string, string[], string[] | null, typeof own, boolean]> = [
    ["[P], no ring, its own seed", [P], null, own, true],
    ["[E] (an email login: no box key, never its own PRF seed)", [E], null, { key: E, ownSeed: false }, false],
    ["[P, E], ring {P} at any generation", [P, E], [P], own, false],
    ["[P], ring {P}", [P], [P], own, true],
    ["[P1, P2], ring {P1}", [P1, P2], [P1], own, false],
    ["[P1, P2], ring {P1, P2}", [P1, P2], [P1, P2], own, true],
    ["[P], no ring, a seed it carried (not its own)", [P], null, carried, false],
    // No ring says nothing about a second owner's secret: its own seed is not enough then.
    ["[P, E], no ring, its own seed", [P, E], null, own, false],
    ["[P1, P2], no ring, its own seed", [P1, P2], null, own, false],
  ];
  for (const [name, owners, ringEntries, self, want] of rows) {
    assert.equal(doorsSealed({ owners, ringEntries }, self), want, name);
  }
});

test("a ring entry for an owner is enough whatever seed this login carried in", () => {
  assert.equal(doorsSealed({ owners: [P1, P2], ringEntries: [P2, P1] }, { key: P2, ownSeed: false }), true);
});

test("a login that is not on the list is never sealed, ring or not", () => {
  assert.equal(doorsSealed({ owners: [P1], ringEntries: [P1, P2] }, { key: P2, ownSeed: false }), false);
  assert.equal(doorsSealed({ owners: [P1], ringEntries: null }, { key: P2, ownSeed: true }), false);
});

test("an empty owner list (unread, or no code and not the creator) is never sealed", () => {
  assert.equal(doorsSealed({ owners: [], ringEntries: null }, own), false);
  assert.equal(doorsSealed({ owners: [], ringEntries: [P] }, own), false);
});

test("a ring entry for a key that is no longer an owner is owed: not sealed until the removal is finished (PR 3 T3.1)", () => {
  // A passkey taken off by a plain removal still holds the secret through its entry (Fable PR 3 consult rule 3.1).
  assert.equal(doorsSealed({ owners: [P1], ringEntries: [P1, E] }, { key: P1, ownSeed: false }), false);
  assert.equal(doorsSealed({ owners: [P1], ringEntries: [P1] }, { key: P1, ownSeed: false }), true, "finished: the same set");
  // The other direction still holds (T3.2).
  assert.equal(doorsSealed({ owners: [P1, P2], ringEntries: [P1] }, own), false);
  assert.equal(doorsSealed({ owners: [P1, P2], ringEntries: [P2, P1] }, own), true);
});

test("doorsReason: missing = owners with no entry, owed = entries for keys no longer owners (words only)", () => {
  assert.deepEqual(doorsReason({ owners: [P1], ringEntries: [P1, E] }, own), { missing: [], owed: [E] });
  assert.deepEqual(doorsReason({ owners: [P1, E], ringEntries: [P1] }, own), { missing: [E], owed: [] });
  assert.deepEqual(doorsReason({ owners: [E], ringEntries: [P1] }, { key: E, ownSeed: false }), { missing: [E], owed: [P1] });
  assert.deepEqual(doorsReason({ owners: [P1, P2], ringEntries: [P1, P2] }, own), { missing: [], owed: [] });
  assert.deepEqual(doorsReason({ owners: [P], ringEntries: null }, own), { missing: [], owed: [] }, "no ring, its own seed");
  assert.deepEqual(doorsReason({ owners: [P, E], ringEntries: null }, own), { missing: [E], owed: [] });
  assert.deepEqual(doorsReason({ owners: [P1.toUpperCase().replace("0X", "0x")], ringEntries: [P1, E.toUpperCase().replace("0X", "0x")] }, own), {
    missing: [],
    owed: [E],
  }, "lower case out, any case in");
});

test("doorsReason is words only: no gate imports it (Fable PR 3 rule 3.2 source pin)", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = join(import.meta.dirname, "../../../../apps");
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith("dist")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|svelte)$/.test(name)) {
        // Code only: a comment naming it is no use. Lines that are comments, and trailing comments, are left out.
        const code = readFileSync(p, "utf8")
          .split("\n")
          .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
          .map((l) => l.replace(/\s\/\/.*$/, ""))
          .join("\n");
        if (/\bdoorsReason\b/.test(code)) hits.push(p.slice(root.length + 1));
      }
    }
  };
  walk(join(root, "web/src"));
  walk(join(root, "server/src"));
  // Only the doors read (which hands it to words) and the words themselves.
  assert.deepEqual(hits.sort(), ["web/src/lib/auth/safe-store.ts"]);
});

/** Every key a passkey or an email sign-in unless `kinds` says otherwise. */
const read = (
  owners: string[],
  ringEntries: string[] | null,
  ringGen: number,
  creator: string | null = null,
  kinds: Record<string, "code" | "not-code" | "unread"> = Object.fromEntries(owners.map((o) => [o, "not-code" as const])),
) => ({ owners, ringEntries, ringGen, creator, kinds });

test("removalLeaves (Guard G): a sign-in cannot remove itself as the last key that opens the data", () => {
  // TG.1 [email, P1] at generation 1: P1 removing itself would leave only the email key, which opens nothing past 0.
  assert.equal(removalLeaves(read([E, P1], [P1], 1, E), [P1], P1), "refused");
  // TG.2 the same at generation 0: the creating email key opens generation 0 with its own seed.
  assert.equal(removalLeaves(read([E, P1], [P1], 0, E), [P1], P1), "ok");
  // TG.3 the email sign-in removes P1 at generation 1 (a stolen phone): allowed, with the warning.
  assert.equal(removalLeaves(read([E, P1], [P1], 1, E), [P1], E), "last-opener");
  // Another passkey with the keys stays: fine at any generation.
  assert.equal(removalLeaves(read([P1, P2], [P1, P2], 3, P1), [P1], P1), "ok");
  // A passkey that never took the keys does not count as an opener.
  assert.equal(removalLeaves(read([P1, P2], [P1], 2, P1), [P1], P1), "refused");
  // No ring: the creator alone opens (generation 0).
  assert.equal(removalLeaves(read([P1, P2], null, 0, P1), [P2], P1), "ok");
  assert.equal(removalLeaves(read([P1, P2], null, 0, P1), [P1], P1), "refused", "the creator leaving with no ring leaves no opener");
  // An entry for a key no longer listed opens nothing for the account: it is owed, not an opener.
  assert.equal(removalLeaves(read([E, P1], [P1, P2], 1, E), [P1], P1), "refused");
  // Removing someone else while an opener stays.
  assert.equal(removalLeaves(read([P1, P2, P3], [P1, P2, P3], 1, P1), [P3], P1), "ok");
  // A key that opens nothing loses nothing by going, even when no listed key opens the data (Fable PR 3a sign-off S4):
  // the email sign-in past generation 0 beside a passkey that never took the keys.
  assert.equal(removalLeaves(read([E, P1], [], 1, E), [P1], P1), "ok");
  assert.equal(removalLeaves(read([E, P1], [P2], 1, E), [P1], E), "ok");
});

test("removalLeaves compares in any case", () => {
  const up = (a: string) => a.toUpperCase().replace("0X", "0x");
  assert.equal(removalLeaves(read([up(E), up(P1)], [up(P1)], 1, up(E)), [P1], up(P1)), "refused");
  assert.equal(removalLeaves(read([E, P1], [P1], 0, up(E)), [up(P1)], P1), "ok");
});

// C is a recovery code's door key, C2 another's.
const C = "0x" + "c0".repeat(20);
const C2 = "0x" + "c2".repeat(20);
type Kind = "code" | "not-code" | "unread";

test("removalLeaves (two doors PR 3): the last recovery code never just goes, whoever asks", () => {
  const code = { [P1]: "not-code", [P2]: "not-code", [C]: "code" } as const;
  assert.equal(removalLeaves(read([P1, C], [P1, C], 1, P1, code), [C], P1), "last-code");
  assert.equal(removalLeaves(read([P1, P2, C], [P1, P2, C], 0, P1, code), [C], P1), "last-code", "two passkeys are not a code");
  assert.equal(removalLeaves(read([E, P1, C], [P1, C], 1, E, { ...code, [E]: "not-code" }), [C], E), "last-code", "from an email sign-in");
  assert.equal(removalLeaves(read([P1, P2, C], [P1, P2, C], 1, P1, code), [C, P2], P1), "last-code", "with another key");
  // Replaced: another code that opens the account stays.
  const two = { ...code, [C2]: "code" } as const;
  assert.equal(removalLeaves(read([P1, C, C2], [P1, C, C2], 1, P1, two), [C], P1), "ok");
  assert.equal(removalLeaves(read([P1, C, C2], [P1, C, C2], 1, P1, two), [C, C2], P1), "last-code", "both at once");
  // The other code never took the keys, or could not be read: not a code to fall back on.
  assert.equal(removalLeaves(read([P1, C, C2], [P1, C], 1, P1, two), [C], P1), "last-code");
  assert.equal(removalLeaves(read([P1, C, C2], [P1, C, C2], 1, P1, { ...code, [C2]: "unread" }), [C], P1), "last-code");
  // A code with no entry in the ring opens nothing: nothing is lost by taking it off.
  assert.equal(removalLeaves(read([P1, C], [P1], 1, P1, code), [C], P1), "ok");
});

test("removalLeaves (two doors PR 3): a sign-in cannot leave only codes behind, nor leave it unread", () => {
  const code = { [P1]: "not-code", [C]: "code" } as const;
  assert.equal(removalLeaves(read([P1, C], [P1, C], 1, P1, code), [P1], P1), "refused", "a code is no sign-in");
  assert.equal(removalLeaves(read([P1, C], [P1, C], 1, P1, code), [P1, C], P1), "refused", "refused before last-code: never bypassed");
  assert.equal(removalLeaves(read([P1, P2, C], [P1, P2, C], 1, P1, { ...code, [P2]: "not-code" }), [P1], P1), "ok", "a passkey stays");
  assert.equal(removalLeaves(read([P1, P2, C], [P1, P2, C], 1, P1, { ...code, [P2]: "unread" }), [P1], P1), "unread", "what stays could not be read");
  assert.equal(removalLeaves(read([P1, P2], [P1, P2], 1, P1, {}), [P1], P1), "unread", "a key missing from the map is unread");
  // The creator is never a code, so at generation 0 it is a sign-in that stays, read or not.
  assert.equal(removalLeaves(read([E, P1], [P1], 0, E, {}), [P1], P1), "ok");
  // Its entry is a passkey's too: the creator listed in a later ring.
  assert.equal(removalLeaves(read([P1, P2], [P1, P2], 2, P1, {}), [P2], P2), "ok");
});

test("removalLeaves (two doors PR 3): a sign-in that never took the keys cannot leave only codes behind either", () => {
  const code = { [P1]: "not-code", [P2]: "not-code", [C]: "code" } as const;
  assert.equal(removalLeaves(read([P1, C], [C], 1, null, code), [P1], P1), "refused");
  assert.equal(removalLeaves(read([P1, C], [C], 1, null, { [P1]: "not-code" }), [P1], P1), "unread");
  // Any passkey that stays will do: with or without the keys, it signs in.
  assert.equal(removalLeaves(read([P1, P2, C], [C], 1, null, code), [P1], P1), "ok");
  assert.equal(removalLeaves(read([E, P1, C], [C], 1, E, { [C]: "code" }), [P1], P1), "ok", "the creator is never a code");
  // Removing another key from it is unchanged.
  assert.equal(removalLeaves(read([P1, P2, C], [P2, C], 1, null, code), [P2], P1), "ok");
});

test("removalLeaves (two doors PR 3): an unread kind never stops the removal of ANOTHER key (a stolen passkey)", () => {
  assert.equal(removalLeaves(read([P1, P2], [P1, P2], 1, P1, {}), [P2], P1), "ok");
  assert.equal(removalLeaves(read([P1, P2, C], [P1, P2, C], 1, P1, { [C]: "code" }), [P2], P1), "ok");
  assert.equal(removalLeaves(read([E, P1], [P1], 1, E, {}), [P1], E), "last-opener");
  // The kinds are matched in any case.
  const up = (a: string) => a.toUpperCase().replace("0X", "0x");
  assert.equal(removalLeaves(read([P1, C], [P1, C], 1, P1, { [up(C)]: "code" }), [up(C)], P1), "last-code");
});

// doorsDurable (two doors PR 1; plan check 12-29 Q2 + Q6).
const durable = (
  owners: string[],
  ringEntries: string[] | null,
  ringGen: number,
  creator: string | null,
  kinds: Record<string, Kind>,
) => ({ ...read(owners, ringEntries, ringGen, creator), kinds });

test("doorsDurable: a code counts only when listed, in the ring, and its record reads code", () => {
  for (const role of ["organiser", "attendee"] as const) {
    assert.equal(doorsDurable(durable([P1, C], [P1, C], 1, P1, { [P1]: "not-code", [C]: "code" }), role), "yes", role);
    // A record without a ring entry: the code never took the keys.
    assert.equal(doorsDurable(durable([P1, C], [P1], 1, P1, { [P1]: "not-code", [C]: "code" }), role), "no", role);
    // A ring entry without a record: typing the code heals it.
    assert.equal(doorsDurable(durable([P1, C], [P1, C], 1, P1, { [P1]: "not-code", [C]: "not-code" }), role), "no", role);
    // An entry for a code no longer listed (removed, rotation owed) is not a way in.
    assert.equal(doorsDurable(durable([P1], [P1, C], 1, P1, { [P1]: "not-code", [C]: "code" }), role), "no", role);
    // A code that is the only door left still counts: the passkey that broke was removed.
    assert.equal(doorsDurable(durable([C], [C], 2, P1, { [C]: "code" }), role), "yes", role);
    // One passkey, no ring.
    assert.equal(doorsDurable(durable([P1], null, 0, P1, { [P1]: "not-code" }), role), "no", role);
    // Two passkeys: not two ways in until the sealed source record says they are independent.
    assert.equal(doorsDurable(durable([P1, P2], [P1, P2], 1, P1, { [P1]: "not-code", [P2]: "not-code" }), role), "no", role);
  }
});

test("doorsDurable: what could not be read is 'unread', never yes and never a plain no", () => {
  for (const role of ["organiser", "attendee"] as const) {
    assert.equal(doorsDurable(null, role), "unread", role);
    assert.equal(doorsDurable(durable([P1, C], [P1, C], 1, P1, { [P1]: "not-code", [C]: "unread" }), role), "unread", role);
    // An owner missing from the map counts as unread.
    assert.equal(doorsDurable(durable([P1, C], [P1, C], 1, P1, { [P1]: "not-code" }), role), "unread", role);
    // A code found wins over another door that could not be read.
    assert.equal(doorsDurable(durable([P1, C], [P1, C], 1, P1, { [P1]: "unread", [C]: "code" }), role), "yes", role);
    // An unread owner with no ring entry cannot be a way in, so it does not make the answer unread.
    assert.equal(doorsDurable(durable([P1, C], [P1], 1, P1, { [P1]: "not-code", [C]: "unread" }), role), "no", role);
  }
});

test("doorsDurable (Q6): an attendee's email sign-in beside a passkey counts at generation 0 only; never for an organiser", () => {
  const kinds = { [E]: "not-code", [P1]: "not-code" } as const;
  assert.equal(doorsDurable(durable([E, P1], [P1], 0, E, kinds), "attendee"), "yes");
  assert.equal(doorsDurable(durable([E, P1], [P1], 0, E, kinds), "organiser"), "no");
  // Past generation 0 the email key opens nothing.
  assert.equal(doorsDurable(durable([E, P1], [P1], 1, E, kinds), "attendee"), "no");
  // Email only: one way in.
  assert.equal(doorsDurable(durable([E], null, 0, E, { [E]: "not-code" }), "attendee"), "no");
  assert.equal(doorsDurable(durable([E], [], 0, E, { [E]: "not-code" }), "attendee"), "no");
  // The creator no longer listed (email sign-in switched off).
  assert.equal(doorsDurable(durable([P1], [P1], 0, E, { [P1]: "not-code" }), "attendee"), "no");
  // The creator with its own ring entry is a passkey, not an email sign-in: not a second way in by itself.
  assert.equal(doorsDurable(durable([P1, P2], [P1], 0, P1, { [P1]: "not-code", [P2]: "not-code" }), "attendee"), "no");
  // No creator known.
  assert.equal(doorsDurable(durable([E, P1], [P1], 0, null, kinds), "attendee"), "no");
  // The email clause does not need the kind reads: an unread passkey record does not hide it.
  assert.equal(doorsDurable(durable([E, P1], [P1], 0, E, { [E]: "unread", [P1]: "unread" }), "attendee"), "yes");
});

test("doorsDurable compares in any case", () => {
  const up = (a: string) => a.toUpperCase().replace("0X", "0x");
  assert.equal(doorsDurable(durable([up(P1), up(C)], [P1, C], 1, P1, { [up(C)]: "code", [P1]: "not-code" }), "organiser"), "yes");
  assert.equal(doorsDurable(durable([up(E), P1], [up(P1)], 0, up(E), { [E]: "not-code", [P1]: "not-code" }), "attendee"), "yes");
});

test("addresses compare in any case", () => {
  assert.equal(doorsSealed({ owners: [P1.toUpperCase().replace("0X", "0x")], ringEntries: [P1] }, { key: P1, ownSeed: false }), true);
  assert.equal(doorsSealed({ owners: [P1], ringEntries: [P1.toUpperCase().replace("0X", "0x")] }, { key: P1.toUpperCase().replace("0X", "0x"), ownSeed: false }), true);
});
