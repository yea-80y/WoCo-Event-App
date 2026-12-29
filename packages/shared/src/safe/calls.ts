/**
 * Every call a WoCo account op may carry, as bytes, and the ONE decoder that maps bytes back
 * (Base + Safe move, Phase 3; Fable consult rules 4, 5, 18).
 *
 * WHAT AN OP CAN DO. `callData` is always `executeUserOp(to, 0, data, operation)` on the
 * Safe4337Module (executeUserOpWithErrorString never: one shape for the policy). The inner calls
 * are exactly these, each with its target fixed by the function, never by a caller:
 *   - on the account itself: `addOwnerWithThreshold(k, 1)`, `removeOwner(prev, k, 1)`,
 *     `swapOwner(prev, old, new)` - the threshold argument is the literal 1;
 *   - on the pinned key-ring anchor: `setRing(prev, next)`;
 *   - on the pinned ledger (ledger2 v3): `setAccountKey(key)`, the organiser key of every event
 *     naming the account, past and future, in one fixed-size call.
 * One call goes as a plain CALL. Two or more go as ONE delegatecall to the pinned
 * MultiSendCallOnly, every inner record a CALL with value 0. Nothing else: no threshold, module,
 * handler, guard or singleton change, no execTransaction, no value, no other target.
 *
 * WHICH SEQUENCES. Only the shapes the client builds:
 *   [add] | [add, ring] | [swap] | [remove+] | [remove+, key{1,2}, ring] | [key{0,2}, ring]
 *   | [remove+, ring] (no ledger pinned only)
 * The ring rides LAST, so a stale ring (another device moved it) reverts the whole batch, and the
 * organiser key never travels without it: the ring's compare-and-swap is the key's freshness
 * check (Fable 5b4 Q3). A ring move with removals is a rotation (a new account secret, so a new
 * organiser key): once a ledger is pinned it must carry the key, or the removed passkey could
 * still derive the key every event follows. Two key calls = the first rotation recording the
 * outgoing key before the new one, so it can never be set again (ledger v3 `KeyAlreadyUsed`).
 *
 * THE DECODER IS THE ALLOWLIST. It parses the bytes, re-encodes what it found with the same
 * builder, and refuses unless the result is byte-identical (`encode(decode(b)) == b`). Every
 * rule above therefore lives in one place, the encoder, and nothing the encoder would not write
 * (dirty padding, trailing bytes, another offset, an empty or one-record batch, an inner
 * delegatecall, another target) can pass. The signer runs it on the final bytes before signing;
 * the Phase 4 sponsorship policy runs the same function on what it is asked to pay for.
 *
 * NEW OWNERS (rule 5): never a pinned stack address (the 4337 module above all: it is the
 * `msg.sender` of `checkSignatures` in `validateUserOp` and ERC-1271, so as an owner it would pass
 * Safe's v=1 "the caller is an owner" rule for ANY signature), the account itself, the key-ring
 * anchor, ledger2, zero or Safe's sentinel. An ORGANISER KEY obeys the same list, and is never an
 * owner the same op removes, nor the same key twice in one op (the planners also refuse any
 * current owner, which they can see).
 *
 * Pure and dependency-free (no viem), like the rest of `safe/`: the sign-in window will compute
 * the same bytes itself. Golden bytes against viem: `apps/web/test/safe-viem-parity.test.ts`.
 */

import { KEY_RING_ANCHOR_ADDRESS, ringRefToAnchor } from "../keyring/anchor.js";
import { MULTICALL3_ADDRESS } from "../chain/multicall.js";
import { ticketLedgerAddressOf } from "../ticket/ledger2.js";
import {
  ENTRY_POINT_V07_ADDRESS,
  MAX_CO_OWNERS,
  MULTI_SEND_CALL_ONLY_ADDRESS,
  SAFE_4337_MODULE_ADDRESS,
  SAFE_ACCOUNT_CHAIN_ID,
  SAFE_L2_SINGLETON_ADDRESS,
  SAFE_MODULE_SETUP_ADDRESS,
  SAFE_PROXY_FACTORY_ADDRESS,
} from "./stack.js";

/** Safe's owner (and module) linked-list sentinel: the `prev` of the list's head. */
export const SAFE_SENTINEL = "0x0000000000000000000000000000000000000001";
const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_WORD = `0x${"0".repeat(64)}`;

/** CompatibilityFallbackHandler 1.4.1, pinned in Phase 0. Not used by WoCo accounts (the module is their handler); refused as an owner. */
const SAFE_COMPATIBILITY_FALLBACK_HANDLER = "0xfd0732dc9e303f09fcef3a7388ad10a83459ec99";

export const EXECUTE_USER_OP_SELECTOR = "0x7bb37428";
/** The module's other entry point. Never built and refused by the decoder. */
export const EXECUTE_USER_OP_WITH_ERROR_STRING_SELECTOR = "0x541d63c8";
const SEL = {
  multiSend: "8d80ff0a",
  addOwnerWithThreshold: "0d582f13",
  removeOwner: "f8dc5dd9",
  swapOwner: "e318b52b",
  setRing: "a860c73a",
  setAccountKey: "ad7d8c21",
} as const;

/** The contracts an inner call may target besides the account. */
export interface SafeCallPins {
  /** WoCoKeyRing on Base. */
  readonly keyRing: string;
  /**
   * The ticket ledger on Base (ledger2 v3, one organiser key per account); null while there is
   * none: every key call is then refused and a rotation moves the ring alone.
   */
  readonly ledger2: string | null;
}

/**
 * The pins every live caller uses. A test harness (a fork) passes its own. Version 3 by name:
 * `setAccountKey` exists on no other, and null here is not a safe answer once accounts are on
 * Base - a rotation would move the ring alone, and the removed passkey keep every event.
 */
export const SAFE_CALL_PINS: SafeCallPins = Object.freeze({
  keyRing: KEY_RING_ANCHOR_ADDRESS,
  ledger2: ticketLedgerAddressOf("ledger3", SAFE_ACCOUNT_CHAIN_ID),
});

/** One inner call. Addresses lowercase 0x-hex; ring values bytes32 0x-hex (zero = no ring yet). */
export type SafeAccountCall =
  | { fn: "addOwner"; owner: string }
  | { fn: "removeOwner"; prev: string; owner: string }
  | { fn: "swapOwner"; prev: string; oldOwner: string; newOwner: string }
  | { fn: "setRing"; prev: string; next: string }
  | { fn: "setAccountKey"; key: string };

/** Bytes WoCo would never build, or a call it would never make. */
export class SafeCallRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeCallRefused";
  }
}

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/;

function address(v: unknown, what: string): string {
  const a = typeof v === "string" ? v.toLowerCase() : "";
  if (!ADDRESS_RE.test(a)) throw new SafeCallRefused(`safe call: ${what} is not an address`);
  return a;
}

function bytes32(v: unknown, what: string): string {
  const b = typeof v === "string" ? v.toLowerCase() : "";
  if (!BYTES32_RE.test(b)) throw new SafeCallRefused(`safe call: ${what} is not 32 bytes`);
  return b;
}

const PINNED_STACK: readonly string[] = [
  SAFE_L2_SINGLETON_ADDRESS,
  SAFE_PROXY_FACTORY_ADDRESS,
  SAFE_4337_MODULE_ADDRESS,
  SAFE_MODULE_SETUP_ADDRESS,
  MULTI_SEND_CALL_ONLY_ADDRESS,
  ENTRY_POINT_V07_ADDRESS.toLowerCase(),
  SAFE_COMPATIBILITY_FALLBACK_HANDLER,
  MULTICALL3_ADDRESS,
];

/** Why `owner` may not become an owner of `account` (rule 5), or null when it may. */
export function newOwnerRefusal(account: string, owner: string, pins: SafeCallPins = SAFE_CALL_PINS): string | null {
  const o = owner.toLowerCase();
  if (!ADDRESS_RE.test(o)) return "not an address";
  if (o === ZERO || o === SAFE_SENTINEL) return "the zero or sentinel address";
  if (o === account.toLowerCase()) return "the account itself";
  if (PINNED_STACK.includes(o)) return "a contract of the account stack";
  if (o === pins.keyRing.toLowerCase() || (pins.ledger2 !== null && o === pins.ledger2.toLowerCase())) return "a contract the account calls";
  return null;
}

// ── Encoding ────────────────────────────────────────────────────────────────

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const addrWord = (a: string) => a.slice(2).padStart(64, "0");
const strip = (h: string) => (h.startsWith("0x") ? h.slice(2) : h);

/** ABI tail for `bytes`: length word + data right-padded to a whole word. */
function bytesTail(hexNo0x: string): string {
  const len = hexNo0x.length / 2;
  return word(len) + hexNo0x.padEnd(Math.ceil(len / 32) * 64, "0");
}

/** The sequence grammar in the header, as one regular expression over the calls' letters. */
const SEQUENCE_RE = /^(?:AR?|S|D+(?:O{0,2}R)?|O{0,2}R)$/;
/** With a ledger pinned, removals that move the ring are a rotation and must move the key too. */
const ROTATION_WITHOUT_KEY_RE = /^D+R$/;
const LETTER = new Map<unknown, string>([
  ["addOwner", "A"],
  ["swapOwner", "S"],
  ["removeOwner", "D"],
  ["setAccountKey", "O"],
  ["setRing", "R"],
]);

/** Normalise and check one call; returns its target and inner calldata (no 0x). */
function innerCall(account: string, call: SafeAccountCall, pins: SafeCallPins): { to: string; data: string; call: SafeAccountCall } {
  switch (call.fn) {
    case "addOwner": {
      const owner = address(call.owner, "the new owner");
      const why = newOwnerRefusal(account, owner, pins);
      if (why) throw new SafeCallRefused(`safe call: refusing ${why} as a new owner`);
      return { to: account, data: SEL.addOwnerWithThreshold + addrWord(owner) + word(1), call: { fn: "addOwner", owner } };
    }
    case "removeOwner": {
      const prev = address(call.prev, "prev");
      const owner = address(call.owner, "the removed owner");
      if (owner === ZERO || owner === SAFE_SENTINEL || prev === ZERO || prev === owner) {
        throw new SafeCallRefused("safe call: not a removal Safe could make");
      }
      return { to: account, data: SEL.removeOwner + addrWord(prev) + addrWord(owner) + word(1), call: { fn: "removeOwner", prev, owner } };
    }
    case "swapOwner": {
      const prev = address(call.prev, "prev");
      const oldOwner = address(call.oldOwner, "the old owner");
      const newOwner = address(call.newOwner, "the new owner");
      const why = newOwnerRefusal(account, newOwner, pins);
      if (why) throw new SafeCallRefused(`safe call: refusing ${why} as a new owner`);
      if (oldOwner === ZERO || oldOwner === SAFE_SENTINEL || prev === ZERO || prev === oldOwner || oldOwner === newOwner) {
        throw new SafeCallRefused("safe call: not a swap Safe could make");
      }
      return {
        to: account,
        data: SEL.swapOwner + addrWord(prev) + addrWord(oldOwner) + addrWord(newOwner),
        call: { fn: "swapOwner", prev, oldOwner, newOwner },
      };
    }
    case "setRing": {
      const prev = bytes32(call.prev, "the ring's prev");
      const next = bytes32(call.next, "the ring");
      // The anchor reverts NoRing on zero; a move to itself is never a change WoCo makes.
      if (next === ZERO_WORD || next === prev) throw new SafeCallRefused("safe call: not a ring move");
      return { to: address(pins.keyRing, "the key-ring pin"), data: SEL.setRing + strip(prev) + strip(next), call: { fn: "setRing", prev, next } };
    }
    case "setAccountKey": {
      if (pins.ledger2 === null) throw new SafeCallRefused("safe call: no ledger on this chain to set an organiser key on");
      const ledger = address(pins.ledger2, "the ledger pin");
      const key = address(call.key, "the organiser key");
      // The ledger refuses zero and itself; the rest are never a key WoCo derives.
      if (newOwnerRefusal(account, key, pins) !== null) throw new SafeCallRefused("safe call: not an organiser key");
      return { to: ledger, data: SEL.setAccountKey + addrWord(key), call: { fn: "setAccountKey", key } };
    }
    default:
      throw new SafeCallRefused("safe call: not a call WoCo makes");
  }
}

function executeUserOp(to: string, dataNo0x: string, operation: 0 | 1): string {
  return `${EXECUTE_USER_OP_SELECTOR}${addrWord(to)}${word(0)}${word(0x80)}${word(operation)}${bytesTail(dataNo0x)}`;
}

/**
 * The op's `callData` for `calls` on `account`: one call as a CALL, more as one MultiSendCallOnly
 * batch. Throws {@link SafeCallRefused} for anything outside the header's rules.
 */
export function encodeSafeAccountCall(account: string, calls: readonly SafeAccountCall[], pins: SafeCallPins = SAFE_CALL_PINS): string {
  const a = address(account, "the account");
  if (!Array.isArray(calls) || calls.length === 0) throw new SafeCallRefused("safe call: nothing to do");
  const letters = calls.map((c) => LETTER.get(c?.fn) ?? "?").join("");
  if (!SEQUENCE_RE.test(letters)) {
    throw new SafeCallRefused("safe call: not a sequence WoCo builds");
  }
  if (pins.ledger2 !== null && ROTATION_WITHOUT_KEY_RE.test(letters)) {
    throw new SafeCallRefused("safe call: a removal that moves the ring must move the organiser key too");
  }
  const inner = calls.map((c) => innerCall(a, c, pins));
  const removed = inner.filter((c) => c.call.fn === "removeOwner").map((c) => (c.call as { owner: string }).owner);
  if (new Set(removed).size !== removed.length) throw new SafeCallRefused("safe call: one removal per owner");
  const keys = inner.filter((c) => c.call.fn === "setAccountKey").map((c) => (c.call as { key: string }).key);
  if (new Set(keys).size !== keys.length) throw new SafeCallRefused("safe call: the same organiser key twice");
  if (keys.some((k) => removed.includes(k))) throw new SafeCallRefused("safe call: an organiser key the op removes as an owner");
  if (inner.length === 1) return executeUserOp(inner[0]!.to, inner[0]!.data, 0);
  const packed = inner.map((c) => `00${strip(c.to)}${word(0)}${word(c.data.length / 2)}${c.data}`).join("");
  return executeUserOp(MULTI_SEND_CALL_ONLY_ADDRESS, `${SEL.multiSend}${word(0x20)}${bytesTail(packed)}`, 1);
}

// ── Decoding ────────────────────────────────────────────────────────────────

/** A cursor over hex (no 0x) that refuses to read past the end. */
class Reader {
  constructor(private readonly hex: string) {}
  get length(): number {
    return this.hex.length / 2;
  }
  bytes(at: number, n: number): string {
    if (at < 0 || n < 0 || at + n > this.length) throw new SafeCallRefused("safe call: the bytes run short");
    return this.hex.slice(at * 2, (at + n) * 2);
  }
  uint(at: number): bigint {
    return BigInt(`0x${this.bytes(at, 32)}`);
  }
  /** A word that must fit a small number (an offset or a length). */
  small(at: number): number {
    const v = this.uint(at);
    if (v > 1_000_000n) throw new SafeCallRefused("safe call: a length or offset is out of range");
    return Number(v);
  }
  addr(at: number): string {
    return `0x${this.bytes(at, 32).slice(24)}`;
  }
}

function decodeInner(account: string, to: string, data: string, pins: SafeCallPins): SafeAccountCall {
  const r = new Reader(data);
  const sel = r.bytes(0, 4);
  let call: SafeAccountCall;
  let target: string | null;
  switch (sel) {
    case SEL.addOwnerWithThreshold:
      call = { fn: "addOwner", owner: r.addr(4) };
      target = account;
      break;
    case SEL.removeOwner:
      call = { fn: "removeOwner", prev: r.addr(4), owner: r.addr(36) };
      target = account;
      break;
    case SEL.swapOwner:
      call = { fn: "swapOwner", prev: r.addr(4), oldOwner: r.addr(36), newOwner: r.addr(68) };
      target = account;
      break;
    case SEL.setRing:
      call = { fn: "setRing", prev: `0x${r.bytes(4, 32)}`, next: `0x${r.bytes(36, 32)}` };
      target = pins.keyRing.toLowerCase();
      break;
    case SEL.setAccountKey:
      call = { fn: "setAccountKey", key: r.addr(4) };
      target = pins.ledger2?.toLowerCase() ?? null;
      break;
    default:
      throw new SafeCallRefused("safe call: not a call WoCo makes");
  }
  if (target === null || to !== target) throw new SafeCallRefused("safe call: a call to the wrong contract");
  return call;
}

/** `multiSend(bytes)` data -> its records; each must be a CALL with value 0. */
function decodeMultiSend(account: string, data: string, pins: SafeCallPins): SafeAccountCall[] {
  const r = new Reader(data);
  if (r.bytes(0, 4) !== SEL.multiSend) throw new SafeCallRefused("safe call: a batch must be multiSend");
  const at = 4 + r.small(4);
  const len = r.small(at);
  const packed = new Reader(r.bytes(at + 32, len));
  const calls: SafeAccountCall[] = [];
  for (let i = 0; i < packed.length; ) {
    if (packed.bytes(i, 1) !== "00") throw new SafeCallRefused("safe call: a batch record must be a CALL");
    const to = `0x${packed.bytes(i + 1, 20)}`;
    if (packed.uint(i + 21) !== 0n) throw new SafeCallRefused("safe call: a batch record must carry no value");
    const n = packed.small(i + 53);
    calls.push(decodeInner(account, to, packed.bytes(i + 85, n), pins));
    i += 85 + n;
  }
  return calls;
}

/**
 * The calls inside an op's `callData`, or {@link SafeCallRefused}. Accepts exactly the bytes
 * {@link encodeSafeAccountCall} writes for `account` under `pins`, and nothing else.
 */
export function decodeSafeAccountCall(account: string, callData: string, pins: SafeCallPins = SAFE_CALL_PINS): SafeAccountCall[] {
  const a = address(account, "the account");
  const hex = typeof callData === "string" ? callData.toLowerCase() : "";
  if (!/^0x(?:[0-9a-f]{2})*$/.test(hex)) throw new SafeCallRefused("safe call: callData is not bytes");
  const r = new Reader(hex.slice(2));
  const sel = `0x${r.bytes(0, 4)}`;
  if (sel === EXECUTE_USER_OP_WITH_ERROR_STRING_SELECTOR) throw new SafeCallRefused("safe call: executeUserOp only");
  if (sel !== EXECUTE_USER_OP_SELECTOR) throw new SafeCallRefused("safe call: not executeUserOp");
  const to = r.addr(4);
  if (r.uint(36) !== 0n) throw new SafeCallRefused("safe call: an op carries no value");
  const operation = r.uint(100);
  const at = 4 + r.small(68);
  const data = r.bytes(at + 32, r.small(at));
  let calls: SafeAccountCall[];
  if (operation === 0n) {
    calls = [decodeInner(a, to, data, pins)];
  } else if (operation === 1n) {
    if (to !== MULTI_SEND_CALL_ONLY_ADDRESS) throw new SafeCallRefused("safe call: a delegatecall goes only to MultiSendCallOnly");
    calls = decodeMultiSend(a, data, pins);
    if (calls.length < 2) throw new SafeCallRefused("safe call: a batch holds two calls or more");
  } else {
    throw new SafeCallRefused("safe call: not a CALL or a batch");
  }
  if (encodeSafeAccountCall(a, calls, pins) !== hex) throw new SafeCallRefused("safe call: not in the one encoding WoCo builds");
  return calls;
}

// ── Planning: an intent against the owners as the account lists them ───────

/** The key ring moving in the same op: references as the ring module writes them (64 hex), prev null = first ring. */
export interface SafeRingMove {
  prev: string | null;
  next: string;
}

/**
 * The account's organiser key set on the ledger (v3 `setAccountKey`): every event naming the
 * account follows it at once. Rides only with the ring move of a rotation.
 */
export interface SafeOrganiserKeyMove {
  ledger: string;
  /** The new generation's organiser key. */
  key: string;
  /**
   * The outgoing generation's key, set FIRST when the ledger reads no account key yet: a key
   * once set can never be set again, and until then the ledger has no record of it (its events
   * name it only as their registration key). Omit when the ledger already holds a key.
   */
  recordFirst?: string;
}

// An owner is a way in - a passkey, an email sign-in or a recovery code - so the words count ways in, never passkeys.
export const LAST_OWNER_MESSAGE = "This is the only way into the account. Add a passkey before removing it.";
// No number: an ordinary add stops one short of the limit, so either count could be wrong here.
export const TOO_MANY_OWNERS_MESSAGE = "This account has as many ways in as it can hold, counting passkeys and recovery codes. Remove one first.";

function ringCall(ring: SafeRingMove): SafeAccountCall {
  return { fn: "setRing", prev: ring.prev === null ? ZERO_WORD : ringRefToAnchor(ring.prev), next: ringRefToAnchor(ring.next) };
}

/** The key calls for `move`: the recorded outgoing key first, if any, then the new one. Never a current owner. */
function organiserCalls(move: SafeOrganiserKeyMove, pins: SafeCallPins, owners: readonly string[]): SafeAccountCall[] {
  if (pins.ledger2 === null || move.ledger.toLowerCase() !== pins.ledger2.toLowerCase()) {
    throw new SafeCallRefused("safe call: not the account's ledger");
  }
  const keys = move.recordFirst === undefined ? [move.key] : [move.recordFirst, move.key];
  return keys.map((k) => {
    const key = address(k, "the organiser key");
    if (owners.includes(key)) throw new SafeCallRefused("safe call: an organiser key that is a passkey on the account");
    return { fn: "setAccountKey", key };
  });
}

function listOf(owners: readonly string[]): string[] {
  const list = owners.map((o) => address(o, "an owner"));
  if (list.length === 0 || new Set(list).size !== list.length) throw new SafeCallRefused("safe call: not an owner list");
  return list;
}

/**
 * Add `key` (and move the ring in the same op). `owners` in the account's LIST order. The hard limit only: the client
 * stops an ordinary add one sooner (`MAX_ORDINARY_OWNERS`), and the sponsor re-plans every add with this function, so
 * a recovery's - the one that may fill the last slot - must pass here.
 */
export function planAddOwner(owners: readonly string[], key: string, ring?: SafeRingMove): SafeAccountCall[] {
  const list = listOf(owners);
  const k = address(key, "the new owner");
  if (list.includes(k)) throw new SafeCallRefused("safe call: already an owner");
  if (list.length >= MAX_CO_OWNERS) throw new SafeCallRefused(TOO_MANY_OWNERS_MESSAGE);
  return ring ? [{ fn: "addOwner", owner: k }, ringCall(ring)] : [{ fn: "addOwner", owner: k }];
}

/**
 * Remove `keys` (each must be listed), then the organiser key, then the ring. Each `prev` is
 * the key's predecessor in the list AS EACH EARLIER REMOVAL LEAVES IT (Safe's list order: an add
 * inserts at the head, so it is not sorted), the head's prev the sentinel (rule 1). Against a list
 * that moved since, `removeOwner` reverts GS205 and the whole op with it: fail closed.
 */
export function planRemoveOwners(
  owners: readonly string[],
  keys: readonly string[],
  opts: { ring?: SafeRingMove; move?: SafeOrganiserKeyMove; pins?: SafeCallPins } = {},
): SafeAccountCall[] {
  const list = listOf(owners);
  const going = keys.map((k) => address(k, "a removed owner"));
  if (going.length === 0) throw new SafeCallRefused("safe call: nothing to remove");
  if (new Set(going).size !== going.length) throw new SafeCallRefused("safe call: one removal per owner");
  const before = [...list];
  const calls: SafeAccountCall[] = [];
  for (const k of going) {
    const i = list.indexOf(k);
    if (i < 0) throw new SafeCallRefused("safe call: not an owner");
    if (list.length === 1) throw new SafeCallRefused(LAST_OWNER_MESSAGE);
    calls.push({ fn: "removeOwner", prev: i === 0 ? SAFE_SENTINEL : list[i - 1]!, owner: k });
    list.splice(i, 1);
  }
  if (opts.move) {
    if (!opts.ring) throw new SafeCallRefused("safe call: the organiser key moves only with the ring");
    calls.push(...organiserCalls(opts.move, opts.pins ?? SAFE_CALL_PINS, before));
  }
  if (opts.ring) calls.push(ringCall(opts.ring));
  return calls;
}

/**
 * The ring alone (keys already off, or a ring-only change), with the organiser key before it.
 * `owners` (the account's list) is required with a key: a key is never one of them.
 */
export function planRing(
  ring: SafeRingMove,
  move?: SafeOrganiserKeyMove,
  pins: SafeCallPins = SAFE_CALL_PINS,
  owners?: readonly string[],
): SafeAccountCall[] {
  if (!move) return [ringCall(ring)];
  if (!owners) throw new SafeCallRefused("safe call: an organiser key is planned against the owner list");
  return [...organiserCalls(move, pins, listOf(owners)), ringCall(ring)];
}

/** The email-to-passkey upgrade: the email key's place taken by the passkey. Only from exactly [oldKey]. */
export function planSwapOwner(owners: readonly string[], oldKey: string, newKey: string): SafeAccountCall[] {
  const list = listOf(owners);
  const o = address(oldKey, "the old owner");
  if (list.length !== 1 || list[0] !== o) throw new SafeCallRefused("safe call: the upgrade swaps the only owner");
  return [{ fn: "swapOwner", prev: SAFE_SENTINEL, oldOwner: o, newOwner: address(newKey, "the new owner") }];
}
