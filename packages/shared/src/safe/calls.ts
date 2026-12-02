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
 *   - on the pinned ledger2: `setOrganiserKey(ids, key)`.
 * One call goes as a plain CALL. Two or more go as ONE delegatecall to the pinned
 * MultiSendCallOnly, every inner record a CALL with value 0. Nothing else: no threshold, module,
 * handler, guard or singleton change, no execTransaction, no value, no other target.
 *
 * WHICH SEQUENCES. Only the shapes the client builds:
 *   [add] | [add, ring] | [swap] | [remove+] | [remove+, ring] | [remove+, organiser, ring]
 *   | [ring] | [organiser, ring] | [organiser]
 * The ring rides LAST, so a stale ring (another device moved it) reverts the whole batch.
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
 * anchor, ledger2, zero or Safe's sentinel.
 *
 * Pure and dependency-free (no viem), like the rest of `safe/`: the sign-in window will compute
 * the same bytes itself. Golden bytes against viem: `apps/web/test/safe-viem-parity.test.ts`.
 */

import { ringRefToAnchor } from "../keyring/anchor.js";
import { KEY_RING_ANCHOR_ADDRESS } from "../keyring/anchor.js";
import { MULTICALL3_ADDRESS } from "../chain/multicall.js";
import { isValidOrganiserKeyMove, ticketLedger2Address } from "../ticket/ledger2.js";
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
  setOrganiserKey: "92c9fb44",
} as const;

/** The contracts an inner call may target besides the account. */
export interface SafeCallPins {
  /** WoCoKeyRing on Base. */
  readonly keyRing: string;
  /** ledger2 on Base; null while there is none (every organiser-key move is then refused). */
  readonly ledger2: string | null;
}

/** The pins every live caller uses. A test harness (a fork) passes its own. */
export const SAFE_CALL_PINS: SafeCallPins = Object.freeze({
  keyRing: KEY_RING_ANCHOR_ADDRESS,
  ledger2: ticketLedger2Address(SAFE_ACCOUNT_CHAIN_ID),
});

/** One inner call. Addresses lowercase 0x-hex; ring values bytes32 0x-hex (zero = no ring yet). */
export type SafeAccountCall =
  | { fn: "addOwner"; owner: string }
  | { fn: "removeOwner"; prev: string; owner: string }
  | { fn: "swapOwner"; prev: string; oldOwner: string; newOwner: string }
  | { fn: "setRing"; prev: string; next: string }
  | { fn: "setOrganiserKey"; eventIds: readonly string[]; key: string };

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
const SEQUENCE_RE = /^(?:AR?|S|D+(?:O?R)?|O?R|O)$/;
const LETTER = new Map<unknown, string>([
  ["addOwner", "A"],
  ["swapOwner", "S"],
  ["removeOwner", "D"],
  ["setOrganiserKey", "O"],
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
    case "setOrganiserKey": {
      if (pins.ledger2 === null) throw new SafeCallRefused("safe call: no ledger on this chain to move events on");
      const ledger = address(pins.ledger2, "the ledger pin");
      if (!Array.isArray(call.eventIds)) throw new SafeCallRefused("safe call: the event ids are not a list");
      const eventIds = call.eventIds.map((id) => bytes32(id, "an event id"));
      const key = address(call.key, "the organiser key");
      if (!isValidOrganiserKeyMove(ledger, eventIds, key)) throw new SafeCallRefused("safe call: not an organiser-key move ledger2 takes");
      if (key === account || newOwnerRefusal(account, key, pins) !== null) throw new SafeCallRefused("safe call: not an organiser key");
      return {
        to: ledger,
        data: SEL.setOrganiserKey + word(0x40) + addrWord(key) + word(eventIds.length) + eventIds.map(strip).join(""),
        call: { fn: "setOrganiserKey", eventIds, key },
      };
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
  const inner = calls.map((c) => innerCall(a, c, pins));
  const removed = inner.filter((c) => c.call.fn === "removeOwner").map((c) => (c.call as { owner: string }).owner);
  if (new Set(removed).size !== removed.length) throw new SafeCallRefused("safe call: one removal per owner");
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
    case SEL.setOrganiserKey: {
      const at = 4 + r.small(4);
      const n = r.small(at);
      if (n > 1000) throw new SafeCallRefused("safe call: too many event ids");
      call = { fn: "setOrganiserKey", key: r.addr(36), eventIds: Array.from({ length: n }, (_, i) => `0x${r.bytes(at + 32 + 32 * i, 32)}`) };
      target = pins.ledger2?.toLowerCase() ?? null;
      break;
    }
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

/** Events moved onto the account's organiser key (ledger2). */
export interface SafeOrganiserKeyMove {
  ledger: string;
  ids: readonly string[];
  key: string;
}

export const LAST_OWNER_MESSAGE = "This is the only passkey on the account. Add another before removing it.";
export const TOO_MANY_OWNERS_MESSAGE = `This account already has ${MAX_CO_OWNERS} passkeys. Remove one first.`;

function ringCall(ring: SafeRingMove): SafeAccountCall {
  return { fn: "setRing", prev: ring.prev === null ? ZERO_WORD : ringRefToAnchor(ring.prev), next: ringRefToAnchor(ring.next) };
}

function organiserCall(move: SafeOrganiserKeyMove, pins: SafeCallPins): SafeAccountCall {
  if (pins.ledger2 === null || move.ledger.toLowerCase() !== pins.ledger2.toLowerCase()) {
    throw new SafeCallRefused("safe call: those events are not on the account's ledger");
  }
  return { fn: "setOrganiserKey", eventIds: move.ids.map((i) => i.toLowerCase()), key: move.key.toLowerCase() };
}

function listOf(owners: readonly string[]): string[] {
  const list = owners.map((o) => address(o, "an owner"));
  if (list.length === 0 || new Set(list).size !== list.length) throw new SafeCallRefused("safe call: not an owner list");
  return list;
}

/** Add `key` (and move the ring in the same op). `owners` in the account's LIST order. */
export function planAddOwner(owners: readonly string[], key: string, ring?: SafeRingMove): SafeAccountCall[] {
  const list = listOf(owners);
  const k = address(key, "the new owner");
  if (list.includes(k)) throw new SafeCallRefused("safe call: already an owner");
  if (list.length >= MAX_CO_OWNERS) throw new SafeCallRefused(TOO_MANY_OWNERS_MESSAGE);
  return ring ? [{ fn: "addOwner", owner: k }, ringCall(ring)] : [{ fn: "addOwner", owner: k }];
}

/**
 * Remove `keys` (each must be listed), then the organiser-key move, then the ring. Each `prev` is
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
  const calls: SafeAccountCall[] = [];
  for (const k of going) {
    const i = list.indexOf(k);
    if (i < 0) throw new SafeCallRefused("safe call: not an owner");
    if (list.length === 1) throw new SafeCallRefused(LAST_OWNER_MESSAGE);
    calls.push({ fn: "removeOwner", prev: i === 0 ? SAFE_SENTINEL : list[i - 1]!, owner: k });
    list.splice(i, 1);
  }
  if (opts.move) {
    if (!opts.ring) throw new SafeCallRefused("safe call: events move only with the ring");
    calls.push(organiserCall(opts.move, opts.pins ?? SAFE_CALL_PINS));
  }
  if (opts.ring) calls.push(ringCall(opts.ring));
  return calls;
}

/** The ring alone (keys already off, or a ring-only change), with the organiser-key move before it. */
export function planRing(ring: SafeRingMove, move?: SafeOrganiserKeyMove, pins: SafeCallPins = SAFE_CALL_PINS): SafeAccountCall[] {
  return move ? [organiserCall(move, pins), ringCall(ring)] : [ringCall(ring)];
}

/** Events onto the organiser key alone. */
export function planOrganiserKey(move: SafeOrganiserKeyMove, pins: SafeCallPins = SAFE_CALL_PINS): SafeAccountCall[] {
  return [organiserCall(move, pins)];
}

/** The email-to-passkey upgrade: the email key's place taken by the passkey. Only from exactly [oldKey]. */
export function planSwapOwner(owners: readonly string[], oldKey: string, newKey: string): SafeAccountCall[] {
  const list = listOf(owners);
  const o = address(oldKey, "the old owner");
  if (list.length !== 1 || list[0] !== o) throw new SafeCallRefused("safe call: the upgrade swaps the only owner");
  return [{ fn: "swapOwner", prev: SAFE_SENTINEL, oldOwner: o, newOwner: address(newKey, "the new owner") }];
}
