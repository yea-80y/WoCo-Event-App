/**
 * What each version of the events contract does (`src/ticket/ledger-traits.ts`), and the
 * deployments and call pins that name one. The values are the contracts': version 2 is
 * WoCo-Contracts abf5fb5, version 3 is 39271ff.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LEDGER_TRAITS,
  LEDGER_VERSIONS,
  MAX_REGISTRATION_END_SECS,
  isLedgerVersion,
  isSignedLedger,
  isTicketLedger,
  ledgerSigning,
  ledgerTraits,
} from "../src/ticket/ledger-traits.js";
import { LEDGER2_DEPLOYMENTS, ticketLedger2Address, ticketLedger2Deployment, ticketLedgerAddressOf } from "../src/ticket/ledger2.js";
import {
  SAFE_CALL_PINS,
  SAFE_SENTINEL,
  SafeCallRefused,
  decodeSafeAccountCall,
  encodeSafeAccountCall,
  newOwnerRefusal,
  type SafeAccountCall,
} from "../src/safe/calls.js";
import { SAFE_ACCOUNT_CHAIN_ID } from "../src/safe/stack.js";

const V3 = "0x8f5794fe12067930d7de07da5d0e71d5d98d30b8";

test("the versions, and what counts as a ledger or a signed one", () => {
  assert.deepEqual([...LEDGER_VERSIONS], ["v1", "v2", "ledger", "ledger2", "ledger3"]);
  assert.deepEqual(LEDGER_VERSIONS.filter(isTicketLedger), ["ledger", "ledger2", "ledger3"]);
  assert.deepEqual(LEDGER_VERSIONS.filter(isSignedLedger), ["ledger2", "ledger3"]);
  for (const v of ["ledger4", "", "constructor", "__proto__", null, undefined, 2, {}]) {
    assert.equal(isLedgerVersion(v), false, String(v));
    assert.equal(isTicketLedger(v), false, String(v));
    assert.equal(isSignedLedger(v), false, String(v));
  }
});

test("a signed ledger has an organiser key and terms that move; nothing else does", () => {
  for (const v of LEDGER_VERSIONS) {
    const t = ledgerTraits(v);
    const signed = isSignedLedger(v);
    assert.equal(t.organiserKey !== "none", signed, v);
    assert.equal(t.termsMove, signed, v);
    assert.equal(t.seats, signed, v);
    assert.equal(t.bearerMints, signed, v);
    if (signed) assert.ok(t.ledger, v);
  }
});

test("what version 3 changed, value by value", () => {
  const [two, three] = [LEDGER_TRAITS.ledger2, LEDGER_TRAITS.ledger3];
  assert.deepEqual(ledgerSigning("ledger2"), { domainVersion: "2", maxWindowSecs: 172_800 });
  assert.deepEqual(ledgerSigning("ledger3"), { domainVersion: "3", maxWindowSecs: 21_600 });
  assert.deepEqual([two.organiserKey, three.organiserKey], ["per-event", "per-account"]);
  assert.deepEqual([two.replacedBy, three.replacedBy], ["sponsor", "organiser"]);
  assert.deepEqual([two.organiserCancelsAfterEnd, three.organiserCancelsAfterEnd], [true, false]);
  assert.deepEqual([two.mintTakesFingerprint, three.mintTakesFingerprint], [false, true]);
  assert.deepEqual([two.registrationEnd, three.registrationEnd], ["raised", "refused"]);
  assert.equal(MAX_REGISTRATION_END_SECS, 63_072_000, "the contract's MAX_SALES_EXTENSION, 730 days");
});

test("a version whose mint takes the fingerprint never has receipts issued beside it", () => {
  for (const v of LEDGER_VERSIONS) {
    const t = ledgerTraits(v);
    assert.ok(!(t.mintTakesFingerprint && t.receiptsBesideMint), v);
  }
});

test("the deployments name their version, and an address answers for its own version only", () => {
  assert.deepEqual(LEDGER2_DEPLOYMENTS[42161], { address: "0x5cd8394ef7a4e50403ff72d6addd4582332a6050", deployBlock: 520_749_813, version: "ledger2" });
  assert.deepEqual(LEDGER2_DEPLOYMENTS[8453], { address: V3, deployBlock: 67_082_295, version: "ledger3" });
  for (const [id, d] of Object.entries(LEDGER2_DEPLOYMENTS)) {
    assert.match(d.address, /^0x[0-9a-f]{40}$/, "lowercase");
    assert.equal(ticketLedger2Address(Number(id)), d.address);
    assert.equal(ticketLedger2Deployment(Number(id)), d);
    for (const v of ["ledger2", "ledger3"] as const) assert.equal(ticketLedgerAddressOf(v, Number(id)), v === d.version ? d.address : null, `${id} ${v}`);
  }
  assert.equal(ticketLedger2Address(1), null);
  assert.equal(ticketLedgerAddressOf("ledger3", 1), null);
});

// ── The Safe's live pin ─────────────────────────────────────────────────────

const ACCOUNT = "0x00000000000000000000000000000000000acc01";
const key = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const remove: SafeAccountCall = { fn: "removeOwner", prev: SAFE_SENTINEL, owner: key(0x11) };
const ring: SafeAccountCall = { fn: "setRing", prev: word(0), next: word(7) };
const move: SafeAccountCall = { fn: "setAccountKey", key: key(0x44) };

test("the live pin is ledger v3 on the accounts' chain", () => {
  assert.equal(SAFE_CALL_PINS.ledger2, V3);
  assert.equal(SAFE_CALL_PINS.ledger2, ticketLedgerAddressOf("ledger3", SAFE_ACCOUNT_CHAIN_ID));
  assert.ok(newOwnerRefusal(ACCOUNT, V3), "the ledger is never an owner");
});

test("with the live pins, a removal that moves the ring must move the organiser key too, on v3", () => {
  assert.throws(() => encodeSafeAccountCall(ACCOUNT, [remove, ring]), /must move the organiser key/);
  const bytes = encodeSafeAccountCall(ACCOUNT, [remove, move, ring]);
  assert.deepEqual(decodeSafeAccountCall(ACCOUNT, bytes), [remove, move, ring]);
  // The key call's target, as its MultiSend record writes it: CALL, address, value 0, 36 bytes, selector.
  const record = `00${V3.slice(2)}${"0".repeat(64)}${(36).toString(16).padStart(64, "0")}ad7d8c21`;
  assert.ok(bytes.includes(record), "setAccountKey goes to ledger v3");
  assert.throws(() => decodeSafeAccountCall(ACCOUNT, bytes.replace(V3.slice(2), "5cd8394ef7a4e50403ff72d6addd4582332a6050")), SafeCallRefused, "version 2's address");
});
