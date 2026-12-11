/**
 * Names under Safe (5b4b-2, row P) against the REAL sub-ENS pair on a Base fork: the registry
 * 0x89E3...5f7e deployed in 5c (2026-12-07) and the registrar 0x0fb9...8E30 that replaced the 5c one
 * on 2026-12-11 (Base's address line only), with the real Safe 1.4.1,
 * its fallback handler and the ERC-6492 validator the registry consults. `npm run test:safe-fork
 * -w @woco/web`; skipped without anvil. Needs the network (Base + Arbitrum RPCs, see base-fork.ts).
 *
 * Names are minted by impersonating the registrar's authorised sponsor (the names sponsor), as the
 * server does; every relayed write is sent from anvil's dev account, as the contracts let anyone
 * relay a holder's signature. Each run uses fresh random keys and labels.
 *
 * What each test proves is the browser's own path: the typed data from `release-digest.ts` /
 * `pointer-digest.ts` on the map's Base row, signed by the store's `signSafeHolder` (the one the
 * auth store calls), accepted by the deployed contract - and refused where the account says no.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, namehash, parseAbi, type Hex } from "viem";
import { SUB_ENS_DEPLOYMENTS } from "@woco/shared";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { SAFE_SENTINEL } from "@woco/shared/safe/calls";
import { ERC6492_MAGIC, SAFE_HOLDER_PINS, holderTypedDataDigest, signHolderStatement } from "@woco/shared/safe/message";
import { appOwnerAddress } from "../src/lib/auth/safe-account.js";
import { HOLDER_KEY_NOT_ON_ACCOUNT, signSafeHolder } from "../src/lib/auth/safe-store.js";
import { HolderSigningDeclinedError } from "../src/lib/auth/holder-key-locked.js";
import { buildReleaseTypedData } from "../src/lib/sub-ens/release-digest.js";
import { buildPointerTypedData, swarmContenthash } from "../src/lib/sub-ens/pointer-digest.js";
import { anvilAvailable, DEV, forkEnv, randomKey, SAFE_ABI, startBaseFork, type Fork } from "./base-fork.js";

const HAVE_ANVIL = anvilAvailable();
const t = HAVE_ANVIL ? test : test.skip;
let f: Fork;
before(async () => {
  if (HAVE_ANVIL) f = await startBaseFork();
}, { timeout: 180_000 });
after(() => f?.stop());

const D = SUB_ENS_DEPLOYMENTS[8453];
/** The names sponsor the Base registrar authorises (contracts deployments/8453-subens.json). */
const NAMES_SPONSOR = "0x22Faf2B41256359dD70Fc7CC79170905AE3fc1dF";
/** Base's ENSIP-11 coin type: 0x80000000 | 8453. */
const BASE_COIN_TYPE = 0x80000000n | 8453n;

const REGISTRY_ABI = parseAbi([
  "function owner(bytes32 node) view returns (address)",
  "function recordVersions(bytes32 node) view returns (uint64)",
  "function releaseDigest(bytes32 node, uint256 expiration) view returns (bytes32)",
  "function releaseWithSignature(bytes32 node, uint256 expiration, address signer, bytes signature)",
  "function contenthash(bytes32 node) view returns (bytes)",
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
  "function registrars(address registrar) view returns (bool)",
  "error Unauthorized(bytes32 node)",
  "error ReleaseUnregistered(bytes32 node)",
]);
const REGISTRAR_ABI = parseAbi([
  "function register(string label, address owner_) returns (bytes32)",
  "function authorisedSponsors(address sponsor) view returns (bool)",
  "function pointerNonce(bytes32 node) view returns (uint256)",
  "function setContenthashDigest(bytes32 node, bytes contenthash, uint256 expiration) view returns (bytes32)",
  "function setContenthashWithSignature(string label, bytes contenthash, uint256 expiration, bytes signature)",
  "error NotHolderSignature(bytes32 node)",
]);

const addr = (k: Uint8Array) => appOwnerAddress(k);
const label = () => `fork${bytesToHex(randomKey()).slice(0, 10)}`;
const nodeOf = (l: string) => namehash(`${l}.woco.eth`);

async function read<T>(to: string, abi: typeof REGISTRY_ABI | typeof REGISTRAR_ABI, functionName: string, args: readonly unknown[]): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  const r = await f.ethCall(to, data);
  if (!r.ok) throw new Error(`${functionName} reverted: ${r.message}`);
  return decodeFunctionResult({ abi, functionName, data: r.data } as never) as T;
}

/** Mint `l` to `holder` as the server does: the registrar's sponsor, nothing else. */
async function mint(l: string, holder: string): Promise<Hex> {
  assert.ok(await f.sendAs(NAMES_SPONSOR, D.registrar, encodeFunctionData({ abi: REGISTRAR_ABI, functionName: "register", args: [l, holder as Hex] })), `mint ${l}`);
  const node = nodeOf(l);
  assert.equal((await read<string>(D.registry, REGISTRY_ABI, "owner", [node])).toLowerCase(), holder.toLowerCase());
  return node;
}

/** A relayed write from an unrelated address: its revert reason, or null when it executed. */
async function relay(to: string, data: Hex, abi: typeof REGISTRY_ABI | typeof REGISTRAR_ABI): Promise<{ error: string | null; gasUsed: bigint }> {
  const sim = await f.ethCall(to, data, { from: DEV });
  if (!sim.ok) {
    try {
      return { error: decodeErrorResult({ abi, data: sim.data }).errorName, gasUsed: 0n };
    } catch {
      return { error: sim.message, gasUsed: 0n };
    }
  }
  const r = await f.send(DEV, to, data);
  assert.ok(r.status, "simulated fine, then reverted");
  return { error: null, gasUsed: r.gasUsed };
}

async function releaseTyped(node: Hex, l: string) {
  const expiration = (await f.timestamp()) + 600;
  const recordVersion = await read<bigint>(D.registry, REGISTRY_ABI, "recordVersions", [node]);
  const typed = buildReleaseTypedData({ registry: D.registry, chainId: 8453, name: `${l}.woco.eth`, node, recordVersion, expiration });
  // The browser's check that keeps the chain authoritative (`prepareRelease`), on the Safe's own digest.
  assert.equal(holderTypedDataDigest(typed, SAFE_HOLDER_PINS), await read<string>(D.registry, REGISTRY_ABI, "releaseDigest", [node, BigInt(expiration)]));
  return { typed, expiration };
}

async function pointerTyped(node: Hex, l: string) {
  const expiration = (await f.timestamp()) + 600;
  const nonce = await read<bigint>(D.registrar, REGISTRAR_ABI, "pointerNonce", [node]);
  const contenthash = swarmContenthash(bytesToHex(randomKey()));
  const typed = buildPointerTypedData({ registrar: D.registrar, chainId: 8453, name: `${l}.woco.eth`, node, contenthash, nonce, expiration });
  assert.equal(
    holderTypedDataDigest(typed, SAFE_HOLDER_PINS),
    await read<string>(D.registrar, REGISTRAR_ABI, "setContenthashDigest", [node, contenthash, BigInt(expiration)]),
  );
  return { typed, expiration, contenthash };
}

const sign = (k: Uint8Array, account: string, typed: Parameters<typeof signSafeHolder>[3]) => signSafeHolder(forkEnv(f), k, account, typed, () => true);
/** The account's own refusal, final and in words: what the background pointer stops on. */
const declined = (message: RegExp) => (e: unknown) => e instanceof HolderSigningDeclinedError && message.test(e.message);

t("the fork runs the map's Base pair: the registry enrols its registrar, the names sponsor authorised", async () => {
  assert.equal(D.registry, SAFE_HOLDER_PINS.registry);
  assert.equal(D.registrar, SAFE_HOLDER_PINS.registrar);
  assert.ok((await f.code(D.registry)).length > 2);
  assert.equal(await read<boolean>(D.registry, REGISTRY_ABI, "registrars", [D.registrar]), true);
  assert.equal(await read<boolean>(D.registrar, REGISTRAR_ABI, "authorisedSponsors", [NAMES_SPONSOR]), true);
});

t("an UNDEPLOYED Safe releases its name with an ERC-6492 signature, and stays undeployed", async () => {
  const k1 = randomKey();
  const account = safeAccountAddress(addr(k1));
  assert.equal(await f.code(account), "0x");
  const l = label();
  const node = await mint(l, account);
  const { typed, expiration } = await releaseTyped(node, l);
  const sig = await sign(k1, account, typed);
  assert.ok(sig.endsWith(ERC6492_MAGIC));
  const r = await relay(D.registry, encodeFunctionData({ abi: REGISTRY_ABI, functionName: "releaseWithSignature", args: [node, BigInt(expiration), account as Hex, sig as Hex] }), REGISTRY_ABI);
  assert.equal(r.error, null);
  assert.equal(BigInt(await read<string>(D.registry, REGISTRY_ABI, "owner", [node])), 0n, "released");
  assert.equal(await f.code(account), "0x", "the validator's deploy was reverted");
  // Within what the server's relay limit allows (`paddedRelayGasLimit` pads the estimate itself).
  assert.ok(r.gasUsed < 1_000_000n, `relayed release used ${r.gasUsed} gas`);
  console.log(`[fork] undeployed Safe release (6492): ${r.gasUsed} gas`);
});

const setCh = (l: string, ch: string, exp: number, sig: string) =>
  encodeFunctionData({ abi: REGISTRAR_ABI, functionName: "setContenthashWithSignature", args: [l, ch as Hex, BigInt(exp), sig as Hex] });
const rel = (node: Hex, exp: number, signer: string, sig: string) =>
  encodeFunctionData({ abi: REGISTRY_ABI, functionName: "releaseWithSignature", args: [node, BigInt(exp), signer as Hex, sig as Hex] });

// A new account's first act after claiming a name: it points it, through the registrar, before it was ever deployed.
// From the Fable sign-off (12-07), which ran it as a probe.
t("an UNDEPLOYED Safe points its name through the registrar (6492); the signature is single-use and bound to its name", async () => {
  const k1 = randomKey();
  const account = safeAccountAddress(addr(k1));
  assert.equal(await f.code(account), "0x");
  const [la, lb] = [label(), label()];
  const [na, nb] = [await mint(la, account), await mint(lb, account)];
  const p = await pointerTyped(na, la);
  const sig = await sign(k1, account, p.typed);
  assert.ok(sig.endsWith(ERC6492_MAGIC));

  // A's signature offered for B: same holder, contenthash and expiration.
  assert.equal((await relay(D.registrar, setCh(lb, p.contenthash, p.expiration, sig), REGISTRAR_ABI)).error, "NotHolderSignature");
  assert.equal(await read<string>(D.registry, REGISTRY_ABI, "contenthash", [nb]), "0x");

  const ok = await relay(D.registrar, setCh(la, p.contenthash, p.expiration, sig), REGISTRAR_ABI);
  assert.equal(ok.error, null);
  assert.equal(await read<string>(D.registry, REGISTRY_ABI, "contenthash", [na]), p.contenthash);
  assert.equal(await f.code(account), "0x", "the validator's deploy was reverted");
  assert.ok(ok.gasUsed < 1_000_000n, `relayed pointer used ${ok.gasUsed} gas`);
  console.log(`[fork] undeployed Safe pointer (6492): ${ok.gasUsed} gas`);

  // The same signature again: the nonce it signed is spent.
  assert.equal((await relay(D.registrar, setCh(la, p.contenthash, p.expiration, sig), REGISTRAR_ABI)).error, "NotHolderSignature");
});

t("a release signature is spent by the release and does not survive a re-mint to the same Safe", async () => {
  const k1 = randomKey();
  const account = await f.deployAccount(addr(k1));
  const l = label();
  const node = await mint(l, account);
  const r = await releaseTyped(node, l);
  const sig = await sign(k1, account, r.typed);
  assert.equal((await relay(D.registry, rel(node, r.expiration, account, sig), REGISTRY_ABI)).error, null);
  assert.equal((await relay(D.registry, rel(node, r.expiration, account, sig), REGISTRY_ABI)).error, "ReleaseUnregistered");
  await mint(l, account);
  assert.equal((await relay(D.registry, rel(node, r.expiration, account, sig), REGISTRY_ABI)).error, "Unauthorized", "the record version moved");
});

t("one key owning two Safes: its signature as Safe A is not Safe B's", async () => {
  const [k1, k2] = [randomKey(), randomKey()];
  const a = await f.deployAccount(addr(k1));
  const b = await f.deployAccount(addr(k2));
  await f.execTx(b, k2, b, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [addr(k1) as Hex, 1n] }));
  const l = label();
  const node = await mint(l, b);
  const r = await releaseTyped(node, l);
  // The SafeMessage names the account: the same statement signed as A is refused for holder B.
  assert.equal((await relay(D.registry, rel(node, r.expiration, b, await sign(k1, a, r.typed)), REGISTRY_ABI)).error, "Unauthorized");
  assert.equal((await relay(D.registry, rel(node, r.expiration, b, await sign(k1, b, r.typed)), REGISTRY_ABI)).error, null);
});

t("a DEPLOYED Safe points and releases its name; any listed owner signs, a removed one cannot", async () => {
  const [k1, k2] = [randomKey(), randomKey()];
  const account = await f.deployAccount(addr(k1));
  await f.execTx(account, k1, account, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [addr(k2) as Hex, 1n] }));
  const l = label();
  const node = await mint(l, account);

  // Pointer, signed by the ADDED owner: a bare 65-byte signature once deployed.
  const p = await pointerTyped(node, l);
  const sig = await sign(k2, account, p.typed);
  assert.match(sig, /^0x[0-9a-f]{130}$/);
  const r = await relay(D.registrar, encodeFunctionData({ abi: REGISTRAR_ABI, functionName: "setContenthashWithSignature", args: [l, p.contenthash, BigInt(p.expiration), sig as Hex] }), REGISTRAR_ABI);
  assert.equal(r.error, null);
  assert.equal(await read<string>(D.registry, REGISTRY_ABI, "contenthash", [node]), p.contenthash);
  console.log(`[fork] deployed Safe pointer: ${r.gasUsed} gas`);

  // k2 removed (head of the owner list: prev is the sentinel). The app refuses to sign; a signature
  // made anyway (the shared signer, no read) is refused by the contract.
  await f.execTx(account, k1, account, encodeFunctionData({ abi: SAFE_ABI, functionName: "removeOwner", args: [SAFE_SENTINEL as Hex, addr(k2) as Hex, 1n] }));
  const p2 = await pointerTyped(node, l);
  const w = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(sign(k2, account, p2.typed), (e: unknown) => e instanceof HolderSigningDeclinedError && e.message === HOLDER_KEY_NOT_ON_ACCOUNT);
  } finally {
    console.warn = w;
  }
  const stale = signHolderStatement(account, p2.typed, k2, { deployed: true, pins: SAFE_HOLDER_PINS });
  const refused = await relay(D.registrar, encodeFunctionData({ abi: REGISTRAR_ABI, functionName: "setContenthashWithSignature", args: [l, p2.contenthash, BigInt(p2.expiration), stale as Hex] }), REGISTRAR_ABI);
  assert.equal(refused.error, "NotHolderSignature");

  // A stranger's key: refused by the contract too.
  const stranger = signHolderStatement(account, p2.typed, randomKey(), { deployed: true, pins: SAFE_HOLDER_PINS });
  assert.equal((await relay(D.registrar, encodeFunctionData({ abi: REGISTRAR_ABI, functionName: "setContenthashWithSignature", args: [l, p2.contenthash, BigInt(p2.expiration), stranger as Hex] }), REGISTRAR_ABI)).error, "NotHolderSignature");

  // The remaining owner releases it.
  const rel = await releaseTyped(node, l);
  const relSig = await sign(k1, account, rel.typed);
  assert.equal((await relay(D.registry, encodeFunctionData({ abi: REGISTRY_ABI, functionName: "releaseWithSignature", args: [node, BigInt(rel.expiration), account as Hex, relSig as Hex] }), REGISTRY_ABI)).error, null);
  assert.equal(BigInt(await read<string>(D.registry, REGISTRY_ABI, "owner", [node])), 0n);
});

t("at threshold 2 the app refuses before signing, and one owner's signature is refused on chain", async () => {
  const [k1, k2] = [randomKey(), randomKey()];
  const account = await f.deployAccount(addr(k1));
  await f.execTx(account, k1, account, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [addr(k2) as Hex, 2n] }));
  const l = label();
  const node = await mint(l, account);
  const rel = await releaseTyped(node, l);
  await assert.rejects(sign(k1, account, rel.typed), declined(/more than one passkey/));
  const one = signHolderStatement(account, rel.typed, k1, { deployed: true, pins: SAFE_HOLDER_PINS });
  assert.equal(
    (await relay(D.registry, encodeFunctionData({ abi: REGISTRY_ABI, functionName: "releaseWithSignature", args: [node, BigInt(rel.expiration), account as Hex, one as Hex] }), REGISTRY_ABI)).error,
    "Unauthorized",
  );
  assert.equal((await read<string>(D.registry, REGISTRY_ABI, "owner", [node])).toLowerCase(), account.toLowerCase(), "still held");
});

t("an undeployed Safe's name signed by any key but its creator is refused by the app and the chain", async () => {
  const [k1, k2] = [randomKey(), randomKey()];
  const account = safeAccountAddress(addr(k1));
  const l = label();
  const node = await mint(l, account);
  const rel = await releaseTyped(node, l);
  const w = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(sign(k2, account, rel.typed), (e: unknown) => e instanceof HolderSigningDeclinedError && e.message === HOLDER_KEY_NOT_ON_ACCOUNT);
  } finally {
    console.warn = w;
  }
  // A bare signature from the creator (no 6492 wrapper) has no code to answer it: refused.
  const bare = signHolderStatement(account, rel.typed, k1, { deployed: true, pins: SAFE_HOLDER_PINS });
  assert.equal(
    (await relay(D.registry, encodeFunctionData({ abi: REGISTRY_ABI, functionName: "releaseWithSignature", args: [node, BigInt(rel.expiration), account as Hex, bare as Hex] }), REGISTRY_ABI)).error,
    "Unauthorized",
  );
});

t("F-N2: a Base mint writes the holder for Base's coin type only, never ETH's (60)", async () => {
  const account = safeAccountAddress(addr(randomKey()));
  const node = await mint(label(), account);
  const base = await read<string>(D.registry, REGISTRY_ABI, "addr", [node, BASE_COIN_TYPE]);
  const eth = await read<string>(D.registry, REGISTRY_ABI, "addr", [node, 60n]);
  assert.equal(base.toLowerCase(), account.toLowerCase());
  // A Safe's address on Ethereum is an undeployed twin: money sent there waits on a key the account
  // may have removed. Holder-only records mean a line written at mint could never be taken back.
  assert.equal(eth, "0x");
});
