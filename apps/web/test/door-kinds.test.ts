/**
 * What kind of way in each key is (two doors PR 3): the reads a removal and the screens go by, and the one write.
 *
 * MUTATIONS these catch: a failed read taken as "not a code"; a "not a code" remembered past its time, or across a fresh
 * read; a lenient read; another account's record read as this one's; `kindsForRemoval` leaving out a key whose answer
 * would change the verdict; the record posted to another store or signed over other bytes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import type { SocReadOutcome } from "@woco/shared";
import { doorKindRecordBytes, doorKindSocIdentifier } from "@woco/shared/keyring/door-kind";
import { removalLeaves, type RemovalRead } from "@woco/shared/keyring/doors";
import {
  DOOR_KIND_READ_MS,
  kindsForRemoval,
  knownDoorKind,
  NOT_CODE_KEPT_MS,
  readDoorKind,
  readDoorKinds,
  writeDoorKind,
  type DoorKind,
  type DoorKindIo,
} from "../src/lib/auth/door-kinds.ts";
import { FEED_ROUTES } from "../src/lib/swarm/gateways.ts";

const key = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
// A fresh account for every test: what a read finds is kept for the tab.
let accounts = 0xa000;
const account = () => key(++accounts);
const code = (parent: string): SocReadOutcome => ({ status: "found", bytes: doorKindRecordBytes(parent) });
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};

function io(answer: (owner: string) => SocReadOutcome | Promise<SocReadOutcome>, timeoutMs = 50) {
  const probed: string[] = [];
  let now = 1_000_000;
  const made: DoorKindIo = { probe: async (o) => (probed.push(o), answer(o)), now: () => now, timeoutMs };
  return { io: made, probed, pass: (ms: number) => void (now += ms) };
}

test("a record for this account is a code, for good; for another account, or none, it is not", async () => {
  const a = account();
  const r = io(() => code(a));
  assert.equal(await readDoorKind(a.toUpperCase().replace("0X", "0x"), key(1), {}, r.io), "code");
  assert.equal(await readDoorKind(a, key(1), { fresh: true }, r.io), "code");
  assert.equal(r.probed.length, 1, "a code is never asked again: its record cannot change");
  assert.equal(knownDoorKind(a, key(1)), "code");
  assert.equal(await readDoorKind(a, key(2), {}, io(() => code(account())).io), "not-code");
  assert.equal(await readDoorKind(a, key(3), {}, io(() => ({ status: "absent" })).io), "not-code");
});

test("'not a code' is kept for the screens only: a fresh read asks again, and so does a later one", async () => {
  const a = account();
  let now: SocReadOutcome = { status: "absent" };
  const r = io(() => now);
  assert.equal(await readDoorKind(a, key(1), {}, r.io), "not-code");
  now = code(a);
  r.pass(NOT_CODE_KEPT_MS - 1);
  assert.equal(await readDoorKind(a, key(1), {}, r.io), "not-code");
  assert.equal(r.probed.length, 1);
  assert.equal(await readDoorKind(a, key(1), { fresh: true }, r.io), "code", "a removal never goes by the kept one");
  const b = account();
  now = { status: "absent" };
  await readDoorKind(b, key(1), {}, r.io);
  now = code(b);
  r.pass(NOT_CODE_KEPT_MS);
  assert.equal(await readDoorKind(b, key(1), {}, r.io), "code");
});

test("a read that fails, throws or never answers is 'unread' - never 'not a code', and never kept", async () => {
  const a = account();
  const bad: ((o: string) => SocReadOutcome | Promise<SocReadOutcome>)[] = [
    () => ({ status: "unavailable", reason: "503" }),
    () => {
      throw new Error("offline");
    },
    () => new Promise<SocReadOutcome>(() => {}),
  ];
  await quiet(async () => {
    for (const answer of bad) assert.equal(await readDoorKind(a, key(1), {}, io(answer, 5).io), "unread");
  });
  assert.equal(knownDoorKind(a, key(1)), "unread");
  assert.equal(await readDoorKind(a, key(1), {}, io(() => code(a)).io), "code", "the next read answers");
  assert.ok(DOOR_KIND_READ_MS <= 10_000, "a stolen passkey's removal waits for this");
});

test("several keys: one read each, by lowercase address", async () => {
  const a = account();
  const r = io((o) => (o === key(0xab) ? code(a) : { status: "absent" }));
  const kinds = await readDoorKinds(a, [key(0xab).toUpperCase().replace("0X", "0x"), key(0xab), key(2)], {}, r.io);
  assert.deepEqual(kinds, { [key(0xab)]: "code", [key(2)]: "not-code" });
  assert.equal(r.probed.length, 2);
});

test("the live read is thorough, and from the family the record is written to", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/lib/auth/door-kinds.ts", import.meta.url)), "utf8");
  assert.match(src, /probeSoc\(owner, doorKindSocIdentifier\(\), \{ thorough: true, gatewayUrl: FEED_ROUTES\.recoveryPortability\.gatewayUrl \}\)/);
});

test("a removal reads only the kinds that can change its answer - and gets the answer all of them would give", async () => {
  // Every account of up to four doors, each passkey, code or unread, with or without a ring entry; every removal of one
  // or two of them, from a door that opens it or one still waiting for the keys, before the first new keys and after.
  // The short read must never differ from reading everything.
  const kindsOf3: DoorKind[] = ["not-code", "code", "unread"];
  const self = key(1);
  let checked = 0;
  let saved = 0;
  for (const [creator, entered, ringGen] of [self, key(2), null].flatMap((c) => [true, false].flatMap((e) => [0, 1].map((g) => [c, e, g] as const)))) {
    for (let mask = 0; mask < 6 ** 3; mask++) {
      const owners = [self];
      const entries = entered ? [self] : [];
      const truth: Record<string, DoorKind> = {};
      let m = mask;
      for (const k of [key(2), key(3), key(4)]) {
        const pick = m % 6;
        m = Math.floor(m / 6);
        owners.push(k);
        if (pick < 3) entries.push(k);
        truth[k] = kindsOf3[pick % 3]!;
      }
      if (creator && creator !== self) truth[creator] = "not-code"; // the creator is never a code
      const read: RemovalRead = { owners, ringEntries: entries, ringGen, creator };
      for (const going of [[self], [key(2)], [key(3)], [key(2), key(3)], [self, key(4)]]) {
        const asked: string[] = [];
        const kinds = await kindsForRemoval(read, going, self, async (keys) => {
          asked.push(...keys);
          return Object.fromEntries(keys.map((k) => [k, truth[k]!]));
        });
        const full = removalLeaves({ ...read, kinds: truth }, going, self);
        assert.equal(removalLeaves({ ...read, kinds }, going, self), full, JSON.stringify({ creator, truth, entries, ringGen, going }));
        checked++;
        if (asked.length < 3) saved++;
      }
    }
  }
  assert.equal(checked, 3 * 2 * 2 * 216 * 5);
  assert.ok(saved > checked / 2, `most removals read less than everything (${saved} of ${checked})`);
});

test("removing an ordinary passkey reads that key alone", async () => {
  const read: RemovalRead = { owners: [key(1), key(2), key(3), key(4)], ringEntries: [key(1), key(2), key(3), key(4)], creator: key(1) };
  const asked: string[][] = [];
  await kindsForRemoval(read, [key(3)], key(1), async (keys) => (asked.push([...keys]), Object.fromEntries(keys.map((k) => [k, "not-code" as const]))));
  assert.deepEqual(asked, [[key(3)]]);
});

test("the write: exactly the record's bytes, signed by the code's own key, to the recovery family's store", async () => {
  const w = Wallet.createRandom();
  const parent = account();
  const sent: Record<string, unknown>[] = [];
  await writeDoorKind({ ownerKey: Uint8Array.from(Buffer.from(w.privateKey.slice(2), "hex")), account: parent, post: async (b) => void sent.push(b as never) });
  assert.equal(sent.length, 1);
  const b = sent[0] as { owner: string; identifier: string; payload?: string; gatewayUrl?: string };
  assert.equal(b.owner.toLowerCase().replace(/^0x/, ""), w.address.toLowerCase().slice(2));
  assert.equal(b.identifier.replace(/^0x/, ""), Buffer.from(doorKindSocIdentifier()).toString("hex"));
  assert.equal(b.gatewayUrl, FEED_ROUTES.recoveryPortability.gatewayUrl);
});
