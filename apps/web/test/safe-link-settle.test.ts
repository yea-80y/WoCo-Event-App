/**
 * 5b4b-2 PR 3a, Fable design consult Q2: past a link's sign-in under Safe - stay signed in, never undo; "finished"
 * only once the envelope exists; the record and the label whatever the envelope did.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LINK_ENVELOPE_TRIES_MS, settleSafeLink, type SafeEnvelopeOutcome, type SafeLinkSettleIo } from "../src/lib/auth/safe-link-settle.js";

function io(o: { sessions?: boolean[]; envelopes?: SafeEnvelopeOutcome[]; signedOutAfter?: number } = {}) {
  const log: string[] = [];
  const sessions = [...(o.sessions ?? [])];
  const envelopes = [...(o.envelopes ?? [])];
  let checks = 0;
  const x: SafeLinkSettleIo = {
    here: () => o.signedOutAfter === undefined || checks++ < o.signedOutAfter,
    pin: async () => void log.push("pin"),
    session: async () => (log.push("session"), sessions.length ? sessions.shift()! : true),
    envelope: async () => (log.push("envelope"), envelopes.length ? envelopes.shift()! : "done"),
    mark: () => void log.push("mark"),
    record: async () => void log.push("record"),
    label: async () => void log.push("label"),
    sleep: async (ms) => void log.push(`sleep ${ms}`),
  };
  return { x, log };
}

const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};

test("Q2: the envelope fails three times -> not finished, marked, and the record and label still written", async () => {
  const { x, log } = io({ envelopes: ["later", "later", "later"] });
  assert.equal(await settleSafeLink(x), false);
  assert.deepEqual(log, ["pin", "session", "envelope", "sleep 2000", "session", "envelope", "sleep 6000", "session", "envelope", "mark", "record", "label"]);
  assert.deepEqual(LINK_ENVELOPE_TRIES_MS, [0, 2_000, 6_000]);
});

test("Q2: fails once, then succeeds -> finished, no mark", async () => {
  const { x, log } = io({ envelopes: ["later", "done"] });
  assert.equal(await settleSafeLink(x), true);
  assert.ok(!log.includes("mark"));
  assert.deepEqual(log.slice(-2), ["record", "label"]);
});

test("Q2 rule 2: a session the server refused (its read still behind the add) is tried again, then the envelope is written", async () => {
  const { x, log } = io({ sessions: [false, true] });
  assert.equal(await settleSafeLink(x), true);
  assert.deepEqual(log, ["pin", "session", "sleep 2000", "session", "envelope", "record", "label"]);
});

test("Q2 rule 2: a sign-out meanwhile (DEVICE_REMOVED) ends the unit at once; nothing is marked for an account no longer here", async () => {
  const { x, log } = io({ sessions: [false, false, false], signedOutAfter: 1 });
  assert.equal(await settleSafeLink(x), false);
  assert.deepEqual(log, ["pin", "session", "sleep 2000", "record", "label"]);
});

test("Q2 rule 5: a REFUSED back-fill (another account or seed there) stops trying, is not finished, and stays marked", async () => {
  const { x, log } = io({ envelopes: ["refused"] });
  assert.equal(await settleSafeLink(x), false);
  assert.deepEqual(log, ["pin", "session", "envelope", "mark", "record", "label"]);
});

test("Q2: throws from the io are a failed try, never a thrown link - the device is signed in either way", async () => {
  const { x, log } = io();
  x.session = async () => {
    throw new Error("network");
  };
  x.record = async () => {
    throw new Error("record store down");
  };
  x.pin = async () => {
    throw new Error("no storage");
  };
  assert.equal(await quiet(() => settleSafeLink(x)), false);
  assert.ok(log.includes("mark"));
  assert.ok(log.includes("label"), "the label is still kept after a failed record");
});

test("Q2 rules 3-4: the mark names the account; one naming another account, or the Kernel's \"1\", is no mark", async () => {
  const { linkMark } = await import("../src/lib/auth/link-mark.js");
  const { linkedEnvelopePendingKey } = await import("../src/lib/auth/make-main-key.js");
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  const SEED_ADDR = "0x" + "9a".repeat(20);
  const A = "0x" + "ab".repeat(20);
  const B = "0x" + "34".repeat(20);
  assert.equal(linkMark.is(store, SEED_ADDR, A), false);
  linkMark.set(store, SEED_ADDR, A.toUpperCase().replace("0X", "0x"));
  assert.equal(linkMark.is(store, SEED_ADDR, A), true);
  assert.equal(linkMark.is(store, SEED_ADDR, B), false, "another account's mark is ignored");
  assert.equal(linkMark.is(store, "0x" + "9b".repeat(20), A), false, "another passkey's mark is ignored");
  m.set(linkedEnvelopePendingKey(SEED_ADDR), "1");
  assert.equal(linkMark.is(store, SEED_ADDR, A), false, "the Kernel's mark names no account");
  linkMark.set(store, SEED_ADDR, A);
  linkMark.clear(store, SEED_ADDR);
  assert.equal(linkMark.is(store, SEED_ADDR, A), false);
  // No storage, or storage that throws: no mark, never a throw.
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
  assert.equal(linkMark.is(broken, SEED_ADDR, A), false);
  linkMark.set(broken, SEED_ADDR, A);
  linkMark.clear(broken, SEED_ADDR);
  assert.equal(linkMark.is(undefined, SEED_ADDR, A), false);
});
