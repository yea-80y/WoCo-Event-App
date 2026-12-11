/**
 * Name signatures AS THE ACCOUNT: the registry's typed data, wrapped in Safe's SafeMessage and
 * checked onchain as ERC-1271 (Base + Safe move, Phase 3; Fable rule 16, brief section E).
 *
 * What the owner key signs: EIP-712 `SafeMessage(bytes message)` under the ACCOUNT's own domain
 * `{chainId: 8453, verifyingContract: account}`, where `message` is the 32-byte EIP-712 digest of
 * the registry's typed data. That is what Safe 1.4.1's CompatibilityFallbackHandler (which the
 * 4337 module extends) recomputes in `isValidSignature(bytes32, bytes)` before `checkSignatures`
 * against the CURRENT owners. 65 bytes, v 27/28, never a prefix.
 *
 * ONLY TWO STATEMENTS (rule 16). A SafeMessage wrapper signs ANY typed data as the account - a
 * token permit included - so this module wraps exactly the registrar's `SetContenthash` and the
 * registry's `Release`, each under its own pinned domain on Base, with every field checked. The
 * live pins are {@link SAFE_HOLDER_PINS}, the Base row of the sub-ENS map (registry 5c 12-07,
 * registrar swapped in 12-11).
 *
 * UNDEPLOYED. The registry's ERC-6492 validator deploys the account in a call it then reverts
 * (probed on Base 12-02: no code before or after), so the wrapper is
 * `abi.encode(factory, createProxyWithNonce(...), signature) ++ 0x6492 x 16`, and only the account's
 * FIRST owner can make one: the factory call builds the account from that key. A deployed account
 * gets the bare signature - its validator skips the factory once code exists.
 */

import { eip712DigestHex, type EIP712TypeField } from "../auth/eip712-digest.js";
import { recoverTypedStatementSigner, signTypedStatement, type TypedStatement } from "../crypto/digest-signature.js";
import { SUB_ENS_DEPLOYMENTS } from "../sub-ens/addresses.js";
import { safeAccountAddress, safeFactoryData } from "./account.js";
import { SAFE_ACCOUNT_CHAIN_ID, SAFE_PROXY_FACTORY_ADDRESS } from "./stack.js";

/** ERC-6492's suffix: the bytes32 0x6492...6492. */
export const ERC6492_MAGIC = "6492".repeat(16);

/** The registry contracts on Base a holder signs for. A test harness may pass its own. */
export interface HolderPins {
  /** WoCoRegistrar: `setContenthashWithSignature`. */
  readonly registrar: string;
  /** L2Registry: `releaseWithSignature`. */
  readonly registry: string;
}

/** The pins every live caller uses: the sub-ENS pair on the Safe accounts' chain, from the one address map. */
export const SAFE_HOLDER_PINS: HolderPins = Object.freeze({
  registrar: SUB_ENS_DEPLOYMENTS[SAFE_ACCOUNT_CHAIN_ID].registrar,
  registry: SUB_ENS_DEPLOYMENTS[SAFE_ACCOUNT_CHAIN_ID].registry,
});

/** The two statements, field for field as the contracts declare them (pinned in their own suites). */
const STATEMENTS: Readonly<Record<string, { name: string; version: string; pin: keyof HolderPins; fields: readonly EIP712TypeField[] }>> = {
  SetContenthash: {
    name: "WoCo Registrar",
    version: "1",
    pin: "registrar",
    fields: [
      { name: "name", type: "string" },
      { name: "node", type: "bytes32" },
      { name: "contenthash", type: "bytes" },
      { name: "nonce", type: "uint256" },
      { name: "expiration", type: "uint256" },
    ],
  },
  Release: {
    name: "WoCo Names",
    version: "2",
    pin: "registry",
    fields: [
      { name: "name", type: "string" },
      { name: "node", type: "bytes32" },
      { name: "recordVersion", type: "uint64" },
      { name: "expiration", type: "uint256" },
    ],
  },
};

/** Typed data as a wallet API takes it (viem / ethers shape). */
export interface HolderTypedData {
  domain: Record<string, unknown>;
  types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
  primaryType?: string;
  message: Record<string, unknown>;
}

/** Typed data this account never signs. */
export class HolderSigningRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HolderSigningRefused";
  }
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function checkValue(type: string, v: unknown): unknown {
  switch (type) {
    case "string":
      if (typeof v !== "string" || v.length === 0 || v.length > 255) throw new HolderSigningRefused("holder signing: a name must be 1-255 characters");
      return v;
    case "bytes32":
      if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new HolderSigningRefused("holder signing: not 32 bytes");
      return v.toLowerCase();
    case "bytes":
      if (typeof v !== "string" || !/^0x(?:[0-9a-fA-F]{2}){1,256}$/.test(v)) throw new HolderSigningRefused("holder signing: not bytes");
      return v.toLowerCase();
    case "uint64":
    case "uint256": {
      const bits = type === "uint64" ? 64n : 256n;
      const n = typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : null;
      if (n === null || n < 0n || n >= 1n << bits) throw new HolderSigningRefused(`holder signing: not a ${type}`);
      return n;
    }
    default:
      throw new HolderSigningRefused("holder signing: an unexpected field type");
  }
}

/**
 * The EIP-712 digest of `typed`, if it is one of the two statements on Base for these pins.
 * Throws {@link HolderSigningRefused} for anything else, before anyone is asked to sign.
 */
export function holderTypedDataDigest(typed: HolderTypedData, pins: HolderPins | null): string {
  if (pins === null) throw new HolderSigningRefused("holder signing: no registry on this chain yet");
  const typeNames = Object.keys(typed?.types ?? {}).filter((t) => t !== "EIP712Domain");
  const primaryType = typed.primaryType ?? typeNames[0];
  if (typeNames.length !== 1 || primaryType !== typeNames[0] || !Object.hasOwn(STATEMENTS, primaryType)) {
    throw new HolderSigningRefused("holder signing: not a name statement");
  }
  const s = STATEMENTS[primaryType]!;
  const fields = typed.types[primaryType]!;
  if (fields.length !== s.fields.length || fields.some((f, i) => f.name !== s.fields[i]!.name || f.type !== s.fields[i]!.type)) {
    throw new HolderSigningRefused("holder signing: the statement's fields differ");
  }
  const d = typed.domain ?? {};
  const domainKeys = Object.keys(d).sort().join(",");
  const target = typeof d.verifyingContract === "string" ? d.verifyingContract.toLowerCase() : "";
  if (
    domainKeys !== "chainId,name,verifyingContract,version" ||
    d.name !== s.name ||
    d.version !== s.version ||
    !(d.chainId === SAFE_ACCOUNT_CHAIN_ID || d.chainId === BigInt(SAFE_ACCOUNT_CHAIN_ID)) ||
    !ADDRESS_RE.test(target) ||
    target !== pins[s.pin].toLowerCase()
  ) {
    throw new HolderSigningRefused("holder signing: not the registry's domain on Base");
  }
  const m = typed.message ?? {};
  if (Object.keys(m).sort().join(",") !== s.fields.map((f) => f.name).sort().join(",")) {
    throw new HolderSigningRefused("holder signing: the statement's fields differ");
  }
  const message = Object.fromEntries(s.fields.map((f) => [f.name, checkValue(f.type, m[f.name])]));
  return eip712DigestHex({ name: s.name, version: s.version, chainId: BigInt(SAFE_ACCOUNT_CHAIN_ID), verifyingContract: target }, primaryType, s.fields, message);
}

/** `SafeMessage(bytes message)` for `account`: what the owner key signs. */
export function safeMessageStatement(account: string, messageDigest: string): TypedStatement {
  if (!ADDRESS_RE.test(account) || !/^0x[0-9a-fA-F]{64}$/.test(messageDigest)) throw new Error("safe message: an account and a 32-byte digest");
  return {
    domain: { chainId: BigInt(SAFE_ACCOUNT_CHAIN_ID), verifyingContract: account.toLowerCase() },
    primaryType: "SafeMessage",
    fields: [{ name: "message", type: "bytes" }],
    message: { message: messageDigest.toLowerCase() },
  };
}

/** The hash Safe checks the owner's signature against (`getMessageHashForSafe(account, abi.encode(digest))`). */
export function safeMessageDigest(account: string, messageDigest: string): string {
  const s = safeMessageStatement(account, messageDigest);
  return eip712DigestHex(s.domain, s.primaryType, s.fields, s.message);
}

const word = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
function bytesTail(hexNo0x: string): string {
  const len = hexNo0x.length / 2;
  return word(len) + hexNo0x.padEnd(Math.ceil(len / 32) * 64, "0");
}

/** ERC-6492 wrapper for an undeployed account created by `firstOwner`. */
export function wrapErc6492(firstOwner: string, signature: string): string {
  const factoryData = safeFactoryData(firstOwner).slice(2);
  const sig = signature.slice(2);
  const tail1 = bytesTail(factoryData);
  return `0x${SAFE_PROXY_FACTORY_ADDRESS.slice(2).padStart(64, "0")}${word(0x60)}${word(0x60 + tail1.length / 2)}${tail1}${bytesTail(sig)}${ERC6492_MAGIC}`;
}

/**
 * The account's signature over a name statement, from one owner key. `deployed` comes from the
 * caller's one read of the account. Undeployed: wrapped, and refused unless this key CREATED the
 * account. Never a personal-sign, never a SafeTx (Phase 1 rules).
 */
export function signHolderStatement(
  account: string,
  typed: HolderTypedData,
  ownerPrivateKey: Uint8Array,
  opts: { deployed: boolean; pins: HolderPins | null },
): string {
  const a = account.toLowerCase();
  const statement = safeMessageStatement(a, holderTypedDataDigest(typed, opts.pins));
  const signature = signTypedStatement(statement, ownerPrivateKey);
  if (opts.deployed) return signature;
  const signer = recoverTypedStatementSigner(statement, signature);
  if (signer === null || safeAccountAddress(signer) !== a) {
    throw new HolderSigningRefused("holder signing: an undeployed account signs only with the key that created it");
  }
  return wrapErc6492(signer, signature);
}
