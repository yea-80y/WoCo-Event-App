/**
 * The record step of adding a passkey on this device under Safe (5b4b-2 PR 3b; Fable 3b consult Q1): the grant, then
 * the new passkey's envelope, as the last thing before the op is sent. What it must hold: no envelope unless the grant
 * is on record; an envelope that cannot be written, or no time left for one, takes the record back (bound to its own
 * nonce) and stops the op; a refused grant writes nothing. The sponsor's refusals come before this step at all - the
 * flow plans, sponsors and signs first (safe-co-owner-flows.test.ts: "the op is signed before both").
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ADD_NOT_SAVED_MESSAGE,
  ADDED_ENVELOPE_TRIES_MS,
  addedPasskeyRecord,
  ENVELOPE_RESERVE_SECS,
  type AddedPasskeyRecordIo,
} from "../src/lib/auth/added-passkey-record.js";

interface World {
  io: AddedPasskeyRecordIo<{ nonce: string }>;
  calls: string[];
  slept: number[];
}

function world(opts: { grant?: () => Promise<{ nonce: string }>; envelopeFails?: number; revokeFails?: boolean } = {}): World {
  const calls: string[] = [];
  const slept: number[] = [];
  let fails = opts.envelopeFails ?? 0;
  return {
    calls,
    slept,
    io: {
      grant: async (plannedAt) => {
        calls.push(`grant@${plannedAt}`);
        return opts.grant ? opts.grant() : { nonce: "0xn1" };
      },
      envelope: async () => {
        calls.push("envelope");
        if (fails-- > 0) throw new Error("relay down");
      },
      revoke: async (nonce) => {
        calls.push(`revoke:${nonce}`);
        if (opts.revokeFails) throw new Error("revoke refused");
      },
      sleep: async (ms) => void slept.push(ms),
    },
  };
}
const plenty = () => 40;

test("the grant, then the envelope; the plan block reaches the grant", async () => {
  const w = world();
  assert.deepEqual(await addedPasskeyRecord(w.io, 77, plenty), { nonce: "0xn1" });
  assert.deepEqual(w.calls, ["grant@77", "envelope"]);
});

test("a refused grant writes no envelope and takes nothing back", async () => {
  const w = world({ grant: async () => Promise.reject(new Error("This account already has 10 added passkeys. Remove one first.")) });
  await assert.rejects(addedPasskeyRecord(w.io, 77, plenty), /already has 10/);
  assert.deepEqual(w.calls, ["grant@77"]);
});

test("the envelope fails once: tried again after 1.5 s and kept; nothing taken back", async () => {
  assert.deepEqual([...ADDED_ENVELOPE_TRIES_MS], [0, 1_500]);
  const w = world({ envelopeFails: 1 });
  await addedPasskeyRecord(w.io, 77, plenty);
  assert.deepEqual(w.calls, ["grant@77", "envelope", "envelope"]);
  assert.deepEqual(w.slept, [1_500]);
});

test("the envelope fails twice: the record taken back with ITS nonce, and the add stops with the try-again words", async () => {
  const w = world({ envelopeFails: 2 });
  await assert.rejects(addedPasskeyRecord(w.io, 77, plenty), { message: ADD_NOT_SAVED_MESSAGE });
  assert.deepEqual(w.calls, ["grant@77", "envelope", "envelope", "revoke:0xn1"]);
});

test("a revoke that fails is not what the person sees: the add still stops with the try-again words", async () => {
  const w = world({ envelopeFails: 2, revokeFails: true });
  await assert.rejects(addedPasskeyRecord(w.io, 77, plenty), { message: ADD_NOT_SAVED_MESSAGE });
});

test("no time left for the envelope: none written, the record taken back - the flow would stop the op right after it", async () => {
  assert.equal(ENVELOPE_RESERVE_SECS, 10);
  const short = world();
  await assert.rejects(addedPasskeyRecord(short.io, 77, () => ENVELOPE_RESERVE_SECS - 1), { message: ADD_NOT_SAVED_MESSAGE });
  assert.deepEqual(short.calls, ["grant@77", "revoke:0xn1"]);
  // Exactly the reserve left: written.
  const edge = world();
  await addedPasskeyRecord(edge.io, 77, () => ENVELOPE_RESERVE_SECS);
  assert.deepEqual(edge.calls, ["grant@77", "envelope"]);
  // Time runs out during the wait before the second try: no second envelope.
  const late = world({ envelopeFails: 1 });
  let t = 20;
  late.io.sleep = async (ms) => void (t -= ms / 100);
  await assert.rejects(addedPasskeyRecord(late.io, 77, () => t), { message: ADD_NOT_SAVED_MESSAGE });
  assert.deepEqual(late.calls, ["grant@77", "envelope", "revoke:0xn1"]);
});
