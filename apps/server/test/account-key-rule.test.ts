/**
 * Ledger v3: one organiser key per account. An account whose events were registered under two
 * keys would leave the second usable by a passkey it has removed, so the registration that
 * would make a second one is never sent.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Wallet, getBytes } from "ethers";
import { signOrganiserKeyOwnership } from "@woco/shared";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { KEY_RING_ANCHOR_ADDRESS } from "@woco/shared/keyring/anchor";
import type { SafeAccountState } from "@woco/shared/safe/account-state";

process.env.WOCO_SPONSOR_PRIVATE_KEY ??= Wallet.createRandom().privateKey;
const { registerUnderAccountKey, AccountKeyRuleError, _resetAccountKeyRuleForTests } = await import("../src/lib/event/account-key-rule.js");
const { onchainRegistryHealth } = await import("../src/lib/event/onchain-registry.js");
type Req = Parameters<typeof registerUnderAccountKey>[0];
type Deps = NonNullable<Parameters<typeof registerUnderAccountKey>[2]>;

const LEDGER = "0x" + "3f".repeat(20);
const TARGET = { chainId: 8453, address: LEDGER, version: "ledger3" as const };
const ME = "0x" + "a1".repeat(20);
const OWNER_KEY = Wallet.createRandom();
const OWNER = OWNER_KEY.address.toLowerCase();
const STRANGER = Wallet.createRandom();
const PLATFORM = "0x" + "0f".repeat(20);
const K1 = "0x" + "c1".repeat(20);
const K2 = "0x" + "c2".repeat(20);
const ZERO = "0x" + "00".repeat(20);

beforeEach(() => _resetAccountKeyRuleForTests());

type Key = { key: string; epoch: bigint } | null;
const never: Key = { key: ZERO, epoch: 0n };
const RING = "77".repeat(32);
function deps(o: { safe?: Key; latest?: Key; safeRing?: string | null; latestRing?: string | null; safeState?: Partial<SafeAccountState>; latestState?: Partial<SafeAccountState>; earlier?: string[]; over?: Partial<Deps> } = {}): Deps {
  const at = (k: Key | undefined, ring: string | null = RING, state: Partial<SafeAccountState> = {}) =>
    ({ deployed: true, owners: [OWNER], ring, accountKey: k === undefined ? never : k, ...state }) as unknown as SafeAccountState;
  return {
    isOurAccount: () => true,
    readState: async (_t, _a, tag) => (tag === "safe" ? at(o.safe, o.safeRing, o.safeState) : at(o.latest, o.latestRing, o.latestState)),
    registrationKeysOf: async () => o.earlier ?? [],
    platformKeys: () => [PLATFORM],
    ...o.over,
  };
}
type Statement = Parameters<typeof signOrganiserKeyOwnership>[1];
const signedBy = (w: { privateKey: string }, s: Partial<Statement> = {}) =>
  signOrganiserKeyOwnership(getBytes(w.privateKey), { chainId: 8453, ledger: LEDGER, account: ME, gen: 0, key: K1, ...s });
/** A request whose owner signed for exactly what it asks. */
const req = (over: Partial<Req> = {}): Req => {
  const r = { target: TARGET, organiser: ME, parentKind: "safe" as Req["parentKind"], key: K1, gen: 0, ring: RING, ...over };
  return { ownerSig: signedBy(OWNER_KEY, { account: r.organiser, gen: r.gen, key: r.key }), ...r };
};

/** The refusal's reason, or "sent"; a refused registration must never have been sent. */
async function outcome(r: Req, d: Deps): Promise<string> {
  let sent = 0;
  try {
    await registerUnderAccountKey(r, async () => void sent++, d);
    assert.equal(sent, 1);
    return "sent";
  } catch (e) {
    assert.ok(e instanceof AccountKeyRuleError, String(e));
    assert.equal(sent, 0, "sent although refused");
    return e.reason;
  }
}

test("an account that has set its key registers under that key, whatever its generation", async () => {
  const set: Key = { key: K1, epoch: 1n };
  assert.equal(await outcome(req({ gen: 1 }), deps({ safe: set, latest: set })), "sent");
  assert.equal(await outcome(req({ gen: 1, key: K2 }), deps({ safe: set, latest: set })), "mismatch");
});

test("a key move not yet settled waits, both ways round and by its number alone", async () => {
  const a: Key = { key: K1, epoch: 1n };
  const b: Key = { key: K2, epoch: 2n };
  for (const [safe, latest] of [[a, b], [b, a], [never, a], [a, { key: K1, epoch: 3n }]]) {
    for (const key of [K1, K2]) assert.equal(await outcome(req({ gen: 1, key }), deps({ safe, latest })), "moving");
  }
});

test("no key set: the first registration goes, and every later one must name the same key", async () => {
  assert.equal(await outcome(req(), deps()), "sent");
  _resetAccountKeyRuleForTests();
  assert.equal(await outcome(req(), deps({ earlier: [K1] })), "sent");
  _resetAccountKeyRuleForTests();
  assert.equal(await outcome(req({ key: K2 }), deps({ earlier: [K1] })), "mismatch");
  assert.equal(await outcome(req(), deps({ earlier: [K1, K2] })), "mismatch", "already on two: no third event under either");
});

test("a registration just made here counts before the chain shows it, even when its send failed", async () => {
  await registerUnderAccountKey(req(), async () => {}, deps());
  assert.equal(await outcome(req({ key: K2 }), deps()), "mismatch");
  _resetAccountKeyRuleForTests();
  await assert.rejects(registerUnderAccountKey(req(), async () => { throw new Error("no receipt"); }, deps()), /no receipt/);
  assert.equal(await outcome(req({ key: K2 }), deps()), "mismatch");
  assert.equal(await outcome(req(), deps()), "sent", "the same key may try again");
  assert.equal(await outcome(req({ key: K2, organiser: "0x" + "a2".repeat(20) }), deps()), "sent", "another account is untouched");
});

test("no key set: an owner must have signed for this key, this account and this ledger", async () => {
  const none = { registrationKeysOf: async (): Promise<string[]> => assert.fail("walked the chain for a key no owner named") };
  const refused: Array<[string, unknown]> = [
    ["nothing sent", undefined],
    ["not a signature", "0x00"],
    ["a stranger's", signedBy(STRANGER)],
    ["for another key", signedBy(OWNER_KEY, { key: K2 })],
    ["for another account", signedBy(OWNER_KEY, { account: "0x" + "a2".repeat(20) })],
    ["for another ledger", signedBy(OWNER_KEY, { ledger: "0x" + "4f".repeat(20) })],
    ["for another chain", signedBy(OWNER_KEY, { chainId: 84532 })],
    ["for another generation", signedBy(OWNER_KEY, { gen: 1 })],
  ];
  for (const [what, ownerSig] of refused) assert.equal(await outcome(req({ ownerSig }), deps({ over: none })), "owner_unproven", what);
  // An owner in one read only: just added, or just removed.
  for (const gone of [{ safeState: { owners: [] } }, { latestState: { owners: [] } }]) {
    assert.equal(await outcome(req(), deps(gone)), "owner_unproven");
  }
  // Once the account names its key onchain, that answers instead.
  const set: Key = { key: K1, epoch: 1n };
  assert.equal(await outcome(req({ ownerSig: undefined }), deps({ safe: set, latest: set })), "sent");
});

test("an account with no code yet: only the key it is created from can sign", async () => {
  const account = safeAccountAddress(OWNER);
  const undeployed = { deployed: false, owners: [] };
  const both = { safeState: undeployed, latestState: undeployed };
  assert.equal(await outcome(req({ organiser: account }), deps(both)), "sent");
  _resetAccountKeyRuleForTests();
  assert.equal(await outcome(req({ organiser: account, ownerSig: signedBy(STRANGER, { account }) }), deps(both)), "owner_unproven");
  assert.equal(await outcome(req({ organiser: ME }), deps(both)), "owner_unproven", "the owner of another account");
  // Deployed since the settled read, by its creator.
  assert.equal(await outcome(req({ organiser: account }), deps({ safeState: undeployed })), "sent");
  _resetAccountKeyRuleForTests();
  // Deployed, and its creator no longer an owner.
  assert.equal(await outcome(req({ organiser: account }), deps({ latestState: { owners: [STRANGER.address.toLowerCase()] } })), "owner_unproven");
});

test("two first registrations at once, under two keys: one is sent", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const sent: string[] = [];
  const go = (key: string) => registerUnderAccountKey(req({ key }), async () => { sent.push(key); await gate; }, deps());
  const first = go(K1);
  const second = go(K2).then(() => "sent", (e: { reason?: string }) => e.reason);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, [K1], "the second did not wait for the first");
  release();
  await first;
  assert.equal(await second, "mismatch");
  assert.deepEqual(sent, [K1]);
});

test("a rotation the account read has not caught up with waits, and raises no alarm", async () => {
  const before = "66".repeat(32);
  for (const behind of [{ latestRing: before }, { safeRing: before }, { safeRing: null, latestRing: null }]) {
    assert.equal(await outcome(req({ gen: 1 }), deps(behind)), "moving");
  }
  const set: Key = { key: K1, epoch: 1n };
  assert.equal(await outcome(req({ gen: 1 }), deps({ safe: set, latest: set, safeRing: before })), "sent", "with its key set, only the key decides");
  assert.equal((onchainRegistryHealth() as { rotatedWithoutKey?: number }).rotatedWithoutKey, undefined);
});

test("a rotated account with no key onchain is refused and turns the registry's health red", async () => {
  assert.equal((onchainRegistryHealth() as { rotatedWithoutKey?: number }).rotatedWithoutKey, undefined);
  assert.equal(await outcome(req({ gen: 1 }), deps({ earlier: [K1] })), "rotated_without_key");
  const h = onchainRegistryHealth() as { ok: boolean; rotatedWithoutKey?: number };
  assert.equal(h.ok, false);
  assert.equal(h.rotatedWithoutKey, 1);
});

test("a key that is not an account's own is refused before the chain is read", async () => {
  const noReads = { readState: async (): Promise<SafeAccountState> => assert.fail("read the chain") };
  for (const [name, key] of [["the account", ME], ["the ledger", LEDGER], ["the key ring", KEY_RING_ANCHOR_ADDRESS], ["a platform key", PLATFORM], ["zero", ZERO]] as const) {
    assert.equal(await outcome(req({ key }), deps({ over: noReads })), "not_a_key", name);
  }
  assert.equal(await outcome(req({ key: OWNER }), deps()), "not_a_key", "one of the account's owners");
  assert.equal(await outcome(req(), deps({ over: { ...noReads, isOurAccount: () => false } })), "not_account");
});

test("anything not readable refuses: the account, its key, its earlier registrations", async () => {
  const down = async (): Promise<never> => { throw new Error("rpc down"); };
  assert.equal(await outcome(req(), deps({ over: { readState: down } })), "unavailable");
  assert.equal(await outcome(req(), deps({ safe: null })), "unavailable");
  assert.equal(await outcome(req(), deps({ latest: null })), "unavailable");
  assert.equal(await outcome(req(), deps({ over: { registrationKeysOf: down } })), "unavailable");
});
