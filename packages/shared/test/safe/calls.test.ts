/**
 * The account-op allowlist (Phase 3, Fable rules 4, 5, 18): the builders write only the shapes
 * WoCo makes, and the decoder accepts exactly those bytes - `encode(decode(b)) == b` - so every
 * refusal below is one the Phase 4 sponsorship policy inherits. Golden bytes against viem:
 * apps/web/test/safe-viem-parity.test.ts. Execution on Base: apps/web/test-fork.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  decodeSafeAccountCall,
  encodeSafeAccountCall,
  EXECUTE_USER_OP_SELECTOR,
  LAST_OWNER_MESSAGE,
  newOwnerRefusal,
  planAddOwner,
  planRemoveOwners,
  planRing,
  planSwapOwner,
  SAFE_CALL_PINS,
  SAFE_SENTINEL,
  SafeCallRefused,
  TOO_MANY_OWNERS_MESSAGE,
  type SafeAccountCall,
  type SafeCallPins,
} from "../../src/safe/calls.js";
import {
  ENTRY_POINT_V07_ADDRESS,
  MAX_CO_OWNERS,
  MAX_ORDINARY_OWNERS,
  MAX_RECOVERY_OWNERS,
  MULTI_SEND_CALL_ONLY_ADDRESS,
  SAFE_4337_MODULE_ADDRESS,
  SAFE_L2_SINGLETON_ADDRESS,
  SAFE_MODULE_SETUP_ADDRESS,
  SAFE_PROXY_FACTORY_ADDRESS,
} from "../../src/safe/stack.js";
import { KEY_RING_ANCHOR_ADDRESS } from "../../src/keyring/anchor.js";
import { MULTICALL3_ADDRESS } from "../../src/chain/multicall.js";

const sel = (sig: string) => bytesToHex(keccak_256(new TextEncoder().encode(sig))).slice(0, 8);
const w = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
const aw = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const ref = (n: number) => n.toString(16).padStart(64, "0");
const b32 = (n: number) => `0x${ref(n)}`;

const ACCOUNT = "0x00000000000000000000000000000000000acc01";
const LEDGER = "0x00000000000000000000000000000000000ed9e2";
const PINS: SafeCallPins = { keyRing: KEY_RING_ANCHOR_ADDRESS, ledger2: LEDGER };
const K1 = a(0x11);
const K2 = a(0x22);
const K3 = a(0x33);
const ORG_KEY = a(0x44);

const add: SafeAccountCall = { fn: "addOwner", owner: K2 };
const remove = (prev: string, owner: string): SafeAccountCall => ({ fn: "removeOwner", prev, owner });
const ring: SafeAccountCall = { fn: "setRing", prev: b32(0), next: b32(7) };
const ORG_KEY2 = a(0x45);
const org: SafeAccountCall = { fn: "setAccountKey", key: ORG_KEY };
const org2: SafeAccountCall = { fn: "setAccountKey", key: ORG_KEY2 };
const accountKeyData = (k: string) => `${sel("setAccountKey(address)")}${aw(k)}`;
const swap: SafeAccountCall = { fn: "swapOwner", prev: SAFE_SENTINEL, oldOwner: K1, newOwner: K2 };

function tail(hex: string): string {
  const len = hex.length / 2;
  return w(len) + hex.padEnd(Math.ceil(len / 32) * 64, "0");
}
const exec = (to: string, data: string, op: number, value = 0) => `0x${sel("executeUserOp(address,uint256,bytes,uint8)")}${aw(to)}${w(value)}${w(0x80)}${w(op)}${tail(data)}`;
const rec = (to: string, data: string, op = 0, value = 0) => `${op.toString(16).padStart(2, "0")}${to.slice(2)}${w(value)}${w(data.length / 2)}${data}`;
const batch = (records: string[]) => `${sel("multiSend(bytes)")}${w(0x20)}${tail(records.join(""))}`;
const addData = (k: string) => `${sel("addOwnerWithThreshold(address,uint256)")}${aw(k)}${w(1)}`;
const ringData = (p: number, n: number) => `${sel("setRing(bytes32,bytes32)")}${ref(p)}${ref(n)}`;

test("selectors are the ones the contracts declare", () => {
  assert.equal(EXECUTE_USER_OP_SELECTOR, `0x${sel("executeUserOp(address,uint256,bytes,uint8)")}`);
  // The decoder's switch: each inner function must round-trip through its own selector.
  for (const c of [add, remove(SAFE_SENTINEL, K1), swap, ring]) {
    const bytes = encodeSafeAccountCall(ACCOUNT, [c], PINS);
    assert.deepEqual(decodeSafeAccountCall(ACCOUNT, bytes, PINS), [c]);
  }
  // The key rides only with the ring.
  assert.deepEqual(decodeSafeAccountCall(ACCOUNT, encodeSafeAccountCall(ACCOUNT, [org, ring], PINS), PINS), [org, ring]);
});

test("one call is a plain CALL to its fixed target", () => {
  assert.equal(encodeSafeAccountCall(ACCOUNT, [add], PINS), exec(ACCOUNT, addData(K2), 0));
  assert.equal(encodeSafeAccountCall(ACCOUNT, [ring], PINS), exec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7), 0));
});

/** [key call with `data`, ring] as the one batch the encoder writes, `to` the key call's target. */
const keyBatch = (data: string, to = LEDGER) => exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(to, data), rec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7))]), 1);

test("ledger v3's account key: setAccountKey(address) to the ledger pin, one fixed-size call, never v2's per-event move", () => {
  // The v3 selector (contracts PR #56) and v2's, which a Base account must never send.
  assert.equal(sel("setAccountKey(address)"), "ad7d8c21");
  assert.equal(sel("setOrganiserKey(bytes32[],address)"), "92c9fb44");
  assert.equal(encodeSafeAccountCall(ACCOUNT, [org, ring], PINS), keyBatch(accountKeyData(ORG_KEY)));
  const v2 = `${sel("setOrganiserKey(bytes32[],address)")}${w(0x40)}${aw(ORG_KEY)}${w(1)}${ref(1)}`;
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, keyBatch(v2), PINS), SafeCallRefused, "v2's per-event move");
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, exec(LEDGER, v2, 0), PINS), SafeCallRefused, "v2 alone");
  // Exactly 4 + 32 bytes: a trailing word (a list smuggled after the key) re-encodes differently.
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, keyBatch(`${accountKeyData(ORG_KEY)}${w(1)}`), PINS), SafeCallRefused, "trailing bytes");
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, keyBatch(accountKeyData(ORG_KEY).slice(0, -2)), PINS), SafeCallRefused, "short");
  // To the ledger pin only.
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, keyBatch(accountKeyData(ORG_KEY), KEY_RING_ANCHOR_ADDRESS), PINS), SafeCallRefused, "to the ring");
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, keyBatch(accountKeyData(ORG_KEY), ACCOUNT), PINS), SafeCallRefused, "to the account");
  // Never alone: the ring's compare-and-swap is what keeps a key change from landing on a stale view.
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [org], PINS), SafeCallRefused, "alone");
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, exec(LEDGER, accountKeyData(ORG_KEY), 0), PINS), SafeCallRefused, "alone, decoded");
});

test("with a ledger pinned, a removal that moves the ring must move the key; without one it moves the ring alone", () => {
  const rotation: SafeAccountCall[] = [remove(SAFE_SENTINEL, K1), ring];
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, rotation, PINS), /must move the organiser key/);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [remove(SAFE_SENTINEL, K1), remove(SAFE_SENTINEL, K2), ring], PINS), /must move the organiser key/);
  const noLedger = { ...PINS, ledger2: null };
  const bytes = encodeSafeAccountCall(ACCOUNT, rotation, noLedger);
  assert.deepEqual(decodeSafeAccountCall(ACCOUNT, bytes, noLedger), rotation);
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, bytes, PINS), SafeCallRefused, "the same bytes once a ledger is pinned");
  // Removals alone, and ring moves with no removal, are not rotations of this op.
  assert.doesNotThrow(() => encodeSafeAccountCall(ACCOUNT, [remove(SAFE_SENTINEL, K1)], PINS));
  assert.doesNotThrow(() => encodeSafeAccountCall(ACCOUNT, [ring], PINS));
  assert.doesNotThrow(() => encodeSafeAccountCall(ACCOUNT, [add, ring], PINS));
});

test("two key calls only to record the outgoing key first: never the same key twice, never a removed owner", () => {
  assert.deepEqual(decodeSafeAccountCall(ACCOUNT, encodeSafeAccountCall(ACCOUNT, [org, org2, ring], PINS), PINS), [org, org2, ring]);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [org, org, ring], PINS), /same organiser key twice/);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [remove(SAFE_SENTINEL, K1), org, org, ring], PINS), /same organiser key twice/);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [org, org2, { ...org, key: a(0x46) }, ring], PINS), SafeCallRefused, "three");
  const removedKey: SafeAccountCall = { fn: "setAccountKey", key: K1 };
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [remove(SAFE_SENTINEL, K1), removedKey, ring], PINS), /the op removes as an owner/);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [remove(SAFE_SENTINEL, K1), org, removedKey, ring], PINS), /the op removes as an owner/);
});

test("two or more are ONE delegatecall to MultiSendCallOnly, every record a value-0 CALL", () => {
  const got = encodeSafeAccountCall(ACCOUNT, [add, ring], PINS);
  assert.equal(got, exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(ACCOUNT, addData(K2)), rec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7))]), 1));
});

test("every shape WoCo builds round-trips byte for byte", () => {
  const shapes: SafeAccountCall[][] = [
    [add],
    [add, ring],
    [swap],
    [remove(SAFE_SENTINEL, K1)],
    [remove(SAFE_SENTINEL, K1), remove(SAFE_SENTINEL, K2)],
    [remove(K1, K2), org, ring],
    [remove(K1, K2), remove(SAFE_SENTINEL, K3), org, org2, ring],
    [ring],
    [org, ring],
    [org, org2, ring],
  ];
  for (const s of shapes) {
    const bytes = encodeSafeAccountCall(ACCOUNT, s, PINS);
    assert.deepEqual(decodeSafeAccountCall(ACCOUNT, bytes, PINS), s, s.map((c) => c.fn).join(","));
    assert.deepEqual(decodeSafeAccountCall(ACCOUNT, bytes.toUpperCase().replace("0X", "0x"), PINS), s, "case-insensitive input");
  }
});

test("sequences outside the grammar are never built", () => {
  const bad: SafeAccountCall[][] = [
    [],
    [ring, add],
    [ring, remove(SAFE_SENTINEL, K1)],
    [ring, org, remove(SAFE_SENTINEL, K1)],
    [add, add],
    [add, remove(SAFE_SENTINEL, K1)],
    [swap, ring],
    [ring, ring],
    [ring, org],
    [org],
    [org, org2],
    [org, org2, { ...org, key: a(0x46) } as SafeAccountCall, ring],
    [remove(SAFE_SENTINEL, K1), org],
    [org, remove(SAFE_SENTINEL, K1)],
    [org, remove(SAFE_SENTINEL, K1), ring],
    [add, org, ring],
    [swap, org, ring],
    [remove(SAFE_SENTINEL, K1), ring, remove(SAFE_SENTINEL, K2)],
    [remove(SAFE_SENTINEL, K1), remove(SAFE_SENTINEL, K1)],
    [{ fn: "changeThreshold", threshold: 2 } as unknown as SafeAccountCall],
  ];
  for (const s of bad) assert.throws(() => encodeSafeAccountCall(ACCOUNT, s, PINS), SafeCallRefused, s.map((c) => c.fn).join(","));
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [], PINS), /nothing to do/, "refused before the grammar is asked");
});

test("decoder refusals: everything outside the one encoding", () => {
  const ok = encodeSafeAccountCall(ACCOUNT, [add, ring], PINS);
  const refuse = (bytes: string, why: string) => assert.throws(() => decodeSafeAccountCall(ACCOUNT, bytes, PINS), SafeCallRefused, why);

  refuse(`0x${sel("executeUserOpWithErrorString(address,uint256,bytes,uint8)")}${ok.slice(10)}`, "executeUserOpWithErrorString");
  refuse(`0xdeadbeef${ok.slice(10)}`, "another selector");
  refuse(exec(ACCOUNT, addData(K2), 0, 1), "value > 0 on the op");
  refuse(exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(ACCOUNT, addData(K2), 1), rec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7))]), 1), "inner delegatecall");
  // These two are also caught by re-encoding; each guard must refuse on its own too.
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(ACCOUNT, addData(K2), 1), rec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7))]), 1), PINS), /must be a CALL/);
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(ACCOUNT, addData(K2))]), 1), PINS), /two calls or more/);
  refuse(exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(ACCOUNT, addData(K2), 0, 1), rec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7))]), 1), "inner value");
  refuse(exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([]), 1), "empty batch");
  refuse(exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(ACCOUNT, addData(K2))]), 1), "one-record batch");
  refuse(exec(ACCOUNT, batch([rec(ACCOUNT, addData(K2)), rec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7))]), 1), "delegatecall to anything but MultiSendCallOnly");
  refuse(exec(MULTI_SEND_CALL_ONLY_ADDRESS, batch([rec(ACCOUNT, addData(K2)), rec(KEY_RING_ANCHOR_ADDRESS, ringData(0, 7))]), 0), "a batch sent as CALL");
  refuse(exec(ACCOUNT, addData(K2), 2), "operation 2");
  refuse(`${ok}00`, "a trailing byte");
  refuse(`${ok}${w(0)}`, "a trailing word");
  refuse(ok.slice(0, -64), "short");
  refuse(exec(KEY_RING_ANCHOR_ADDRESS, addData(K2), 0), "an owner call to the ring");
  refuse(exec(ACCOUNT, ringData(0, 7), 0), "a ring call to the account");
  refuse(exec(a(0xbad), ringData(0, 7), 0), "an unpinned target");
  refuse(exec(ACCOUNT, `${addData(K2)}00`, 0), "a trailing byte inside the inner call");
  refuse(exec(ACCOUNT, `${sel("addOwnerWithThreshold(address,uint256)")}${aw(K2)}${w(2)}`, 0), "threshold 2");
  refuse(exec(ACCOUNT, `${sel("changeThreshold(uint256)")}${w(1)}`, 0), "changeThreshold");
  refuse(exec(ACCOUNT, `${sel("enableModule(address)")}${aw(K2)}`, 0), "enableModule");
  refuse(exec(ACCOUNT, `${sel("setFallbackHandler(address)")}${aw(K2)}`, 0), "setFallbackHandler");
  refuse(exec(ACCOUNT, `${sel("setGuard(address)")}${aw(K2)}`, 0), "setGuard");
  // Dirty high bytes in an address word: same parse, different bytes, refused by re-encoding.
  refuse(exec(ACCOUNT, `${sel("addOwnerWithThreshold(address,uint256)")}ff${aw(K2).slice(2)}${w(1)}`, 0), "dirty address padding");
  // Another offset for the inner bytes, same content.
  refuse(`0x${sel("executeUserOp(address,uint256,bytes,uint8)")}${aw(ACCOUNT)}${w(0)}${w(0xa0)}${w(0)}${w(0)}${tail(addData(K2))}`, "another offset");
  // Non-zero padding after the inner bytes.
  refuse(`${exec(ACCOUNT, addData(K2), 0).slice(0, -2)}01`, "dirty tail padding");
  refuse("0x", "empty");
  refuse("not hex", "not hex");
  refuse("0x0", "odd length");
  // ledger2 absent: no organiser call at all.
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, encodeSafeAccountCall(ACCOUNT, [org, ring], PINS), { ...PINS, ledger2: null }), SafeCallRefused);
  // Another account's bytes do not decode as this account's.
  assert.throws(() => decodeSafeAccountCall(a(0xacc02), ok, PINS), SafeCallRefused);
});

test("new-owner refusals: every pinned address, the account, zero and the sentinel", () => {
  const refused = [
    SAFE_4337_MODULE_ADDRESS,
    SAFE_L2_SINGLETON_ADDRESS,
    SAFE_PROXY_FACTORY_ADDRESS,
    SAFE_MODULE_SETUP_ADDRESS,
    MULTI_SEND_CALL_ONLY_ADDRESS,
    ENTRY_POINT_V07_ADDRESS,
    "0xfd0732dc9e303f09fcef3a7388ad10a83459ec99",
    MULTICALL3_ADDRESS,
    KEY_RING_ANCHOR_ADDRESS,
    LEDGER,
    ACCOUNT,
    a(0),
    SAFE_SENTINEL,
  ];
  for (const owner of refused) {
    assert.notEqual(newOwnerRefusal(ACCOUNT, owner, PINS), null, owner);
    assert.notEqual(newOwnerRefusal(ACCOUNT, owner.toUpperCase().replace("0X", "0x"), PINS), null, `${owner} upper`);
    assert.throws(() => encodeSafeAccountCall(ACCOUNT, [{ fn: "addOwner", owner }], PINS), SafeCallRefused, `add ${owner}`);
    assert.throws(() => encodeSafeAccountCall(ACCOUNT, [{ ...swap, newOwner: owner } as SafeAccountCall], PINS), SafeCallRefused, `swap ${owner}`);
  }
  assert.equal(newOwnerRefusal(ACCOUNT, K2, PINS), null);
  // The decoder refuses them too, from bytes the encoder never wrote.
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, exec(ACCOUNT, addData(SAFE_4337_MODULE_ADDRESS), 0), PINS), SafeCallRefused);
});

test("removals: no zero or sentinel owner, no zero prev, prev != owner", () => {
  for (const c of [remove(SAFE_SENTINEL, a(0)), remove(SAFE_SENTINEL, SAFE_SENTINEL), remove(a(0), K1), remove(K1, K1)]) {
    assert.throws(() => encodeSafeAccountCall(ACCOUNT, [c], PINS), SafeCallRefused);
  }
});

test("swaps: no zero or sentinel old owner, no zero prev, prev != old, old != new", () => {
  const s = (prev: string, oldOwner: string, newOwner: string): SafeAccountCall => ({ fn: "swapOwner", prev, oldOwner, newOwner });
  for (const [c, why] of [
    [s(SAFE_SENTINEL, a(0), K2), "old zero"],
    [s(SAFE_SENTINEL, SAFE_SENTINEL, K2), "old sentinel"],
    [s(a(0), K1, K2), "prev zero"],
    [s(K1, K1, K2), "prev == old"],
    [s(SAFE_SENTINEL, K1, K1), "old == new"],
  ] as const) {
    assert.throws(() => encodeSafeAccountCall(ACCOUNT, [c], PINS), /not a swap Safe could make/, why);
  }
  assert.doesNotThrow(() => encodeSafeAccountCall(ACCOUNT, [swap], PINS));
});

test("ring calls: never to zero, never to itself; account keys: a plain key on the pinned ledger only", () => {
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [{ fn: "setRing", prev: b32(1), next: b32(0) }], PINS), SafeCallRefused);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [{ fn: "setRing", prev: b32(1), next: b32(1) }], PINS), SafeCallRefused);
  // The ledger refuses zero (an account never falls back to old registration keys); the account
  // itself, the sentinel and every pinned contract are never an organiser key WoCo sets.
  for (const key of [a(0), ACCOUNT, SAFE_SENTINEL, LEDGER, KEY_RING_ANCHOR_ADDRESS, SAFE_4337_MODULE_ADDRESS, MULTICALL3_ADDRESS]) {
    assert.throws(() => encodeSafeAccountCall(ACCOUNT, [{ ...org, key } as SafeAccountCall, ring], PINS), /not an organiser key/, key);
    assert.throws(() => decodeSafeAccountCall(ACCOUNT, keyBatch(accountKeyData(key)), PINS), SafeCallRefused, `decode ${key}`);
  }
  assert.doesNotThrow(() => decodeSafeAccountCall(ACCOUNT, keyBatch(accountKeyData(ORG_KEY)), PINS), "the batch builder itself is right");
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [{ ...org, key: "0x1234" } as SafeAccountCall, ring], PINS), /not an address/);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [org, ring], { ...PINS, ledger2: null }), /no ledger on this chain/);
  // The live ledger pin: test/ledger-traits.test.ts.
  assert.equal(SAFE_CALL_PINS.keyRing, KEY_RING_ANCHOR_ADDRESS);
});

test("prev comes from LIST order, simulated through the batch (rule 1)", () => {
  // Safe inserts an added owner at the head, so this list is NOT sorted.
  const list = [K3, K1, K2];
  assert.deepEqual(planRemoveOwners(list, [K3]), [remove(SAFE_SENTINEL, K3)], "head");
  assert.deepEqual(planRemoveOwners(list, [K1]), [remove(K3, K1)], "middle");
  assert.deepEqual(planRemoveOwners(list, [K2]), [remove(K1, K2)], "tail");
  assert.deepEqual(planRemoveOwners(list, [K1, K2]), [remove(K3, K1), remove(K3, K2)], "two adjacent: the second's prev moves");
  assert.deepEqual(planRemoveOwners(list, [K3, K1]), [remove(SAFE_SENTINEL, K3), remove(SAFE_SENTINEL, K1)], "head twice");
  assert.throws(() => planRemoveOwners(list, [K1, K2, K3]), { message: LAST_OWNER_MESSAGE });
  assert.throws(() => planRemoveOwners([K1], [K1]), { message: LAST_OWNER_MESSAGE });
  assert.throws(() => planRemoveOwners(list, [a(9)]), SafeCallRefused, "not an owner");
  assert.throws(() => planRemoveOwners(list, []), SafeCallRefused);
  assert.throws(() => planRemoveOwners(list, [K1, K1]), SafeCallRefused);
});

test("planned removals carry the move then the ring, last", () => {
  const ringMove = { prev: ref(5), next: ref(6) };
  const move = { ledger: LEDGER, key: ORG_KEY.toUpperCase().replace("0X", "0x") };
  const calls = planRemoveOwners([K1, K2], [K2], { ring: ringMove, move, pins: PINS });
  assert.deepEqual(calls.map((c) => c.fn), ["removeOwner", "setAccountKey", "setRing"]);
  assert.deepEqual(calls[1], { fn: "setAccountKey", key: ORG_KEY }, "the key, lowercased");
  assert.deepEqual(calls[2], { fn: "setRing", prev: b32(5), next: b32(6) });
  assert.throws(() => planRemoveOwners([K1, K2], [K2], { move, pins: PINS }), SafeCallRefused, "a move rides only with the ring");
  assert.throws(() => planRemoveOwners([K1, K2], [K2], { ring: ringMove, move: { ...move, ledger: a(0xbad) }, pins: PINS }), SafeCallRefused);
  assert.deepEqual(planRing({ prev: null, next: ref(6) }), [{ fn: "setRing", prev: b32(0), next: b32(6) }], "first ring: prev zero");
  assert.deepEqual(planRing(ringMove, move, PINS, [K1]).map((c) => c.fn), ["setAccountKey", "setRing"]);
  assert.throws(() => planRing(ringMove, move, PINS), /against the owner list/, "a key needs the owner list");
  assert.throws(() => planRing(ringMove, { ...move, ledger: a(0xbad) }, PINS, [K1]), SafeCallRefused, "another ledger");
  assert.throws(() => planRing(ringMove, move, { ...PINS, ledger2: null }, [K1]), SafeCallRefused, "no ledger on the chain");
  assert.throws(() => planRemoveOwners([K1, K2], [K2], { ring: ringMove, move, pins: { ...PINS, ledger2: null } }), SafeCallRefused);
});

test("the first rotation records the outgoing key, then sets the new one; a key is never a passkey on the account", () => {
  const ringMove = { prev: ref(5), next: ref(6) };
  const move = { ledger: LEDGER, key: ORG_KEY, recordFirst: ORG_KEY2.toUpperCase().replace("0X", "0x") };
  const calls = planRemoveOwners([K1, K2], [K2], { ring: ringMove, move, pins: PINS });
  assert.deepEqual(calls.slice(1), [{ fn: "setAccountKey", key: ORG_KEY2 }, { fn: "setAccountKey", key: ORG_KEY }, { fn: "setRing", prev: b32(5), next: b32(6) }]);
  assert.deepEqual(decodeSafeAccountCall(ACCOUNT, encodeSafeAccountCall(ACCOUNT, calls, PINS), PINS), calls);
  assert.deepEqual(planRing(ringMove, move, PINS, [K1]).map((c) => c.fn), ["setAccountKey", "setAccountKey", "setRing"]);
  // A current owner (staying or going) is never the key, in either position.
  for (const key of [K1, K2]) {
    assert.throws(() => planRemoveOwners([K1, K2], [K2], { ring: ringMove, move: { ledger: LEDGER, key }, pins: PINS }), /a passkey on the account/, key);
    assert.throws(() => planRemoveOwners([K1, K2], [K2], { ring: ringMove, move: { ...move, recordFirst: key }, pins: PINS }), /a passkey on the account/, `first ${key}`);
    assert.throws(() => planRing(ringMove, { ledger: LEDGER, key }, PINS, [K1, K2]), /a passkey on the account/, `ring ${key}`);
  }
  // The same key twice is the encoder's refusal.
  const same = planRing(ringMove, { ledger: LEDGER, key: ORG_KEY, recordFirst: ORG_KEY }, PINS, [K1]);
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, same, PINS), /same organiser key twice/);
});

test("adds: not twice, not past the limit; swaps only the only owner", () => {
  assert.deepEqual(planAddOwner([K1], K2), [{ fn: "addOwner", owner: K2 }]);
  assert.deepEqual(planAddOwner([K1], K2, { prev: null, next: ref(1) }).map((c) => c.fn), ["addOwner", "setRing"]);
  assert.throws(() => planAddOwner([K1, K2], K2), SafeCallRefused);
  assert.equal(MAX_CO_OWNERS, 10, "WoCo's limit for every add but a recovery's");
  assert.equal(MAX_RECOVERY_OWNERS, 12, "two spare for getting back in (owner 12-30); the ring format caps members at the same number");
  const full = Array.from({ length: 12 }, (_, i) => a(0x100 + i));
  assert.throws(() => planAddOwner(full, K1), { name: "SafeCallRefused", message: TOO_MANY_OWNERS_MESSAGE });
  // The sponsor re-plans every add with this function: the last slots must pass here, for a recovery.
  assert.doesNotThrow(() => planAddOwner(full.slice(1), K1));
  assert.equal(MAX_ORDINARY_OWNERS, MAX_CO_OWNERS - 1, "an ordinary add leaves room for a code to be replaced");
  for (const m of [TOO_MANY_OWNERS_MESSAGE, LAST_OWNER_MESSAGE]) assert.doesNotMatch(m, /only passkey|\d/, "an owner is a way in, not always a passkey");
  assert.deepEqual(planSwapOwner([K1], K1, K2), [swap]);
  assert.throws(() => planSwapOwner([K1, K3], K1, K2), SafeCallRefused, "a third owner");
  assert.throws(() => planSwapOwner([K2], K1, K2), SafeCallRefused, "already swapped");
});
