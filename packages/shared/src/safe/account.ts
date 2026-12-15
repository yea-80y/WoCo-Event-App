/**
 * A WoCo account's address and its deployment call, from its FIRST owner key alone.
 *
 * The account is a Safe 1.4.1 proxy created by SafeProxyFactory.createProxyWithNonce with one
 * setup that never varies:
 *
 *   setup(owners = [firstOwner], threshold = 1,
 *         to = SafeModuleSetup, data = enableModules([Safe4337Module]),
 *         fallbackHandler = Safe4337Module,
 *         paymentToken = 0, payment = 0, paymentReceiver = 0)
 *   saltNonce = 0
 *
 * Nothing else goes in: no recovery module, no guardian, no second owner. Those are added by
 * the account itself later, so they never move the address. That keeps the address a pure
 * function of the first owner key: anyone can recompute it from the recipe above (these exact
 * setup arguments, this singleton and factory, saltNonce 0). SDK defaults differ, so name the
 * recipe, not a library, when telling someone how to find their account without WoCo.
 *
 * FROZEN once accounts exist: see `stack.ts`. Golden vectors from the factory on Base:
 * `test/safe/account.test.ts`; the same bytes against viem: `apps/web/test/safe-viem-parity.test.ts`.
 *
 * Not a statement of who owns the account NOW: owners change onchain (a passkey added or
 * removed, a recovery). The counterfactual address only says which first owner created it.
 */

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, hexToBytes } from "@noble/hashes/utils.js";
import {
  SAFE_4337_MODULE_ADDRESS,
  SAFE_L2_SINGLETON_ADDRESS,
  SAFE_MODULE_SETUP_ADDRESS,
  SAFE_PROXY_CREATION_CODE,
  SAFE_PROXY_FACTORY_ADDRESS,
} from "./stack.js";

/** `setup(address[],uint256,address,bytes,address,address,uint256,address)`. */
const SETUP_SELECTOR = "b63e800d";
/** `enableModules(address[])` on SafeModuleSetup. */
const ENABLE_MODULES_SELECTOR = "8d0dc49f";
/** `createProxyWithNonce(address,bytes,uint256)`. */
const CREATE_PROXY_WITH_NONCE_SELECTOR = "1688f0b9";

/** The one salt nonce WoCo accounts use. */
export const SAFE_SALT_NONCE = 0n;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
/** Safe's linked-list sentinel: `setup` refuses it as an owner. */
const SENTINEL = "0x0000000000000000000000000000000000000001";
const ZERO = "0x0000000000000000000000000000000000000000";

/** A 20-byte address, lowercased. Throws on anything Safe `setup` would refuse as an owner. */
function ownerAddress(owner: string): string {
  if (typeof owner !== "string" || !ADDRESS_RE.test(owner)) throw new Error("safe account: owner must be a 20-byte address");
  const o = owner.toLowerCase();
  if (o === ZERO || o === SENTINEL) throw new Error("safe account: owner cannot be the zero or sentinel address");
  return o;
}

const strip = (h: string) => (h.startsWith("0x") ? h.slice(2) : h);
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const addrWord = (a: string) => strip(a).toLowerCase().padStart(64, "0");

/** ABI tail for `bytes`: length word + data right-padded to a whole word. */
function bytesTail(hexNo0x: string): string {
  const len = hexNo0x.length / 2;
  const padded = hexNo0x.padEnd(Math.ceil(len / 32) * 64, "0");
  return word(len) + padded;
}

/** `SafeModuleSetup.enableModules([Safe4337Module])`, the data `setup` delegatecalls. */
function enableModulesData(): string {
  return ENABLE_MODULES_SELECTOR + word(0x20) + word(1) + addrWord(SAFE_4337_MODULE_ADDRESS);
}

/** The Safe `setup` calldata (0x-prefixed) for an account created with `firstOwner`. */
export function safeSetupCalldata(firstOwner: string): string {
  const o = ownerAddress(firstOwner);
  const ownersTail = word(1) + addrWord(o);
  const head = [
    word(8 * 32), // owners: offset past the 8-word head
    word(1), // threshold
    addrWord(SAFE_MODULE_SETUP_ADDRESS), // to
    word(8 * 32 + ownersTail.length / 2), // data: offset past the owners tail
    addrWord(SAFE_4337_MODULE_ADDRESS), // fallbackHandler
    addrWord(ZERO), // paymentToken
    word(0), // payment
    addrWord(ZERO), // paymentReceiver
  ].join("");
  return `0x${SETUP_SELECTOR}${head}${ownersTail}${bytesTail(enableModulesData())}`;
}

/**
 * `SafeProxyFactory.createProxyWithNonce(singleton, setup, 0)` calldata: the `factoryData` of
 * the account's first user operation (`factory` = {@link SAFE_PROXY_FACTORY_ADDRESS}).
 */
export function safeFactoryData(firstOwner: string): string {
  const init = strip(safeSetupCalldata(firstOwner));
  return `0x${CREATE_PROXY_WITH_NONCE_SELECTOR}${addrWord(SAFE_L2_SINGLETON_ADDRESS)}${word(3 * 32)}${word(SAFE_SALT_NONCE)}${bytesTail(init)}`;
}

/**
 * Packed EntryPoint v0.7 `initCode` for the account's first user operation: factory ++ factoryData.
 * Only while the account has no code: anyone may deploy it first, and the EntryPoint refuses
 * initCode for a deployed sender (AA10), so check the chain before building with it.
 */
export function safeInitCode(firstOwner: string): string {
  return `${SAFE_PROXY_FACTORY_ADDRESS}${strip(safeFactoryData(firstOwner))}`;
}

/**
 * The address of the account CREATED with `firstOwner` (lowercase, 0x-prefixed), as
 * SafeProxyFactory 1.4.1 computes it: CREATE2(factory, keccak256(keccak256(setup) ++ saltNonce),
 * keccak256(proxyCreationCode ++ uint256(singleton))).
 *
 * Creation only. Never proof that this key controls the account now, and never how a returning
 * device finds its account: after an email-to-passkey swap, an added passkey or a recovery,
 * `safeAccountAddress(currentOwner)` is a different, empty account. Read owners on Base.
 */
export function safeAccountAddress(firstOwner: string): string {
  const initHash = keccak_256(hexToBytes(strip(safeSetupCalldata(firstOwner))));
  const salt = keccak_256(concatBytes(initHash, hexToBytes(word(SAFE_SALT_NONCE))));
  const codeHash = keccak_256(
    concatBytes(hexToBytes(strip(SAFE_PROXY_CREATION_CODE)), hexToBytes(addrWord(SAFE_L2_SINGLETON_ADDRESS))),
  );
  const digest = keccak_256(
    concatBytes(new Uint8Array([0xff]), hexToBytes(strip(SAFE_PROXY_FACTORY_ADDRESS)), salt, codeHash),
  );
  return `0x${bytesToHex(digest.slice(12))}`;
}
