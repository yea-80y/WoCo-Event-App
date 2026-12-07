/**
 * A link's answer is kept only when the account's key ring names its secrets (issue 12-07: the pairing mailbox
 * takes the first answer from anyone holding the code). Fable 5b4b-2 design consult, Q1 rule 5.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Wallet, keccak256 } from "ethers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { passkeyAccountKeys } from "@woco/shared";
import { buildKeyRing, NO_RING, type KeyRing } from "@woco/shared/keyring/ring";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { memberOf } from "../src/lib/keyring/members.ts";
import {
  checkLinkAnswer,
  LinkAnswerRefusedError,
  LINK_KEYS_MOVED_MESSAGE,
  LINK_NOT_YOURS_MESSAGE,
  LINK_UNCHECKED_MESSAGE,
} from "../src/lib/auth/link-answer-check.ts";
import { ShownError } from "../src/lib/shown-error.ts";

const PARENT = "0x" + "ab".repeat(20);
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
function passkey(n: number) {
  const prfSecret = "0x" + n.toString(16).padStart(2, "0").repeat(32);
  const privateKey = keccak256(prfSecret);
  const { boxSeed, seedKek } = passkeyAccountKeys(prfSecret);
  return { privateKey, boxSeed, seedKek, address: new Wallet(privateKey).address.toLowerCase() };
}
const A = passkey(1);

async function ringOf(gen: number, secret: Uint8Array, prior: (Uint8Array | null)[]): Promise<KeyRing> {
  return buildKeyRing({ parent: PARENT, gen, prev: NO_RING, secret, prior, members: [await memberOf(PARENT, A)] });
}

/** A chain of answers the fake chain gives, one per read; the last repeats. */
function io(anchors: (string | null | "error")[], rings: Record<string, KeyRing | Error>) {
  let t = 0;
  let i = 0;
  const calls = { reads: 0, sleeps: 0 };
  return {
    calls,
    readAnchor: async () => {
      calls.reads++;
      return anchors[Math.min(i++, anchors.length - 1)]!;
    },
    fetchRing: async (ref: string) => {
      const r = rings[ref];
      if (!r) throw new Error(`no ring ${ref}`);
      if (r instanceof Error) throw r;
      return r;
    },
    now: () => t,
    sleep: async (ms: number) => {
      calls.sleeps++;
      t += ms;
    },
  };
}
const refused = (reason: string, message: string) => (e: unknown) =>
  e instanceof LinkAnswerRefusedError && e instanceof ShownError && e.reason === reason && e.message === message;

const REF = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

test("generation 0: the ring the answer names, the seed its secret - kept at once", async () => {
  const seed = newAccountSecret();
  const ring = await ringOf(0, seed, []);
  const f = io([REF(1)], { [REF(1)]: ring });
  const chain = await checkLinkAnswer({ parent: PARENT, seed: hex(seed), chain: { ringRef: REF(1), gen: 0, secrets: [] } }, f);
  assert.deepEqual(chain, { ringRef: REF(1), gen: 0, secrets: [] });
  assert.equal(f.calls.sleeps, 0);
});

test("a later generation: the earlier secrets kept are the RING's, never the answer's (holes stay holes)", async () => {
  const [s0, s1, s2, s3] = [newAccountSecret(), newAccountSecret(), newAccountSecret(), newAccountSecret()];
  const ring = await ringOf(3, s3, [s0, null, s2]);
  const told = { ringRef: REF(1), gen: 3, secrets: [hex(newAccountSecret()), hex(newAccountSecret()), hex(s3)] };
  const chain = await checkLinkAnswer({ parent: PARENT, seed: hex(s0), chain: told }, io([REF(1)], { [REF(1)]: ring }));
  assert.deepEqual(chain, { ringRef: REF(1), gen: 3, secrets: ["", hex(s2), hex(s3)] });
  void s1;
});

test("secrets the ring does not name are refused at once - wrong seed, wrong current secret, another account", async () => {
  const [s0, s1] = [newAccountSecret(), newAccountSecret()];
  const ring = await ringOf(1, s1, [s0]);
  const cases = [
    { parent: PARENT, seed: hex(newAccountSecret()), chain: { ringRef: REF(1), gen: 1, secrets: [hex(s1)] } },
    { parent: PARENT, seed: hex(s0), chain: { ringRef: REF(1), gen: 1, secrets: [hex(newAccountSecret())] } },
    { parent: "0x" + "cd".repeat(20), seed: hex(s0), chain: { ringRef: REF(1), gen: 1, secrets: [hex(s1)] } },
  ];
  for (const answer of cases) {
    const f = io([REF(1)], { [REF(1)]: ring });
    await assert.rejects(checkLinkAnswer(answer, f), refused("not-yours", LINK_NOT_YOURS_MESSAGE));
    assert.equal(f.calls.sleeps, 0, "no waiting on a mismatch");
  }
  // At generation 0 the seed IS the secret: the answer's own seed against a ring of another seed.
  const g0 = await ringOf(0, s0, []);
  await assert.rejects(
    checkLinkAnswer({ parent: PARENT, seed: hex(s1), chain: { ringRef: REF(2), gen: 0, secrets: [] } }, io([REF(2)], { [REF(2)]: g0 })),
    refused("not-yours", LINK_NOT_YOURS_MESSAGE),
  );
});

test("a read behind the approver's change - unread, none, an older generation, an older ring of the same one - is asked again until the named ring", async () => {
  const [s0, s1] = [newAccountSecret(), newAccountSecret()];
  const older = await ringOf(0, s0, []);
  const sameGenOlder = await ringOf(1, s1, [s0]);
  const named = await ringOf(1, s1, [s0]);
  const f = io(["error", null, REF(1), REF(2), REF(3)], { [REF(1)]: older, [REF(2)]: sameGenOlder, [REF(3)]: named });
  const chain = await checkLinkAnswer({ parent: PARENT, seed: hex(s0), chain: { ringRef: REF(3), gen: 1, secrets: [hex(s1)] } }, f);
  assert.equal(chain.ringRef, REF(3));
  assert.equal(f.calls.sleeps, 4);
});

test("a ring fetch that fails is asked again, never an answer", async () => {
  const seed = newAccountSecret();
  const ring = await ringOf(0, seed, []);
  let n = 0;
  const f = io([REF(1)], {});
  const chain = await checkLinkAnswer(
    { parent: PARENT, seed: hex(seed), chain: { ringRef: REF(1), gen: 0, secrets: [] } },
    { ...f, fetchRing: async () => (n++ < 2 ? Promise.reject(new Error("gateway")) : ring) },
  );
  assert.equal(chain.ringRef, REF(1));
  assert.equal(f.calls.sleeps, 2);
});

test("the named ring never shows, but one of the same generation checks out: kept at the end, under the ANCHORED ring's ref", async () => {
  const [s0, s1] = [newAccountSecret(), newAccountSecret()];
  const other = await ringOf(1, s1, [s0]);
  const f = io([REF(2)], { [REF(2)]: other });
  const chain = await checkLinkAnswer({ parent: PARENT, seed: hex(s0), chain: { ringRef: REF(9), gen: 1, secrets: [hex(s1)] } }, f, { budgetMs: 5_000, pollMs: 1_000 });
  assert.deepEqual(chain, { ringRef: REF(2), gen: 1, secrets: [hex(s1)] });
  assert.equal(f.calls.sleeps, 5, "the whole budget was spent waiting for the named ring");
});

test("a ring fetch or anchor read that never answers is given up after one attempt's time and asked again (Fable link sign-off C3)", async () => {
  const seed = newAccountSecret();
  const ring = await ringOf(0, seed, []);
  const never = new Promise<never>(() => {});
  let fetches = 0;
  let reads = 0;
  const f = io([REF(1)], { [REF(1)]: ring });
  const chain = await checkLinkAnswer(
    { parent: PARENT, seed: hex(seed), chain: { ringRef: REF(1), gen: 0, secrets: [] } },
    {
      ...f,
      readAnchor: () => (reads++ === 0 ? never : f.readAnchor()),
      fetchRing: (ref) => (fetches++ === 0 ? never : f.fetchRing(ref)),
    },
    { attemptMs: 30 },
  );
  assert.equal(chain.ringRef, REF(1));
  assert.equal(reads, 3);
  assert.equal(fetches, 2);
});

test("a same-generation ring kept for later, then a newer generation: 'moved' - the earlier one is not kept (Fable link sign-off C4)", async () => {
  const [s0, s1] = [newAccountSecret(), newAccountSecret()];
  const sameGenOther = await ringOf(0, s0, []);
  const newer = await ringOf(1, s1, [s0]);
  await assert.rejects(
    checkLinkAnswer(
      { parent: PARENT, seed: hex(s0), chain: { ringRef: REF(9), gen: 0, secrets: [] } },
      io([REF(1), REF(2)], { [REF(1)]: sameGenOther, [REF(2)]: newer }),
    ),
    refused("moved", LINK_KEYS_MOVED_MESSAGE),
  );
});

test("a newer generation at the anchor: the keys moved while linking - refused, not kept", async () => {
  const [s0, s1] = [newAccountSecret(), newAccountSecret()];
  const newer = await ringOf(1, s1, [s0]);
  await assert.rejects(
    checkLinkAnswer({ parent: PARENT, seed: hex(s0), chain: { ringRef: REF(1), gen: 0, secrets: [] } }, io([REF(2)], { [REF(2)]: newer })),
    refused("moved", LINK_KEYS_MOVED_MESSAGE),
  );
});

test("nothing that can be checked within the budget: 'couldn't check', never kept unchecked", async () => {
  const seed = newAccountSecret();
  for (const anchors of [[null], ["error" as const]]) {
    const f = io(anchors, {});
    await assert.rejects(
      checkLinkAnswer({ parent: PARENT, seed: hex(seed), chain: { ringRef: REF(1), gen: 0, secrets: [] } }, f, { budgetMs: 3_000, pollMs: 1_000 }),
      refused("unchecked", LINK_UNCHECKED_MESSAGE),
    );
    assert.equal(f.calls.reads, 4);
  }
  // Only older generations for the whole budget: the same.
  const older = await ringOf(0, seed, []);
  await assert.rejects(
    checkLinkAnswer({ parent: PARENT, seed: hex(seed), chain: { ringRef: REF(2), gen: 1, secrets: [hex(newAccountSecret())] } }, io([REF(1)], { [REF(1)]: older }), {
      budgetMs: 2_000,
    }),
    refused("unchecked", LINK_UNCHECKED_MESSAGE),
  );
});

test("an answer with no chain (generation 0, no ring named): the first ring of generation 0 that checks out is kept", async () => {
  const seed = newAccountSecret();
  const ring = await ringOf(0, seed, []);
  const chain = await checkLinkAnswer({ parent: PARENT, seed: hex(seed) }, io([null, REF(4)], { [REF(4)]: ring }));
  assert.deepEqual(chain, { ringRef: REF(4), gen: 0, secrets: [] });
});
