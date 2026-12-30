/**
 * Passkeys going into the account's key ring (#186): only a passkey's own keys make its
 * member, the first ring is generation 0 (the seed), and a later add keeps the generation
 * and drops members whose key is no longer on the account's list.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Wallet, keccak256 } from "ethers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { passkeyAccountKeys } from "@woco/shared";
import { openKeyRing, type KeyRing } from "@woco/shared/keyring/ring";
import { verifyBoxKeyStatement } from "@woco/shared/keyring/box-key";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { passkeyBoxKeypair } from "@woco/shared/keyring/passkey-box";
import { newRecoveryCode, recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import { passkeyBoxKeypairFromSeed } from "@woco/shared/keyring/account-secret";
import { doorsSealed } from "@woco/shared/keyring/doors";
import { memberOf, ringWithMembers } from "../src/lib/keyring/members.ts";

const PARENT = "0x" + "ab".repeat(20);
function passkey(n: number) {
  const prfSecret = "0x" + n.toString(16).padStart(2, "0").repeat(32);
  const privateKey = keccak256(prfSecret);
  const { boxSeed, seedKek } = passkeyAccountKeys(prfSecret);
  return { prfSecret, privateKey, boxSeed, seedKek, address: new Wallet(privateKey).address.toLowerCase() };
}
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
const A = passkey(1);
const B = passkey(2);
const C = passkey(3);
const SEED = hex(newAccountSecret());

async function opens(ring: KeyRing, p: ReturnType<typeof passkey>) {
  return openKeyRing(ring, { expectedParent: PARENT, coOwner: p.address, boxSecretKey: passkeyBoxKeypair(p.prfSecret).secretKey });
}

test("a member is the passkey's own: its key signs, its PRF gives the box key", async () => {
  const m = await memberOf(PARENT, A);
  assert.deepEqual(verifyBoxKeyStatement(m.statement), m.statement);
  assert.equal(m.statement.coOwner, A.address);
  assert.equal(bytesToHex(m.boxPublicKey), bytesToHex(passkeyBoxKeypair(A.prfSecret).publicKey));
});

test("the first ring is generation 0 - the seed - and opens for both passkeys", async () => {
  const ring = await ringWithMembers({ parent: PARENT, seed: SEED, chain: null, current: null, onChain: [A.address], add: [await memberOf(PARENT, A), await memberOf(PARENT, B)] });
  assert.equal(ring.gen, 0);
  for (const p of [A, B]) assert.equal(hex((await opens(ring, p)).secret), SEED);
});

test("a later add keeps the generation and its secret, and drops a member no longer on the list", async () => {
  const S1 = hex(newAccountSecret());
  const chain = { ringRef: "aa".repeat(32), gen: 1, secrets: [S1] };
  const { buildKeyRing, NO_RING } = await import("@woco/shared/keyring/ring");
  const g1 = await buildKeyRing({
    parent: PARENT,
    gen: 1,
    prev: NO_RING,
    secret: Uint8Array.from(Buffer.from(S1.slice(2), "hex")),
    prior: [Uint8Array.from(Buffer.from(SEED.slice(2), "hex"))],
    members: [await memberOf(PARENT, A), await memberOf(PARENT, B)],
  });
  // B was taken off the list by another device; C is being added.
  const next = await ringWithMembers({
    parent: PARENT,
    seed: SEED,
    chain,
    current: { ref: chain.ringRef, ring: g1 },
    onChain: [A.address],
    add: [await memberOf(PARENT, C)],
  });
  assert.equal(next.gen, 1);
  assert.equal(next.prev, `0x${chain.ringRef}`);
  assert.deepEqual(next.entries.map((e) => e.statement.coOwner).sort(), [A.address, C.address].sort());
  const c = await opens(next, C);
  assert.equal(hex(c.secret), S1);
  assert.equal(hex(c.prior[0]!), SEED, "the newcomer can read orders from before it joined");
  await assert.rejects(ringWithMembers({ parent: PARENT, seed: SEED, chain: null, current: { ref: chain.ringRef, ring: g1 }, onChain: [A.address], add: [] }), /not the account's current/);
});

test("a generation's keys never change: a secret that does not give the current ring's keys builds no ring", async () => {
  const S1 = hex(newAccountSecret());
  const { buildKeyRing, NO_RING } = await import("@woco/shared/keyring/ring");
  const g1 = await buildKeyRing({
    parent: PARENT,
    gen: 1,
    prev: NO_RING,
    secret: Uint8Array.from(Buffer.from(S1.slice(2), "hex")),
    prior: [Uint8Array.from(Buffer.from(SEED.slice(2), "hex"))],
    members: [await memberOf(PARENT, A)],
  });
  const current = { ref: "aa".repeat(32), ring: g1 };
  // The same generation, another secret: refused before anything is sealed.
  const other = { ringRef: current.ref, gen: 1, secrets: [hex(newAccountSecret())] };
  await assert.rejects(
    ringWithMembers({ parent: PARENT, seed: SEED, chain: other, current, onChain: [A.address], add: [await memberOf(PARENT, B)] }),
    /keys don't match your account's/,
  );
  // At generation 0 the seed is the secret: another seed is refused the same way.
  const g0 = await ringWithMembers({ parent: PARENT, seed: SEED, chain: null, current: null, onChain: [A.address], add: [await memberOf(PARENT, A)] });
  await assert.rejects(
    ringWithMembers({ parent: PARENT, seed: hex(newAccountSecret()), chain: null, current: { ref: "bb".repeat(32), ring: g0 }, onChain: [A.address], add: [] }),
    /keys don't match your account's/,
  );
  // The right secret builds, with the same keys.
  const ok = await ringWithMembers({ parent: PARENT, seed: SEED, chain: { ringRef: current.ref, gen: 1, secrets: [S1] }, current, onChain: [A.address], add: [await memberOf(PARENT, B)] });
  assert.equal(ok.feedSigner, g1.feedSigner);
  assert.equal(ok.orderKeyRef, g1.orderKeyRef);
});

// 5b4b-3 PR 3 rule 2.1 (Fable consult Q2): under Safe a passkey taken off by a plain removal keeps its entry.
async function ringAt1(members: ReturnType<typeof passkey>[]) {
  const S1 = hex(newAccountSecret());
  const { buildKeyRing, NO_RING } = await import("@woco/shared/keyring/ring");
  const ring = await buildKeyRing({
    parent: PARENT,
    gen: 1,
    prev: NO_RING,
    secret: Uint8Array.from(Buffer.from(S1.slice(2), "hex")),
    prior: [Uint8Array.from(Buffer.from(SEED.slice(2), "hex"))],
    members: await Promise.all(members.map((m) => memberOf(PARENT, m))),
  });
  return { chain: { ringRef: "aa".repeat(32), gen: 1, secrets: [S1] }, current: { ref: "aa".repeat(32), ring } };
}
const coOwners = (r: KeyRing) => r.entries.map((e) => e.statement.coOwner).sort();

test("T2.1 carryUnlisted keeps an unlisted entry; without it (the Kernel) the entry is dropped", async () => {
  // A listed, B taken off by a plain removal (its entry still there), C being added.
  const { chain, current } = await ringAt1([A, B]);
  const base = { parent: PARENT, seed: SEED, chain, current, onChain: [A.address], add: [await memberOf(PARENT, C)] };
  assert.deepEqual(coOwners(await ringWithMembers({ ...base, carryUnlisted: true })), [A.address, B.address, C.address].sort());
  assert.deepEqual(coOwners(await ringWithMembers(base)), [A.address, C.address].sort(), "the Kernel pin");
});

test("T2.2 a carried key added back has ONE entry: the new one", async () => {
  const { chain, current } = await ringAt1([A, B]);
  const again = await memberOf(PARENT, B);
  const next = await ringWithMembers({ parent: PARENT, seed: SEED, chain, current, onChain: [A.address], add: [again], carryUnlisted: true });
  assert.deepEqual(coOwners(next), [A.address, B.address].sort());
  const b = next.entries.find((e) => e.statement.coOwner === B.address)!;
  assert.deepEqual(b.statement, again.statement);
});

test("T2.3 a write past the ring's cap is refused, never made by dropping a carried entry", async () => {
  const { MAX_CO_OWNERS } = await import("@woco/shared/safe/stack");
  const { RING_FULL_MESSAGE } = await import("../src/lib/keyring/members.ts");
  const ten = Array.from({ length: MAX_CO_OWNERS }, (_, i) => passkey(10 + i));
  const { chain, current } = await ringAt1(ten);
  // Nine of the ten still listed, one taken off: an eleventh does not fit.
  const listed = ten.slice(1).map((p) => p.address);
  await assert.rejects(
    ringWithMembers({ parent: PARENT, seed: SEED, chain, current, onChain: listed, add: [await memberOf(PARENT, passkey(40))], carryUnlisted: true }),
    (e: Error) => e.message === RING_FULL_MESSAGE,
  );
  // Replacing a carried entry does not grow the ring: fine at the cap.
  const back = await ringWithMembers({ parent: PARENT, seed: SEED, chain, current, onChain: listed, add: [await memberOf(PARENT, ten[0]!)], carryUnlisted: true });
  assert.equal(back.entries.length, MAX_CO_OWNERS);
});

test("getting back in with a code (two doors PR 4) may fill the ring's two spare entries, and no more", async () => {
  const { MAX_CO_OWNERS, MAX_RECOVERY_OWNERS } = await import("@woco/shared/safe/stack");
  const { RING_FULL_MESSAGE } = await import("../src/lib/keyring/members.ts");
  assert.equal(MAX_RECOVERY_OWNERS, MAX_CO_OWNERS + 2);
  const ten = Array.from({ length: MAX_CO_OWNERS }, (_, i) => passkey(10 + i));
  const { chain, current } = await ringAt1(ten);
  const onChain = ten.map((p) => p.address);
  const three = await Promise.all([40, 41, 42].map((n) => memberOf(PARENT, passkey(n))));
  const put = (add: typeof three, recovery?: true) => ringWithMembers({ parent: PARENT, seed: SEED, chain, current, onChain, add, carryUnlisted: true, ...(recovery ? { recovery } : {}) });
  assert.equal((await put(three.slice(0, 2), true)).entries.length, MAX_RECOVERY_OWNERS);
  const full = (e: Error) => e.message === RING_FULL_MESSAGE;
  await assert.rejects(put(three, true), full);
  await assert.rejects(put(three.slice(0, 1)), full, "an ordinary add still stops at ten");
});

test("T2.4 a plain removal then an add: the removed key stays owed and the doors read 'no' (with the carry off they would read sealed)", async () => {
  const { doorsSealed, doorsReason } = await import("@woco/shared/keyring/doors");
  const { chain, current } = await ringAt1([A, B]);
  // B taken off by a plain removal; then C added from A at the same generation.
  const owners = [A.address, C.address];
  const add = [await memberOf(PARENT, C)];
  const carried = await ringWithMembers({ parent: PARENT, seed: SEED, chain, current, onChain: owners, add, carryUnlisted: true });
  const read = { owners, ringEntries: carried.entries.map((e) => e.statement.coOwner) };
  assert.equal(doorsSealed(read, { key: A.address, ownSeed: false }), false);
  assert.deepEqual(doorsReason(read, { key: A.address, ownSeed: false }).owed, [B.address]);
  const dropped = await ringWithMembers({ parent: PARENT, seed: SEED, chain, current, onChain: owners, add });
  assert.equal(doorsSealed({ owners, ringEntries: dropped.entries.map((e) => e.statement.coOwner) }, { key: A.address, ownSeed: false }), true, "the trigger erased");
});

test("T2.5 source pin: both Safe same-generation writers carry; the Kernel's does not", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const body = (name: string) => src.slice(src.indexOf(`export async function ${name}(`), src.indexOf("\n}\n", src.indexOf(`export async function ${name}(`)));
  assert.match(body("ringForChange"), /carryUnlisted: h\.safe\(\) !== null/);
  assert.match(body("ringForSeedOnlyAdd"), /carryUnlisted: true/);
});

test("T2.3 a recovery code added at generation 0 with no ring: the ring holds this passkey and the code, and the doors read sealed", async () => {
  const code = recoveryCodeDoorKeys(newRecoveryCode().bytes);
  const privateKey = hex(code.ownerKey);
  const address = new Wallet(privateKey).address.toLowerCase();
  // No seed lock: a code has none, and a member needs none.
  const member = await memberOf(PARENT, { address, privateKey, boxSeed: code.boxSeed });
  assert.deepEqual(verifyBoxKeyStatement(member.statement), member.statement);
  const ring = await ringWithMembers({ parent: PARENT, seed: SEED, chain: null, current: null, onChain: [A.address], add: [await memberOf(PARENT, A), member] });
  assert.equal(ring.gen, 0);
  assert.deepEqual(ring.entries.map((e) => e.statement.coOwner).sort(), [A.address, address].sort());
  assert.equal(hex((await opens(ring, A)).secret), SEED);
  const opened = await openKeyRing(ring, { expectedParent: PARENT, coOwner: address, boxSecretKey: passkeyBoxKeypairFromSeed(code.boxSeed).secretKey });
  assert.equal(hex(opened.secret), SEED);
  const read = { owners: [A.address, address], ringEntries: ring.entries.map((e) => e.statement.coOwner) };
  assert.equal(doorsSealed(read, { key: A.address, ownSeed: true }), true);
  assert.equal(doorsSealed({ ...read, ringEntries: [A.address] }, { key: A.address, ownSeed: true }), false, "a code left out of the ring is a door without the keys");
});
