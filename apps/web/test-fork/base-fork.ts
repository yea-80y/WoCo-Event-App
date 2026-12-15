/**
 * A Base fork for the Safe client's execution tests (Phase 3, Fable tests 1-13). TEST ONLY.
 *
 * anvil forks Base (`SAFE_FORK_RPC`, default the public endpoint; `SAFE_FORK_BLOCK` pins a block,
 * default latest), so the REAL Safe 1.4.1 + Safe4337Module 0.3.0 + EntryPoint v0.7 +
 * MultiSendCallOnly + the ERC-6492 validator run every op. Four stand-ins are installed with
 * anvil_setCode: WoCoKeyRing at its anchor address (runtime read from Arbitrum, `SAFE_FORK_ARB_RPC`;
 * it has no constructor state), a ledger2 stand-in that stores its caller (ledger2 is not on Base
 * yet), a paymaster that accepts every op (deposited in the EntryPoint), and a guard that says yes
 * to everything. Execution is checked here; bundler acceptance is not (Phase 4's gate).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { decodeErrorResult, decodeEventLog, encodeFunctionData, parseAbi, type Hex } from "viem";
import { KEY_RING_ANCHOR_ADDRESS } from "@woco/shared/keyring/anchor";
import { safeAccountAddress, safeFactoryData } from "@woco/shared/safe/account";
import { readSafeAccountState, type SafeBlockTag } from "@woco/shared/safe/account-state";
import type { SafeCallPins } from "@woco/shared/safe/calls";
import { entryPointUserOpHash, type SafeOperation } from "@woco/shared/safe/safe-op";
import { ENTRY_POINT_V07_ADDRESS, SAFE_PROXY_FACTORY_ADDRESS } from "@woco/shared/safe/stack";
import type { SafeAccountEnv, SafeGas, SafeOpTransport, SafeOwnerSigner, SafeReceipt, SelfPaySafeOpTransport, SponsoredSafeOpTransport } from "../src/lib/auth/safe-account.js";
import { appOwnerSigner } from "../src/lib/auth/safe-account.js";
import type { SelfPayAsk } from "../src/lib/auth/safe-selfpay-copy.js";
import { selfPayFees, selfPayFundsReader } from "../src/lib/auth/safe-selfpay-transport.js";
import { memoryMarks } from "../test/fake-safe-chain.js";

export const FORK_PAYMASTER = "0x00000000000000000000000000000000000ba7e5";
export const FORK_LEDGER = "0x00000000000000000000000000000000000ed9e2";
export const FORK_GUARD = "0x0000000000000000000000000000000000060a2d";
export const FORK_PINS: SafeCallPins = { keyRing: KEY_RING_ANCHOR_ADDRESS, ledger2: FORK_LEDGER };
/** anvil's first dev account: bundler, beneficiary and gas payer for out-of-EntryPoint changes. */
export const DEV = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const ZERO = "0x0000000000000000000000000000000000000000";

export const EP_ABI = parseAbi([
  "struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }",
  "function handleOps(PackedUserOperation[] ops, address beneficiary)",
  "function depositTo(address account) payable",
  "function getUserOpHash(PackedUserOperation userOp) view returns (bytes32)",
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "error FailedOp(uint256 opIndex, string reason)",
  "error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner)",
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);
export const SAFE_ABI = parseAbi([
  "struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function addOwnerWithThreshold(address owner, uint256 _threshold)",
  "function removeOwner(address prevOwner, address owner, uint256 _threshold)",
  "function enableModule(address module)",
  "function setFallbackHandler(address handler)",
  "function setGuard(address guard)",
  "function approveHash(bytes32 hashToApprove)",
  "function isValidSignature(bytes32 _dataHash, bytes _signature) view returns (bytes4)",
  "function getMessageHashForSafe(address safe, bytes message) view returns (bytes32)",
  "function getOperationHash(PackedUserOperation userOp) view returns (bytes32)",
  "function setRing(bytes32 expectedPrev, bytes32 ring)",
  "function isValidSig(address _signer, bytes32 _hash, bytes _signature) returns (bool)",
  "error Error(string)",
]);

type RpcAnswer = { result?: unknown; error?: { code: number; message: string; data?: unknown } };

/** One UserOperationEvent of a handleOps bundle. */
export interface ForkOpEvent {
  hash: string;
  success: boolean;
  paymaster: string;
  actualGasCost: bigint;
  actualGasUsed: bigint;
  block: number;
}

export class Fork {
  private id = 0;
  /** The block the fork started at: logs are never asked for below it (the public RPC would be). */
  startBlock = 0;
  /** Every op the fork transport handed to the EntryPoint, and what came of it. */
  readonly sent: { hash: string; success: boolean | null; reason?: string }[] = [];
  constructor(
    readonly rpc: string,
    private readonly proc: ChildProcess,
  ) {}

  async raw(method: string, params: unknown[] = []): Promise<RpcAnswer> {
    const r = await fetch(this.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }) });
    return (await r.json()) as RpcAnswer;
  }
  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const a = await this.raw(method, params);
    if (a.error) throw new Error(`${method}: ${a.error.message}`);
    return a.result as T;
  }
  stop(): void {
    this.proc.kill("SIGTERM");
  }

  async timestamp(): Promise<number> {
    const b = await this.call<{ timestamp: string }>("eth_getBlockByNumber", ["latest", false]);
    return Number(b.timestamp);
  }
  /** Mine one block `seconds` after the latest. */
  async mine(seconds = 2): Promise<void> {
    await this.call("evm_setNextBlockTimestamp", [(await this.timestamp()) + seconds]);
    await this.call("evm_mine");
  }
  async code(a: string): Promise<string> {
    return this.call<string>("eth_getCode", [a, "latest"]);
  }

  /** eth_call: the return data, or the revert's data (never throws for a revert). */
  async ethCall(to: string, data: Hex, opts: { from?: string; gas?: number } = {}): Promise<{ ok: true; data: Hex } | { ok: false; data: Hex; message: string }> {
    const tx: Record<string, string> = { from: opts.from ?? DEV, to, data };
    if (opts.gas) tx.gas = `0x${opts.gas.toString(16)}`;
    const a = await this.raw("eth_call", [tx, "latest"]);
    if (!a.error) return { ok: true, data: a.result as Hex };
    const d = a.error.data;
    const revert = (typeof d === "string" ? d : typeof d === "object" && d && "data" in d ? String((d as { data: unknown }).data) : "0x") as Hex;
    return { ok: false, data: revert, message: a.error.message };
  }

  /** A mined transaction from an unlocked (dev or impersonated) account; the receipt. */
  async send(from: string, to: string, data: Hex, opts: { value?: bigint; gas?: number } = {}): Promise<{ status: boolean; block: number; gasUsed: bigint; logs: { address: string; topics: Hex[]; data: Hex }[] }> {
    const tx: Record<string, string> = { from, to, data, gas: `0x${(opts.gas ?? 6_000_000).toString(16)}` };
    if (opts.value) tx.value = `0x${opts.value.toString(16)}`;
    const hash = await this.call<string>("eth_sendTransaction", [tx]);
    // anvil answers with the hash before the block is mined.
    for (let i = 0; i < 100; i++) {
      const r = await this.call<{ status: string; blockNumber: string; gasUsed: string; logs: { address: string; topics: Hex[]; data: Hex }[] } | null>("eth_getTransactionReceipt", [hash]);
      if (r) return { status: r.status === "0x1", block: Number(r.blockNumber), gasUsed: BigInt(r.gasUsed), logs: r.logs };
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error(`no receipt for ${hash}`);
  }

  /** handleOps for these ops in ONE bundle: simulated first, and a FailedOp's reason returned unsent. */
  async handleOps(ops: { op: SafeOperation; signature: string }[]): Promise<{ ok: true; block: number; events: ForkOpEvent[] } | { ok: false; reason: string }> {
    const data = encodeFunctionData({ abi: EP_ABI, functionName: "handleOps", args: [ops.map((o) => packed(o.op, o.signature)), DEV] });
    const sim = await this.ethCall(ENTRY_POINT_V07_ADDRESS, data, { gas: 10_000_000 });
    if (!sim.ok) return { ok: false, reason: failedOpReason(sim.data, sim.message) };
    const r = await this.send(DEV, ENTRY_POINT_V07_ADDRESS, data, { gas: 10_000_000 });
    if (!r.status) return { ok: false, reason: "handleOps reverted on chain" };
    const events = r.logs.flatMap((l) => {
      if (l.address.toLowerCase() !== ENTRY_POINT_V07_ADDRESS.toLowerCase()) return [];
      try {
        const e = decodeEventLog({ abi: EP_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
        return e.eventName === "UserOperationEvent"
          ? [{ hash: e.args.userOpHash.toLowerCase(), success: e.args.success, paymaster: e.args.paymaster.toLowerCase(), actualGasCost: e.args.actualGasCost, actualGasUsed: e.args.actualGasUsed, block: r.block }]
          : [];
      } catch {
        return [];
      }
    });
    return { ok: true, block: r.block, events };
  }

  /**
   * A change made OUTSIDE the EntryPoint (its nonce untouched): `execTransaction` signed by an
   * owner key, as another wallet would. Throws unless it executed.
   */
  async execTx(safe: string, ownerKey: Uint8Array, to: string, data: Hex, operation: 0 | 1 = 0): Promise<number> {
    const nonce = BigInt((await this.okCall(safe, encodeFunctionData({ abi: SAFE_ABI, functionName: "nonce" }))) as string);
    const hash = (await this.okCall(
      safe,
      encodeFunctionData({ abi: SAFE_ABI, functionName: "getTransactionHash", args: [to as Hex, 0n, data, operation, 0n, 0n, 0n, ZERO, ZERO, nonce] }),
    )) as Hex;
    const sig = rawSign(hash, ownerKey);
    const r = await this.send(DEV, safe, encodeFunctionData({ abi: SAFE_ABI, functionName: "execTransaction", args: [to as Hex, 0n, data, operation, 0n, 0n, 0n, ZERO, ZERO, sig] }));
    if (!r.status) throw new Error("execTransaction reverted");
    return r.block;
  }

  /** A transaction from an EOA's own address (impersonated, funded): `approveHash` and the like. */
  async sendAs(address: string, to: string, data: Hex): Promise<boolean> {
    await this.call("anvil_impersonateAccount", [address]);
    await this.call("anvil_setBalance", [address, "0xde0b6b3a7640000"]);
    try {
      return (await this.send(address, to, data)).status;
    } finally {
      await this.call("anvil_stopImpersonatingAccount", [address]);
    }
  }

  /** Deploy `firstOwner`'s account through the factory, as anyone may. */
  async deployAccount(firstOwner: string): Promise<string> {
    const r = await this.send(DEV, SAFE_PROXY_FACTORY_ADDRESS, safeFactoryData(firstOwner) as Hex);
    if (!r.status) throw new Error("factory deploy reverted");
    return safeAccountAddress(firstOwner);
  }

  private async okCall(to: string, data: Hex): Promise<Hex> {
    const r = await this.ethCall(to, data);
    if (!r.ok) throw new Error(`eth_call to ${to} reverted: ${r.message}`);
    return r.data;
  }
}

export function packed(op: SafeOperation, signature: string) {
  const u128 = (n: bigint) => n.toString(16).padStart(32, "0");
  return {
    sender: op.safe as Hex,
    nonce: op.nonce,
    initCode: op.initCode as Hex,
    callData: op.callData as Hex,
    accountGasLimits: `0x${u128(op.verificationGasLimit)}${u128(op.callGasLimit)}` as Hex,
    preVerificationGas: op.preVerificationGas,
    gasFees: `0x${u128(op.maxPriorityFeePerGas)}${u128(op.maxFeePerGas)}` as Hex,
    paymasterAndData: op.paymasterAndData as Hex,
    signature: signature as Hex,
  };
}

/** The EntryPoint's FailedOp reason ("AA25 invalid account nonce"), or Error(string), or the RPC message. */
export function failedOpReason(data: Hex, message: string): string {
  for (const abi of [EP_ABI, SAFE_ABI]) {
    try {
      const e = decodeErrorResult({ abi, data });
      if (e.errorName === "FailedOp" || e.errorName === "FailedOpWithRevert") return String(e.args[1]);
      if (e.errorName === "Error") return String(e.args[0]);
    } catch {
      /* next */
    }
  }
  return message;
}

/** r || s || v (27/28) over a 32-byte hash, no prefix: an owner's ECDSA signature as Safe reads it. */
export function rawSign(hash: string, key: Uint8Array): Hex {
  const sig = secp256k1.sign(hexToBytes(hash.slice(2)), key, { prehash: false, format: "recovered" });
  return `0x${bytesToHex(sig.subarray(1))}${(sig[0]! + 27).toString(16)}` as Hex;
}

export function randomKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** anvil on PATH, or null (the fork tests then skip). */
export function anvilAvailable(): boolean {
  return spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0;
}

export async function startBaseFork(): Promise<Fork> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const args = ["--fork-url", process.env.SAFE_FORK_RPC ?? "https://mainnet.base.org", "--port", String(port), "--silent"];
  if (process.env.SAFE_FORK_BLOCK) args.push("--fork-block-number", process.env.SAFE_FORK_BLOCK);
  const proc = spawn("anvil", args, { stdio: "ignore" });
  const f = new Fork(`http://127.0.0.1:${port}`, proc);
  try {
    for (let i = 0; ; i++) {
      try {
        if ((await f.call<string>("eth_chainId")) === "0x2105") break;
        throw new Error("not Base");
      } catch (e) {
        if (i > 120) throw new Error(`anvil did not come up: ${String(e)}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    f.startBlock = Number(await f.call<string>("eth_blockNumber"));
    await install(f);
    return f;
  } catch (e) {
    f.stop(); // a live child would keep the test process from ever exiting
    throw e;
  }
}

async function install(f: Fork): Promise<void> {
  const arb = await fetch(process.env.SAFE_FORK_ARB_RPC ?? "https://arb1.arbitrum.io/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [KEY_RING_ANCHOR_ADDRESS, "latest"] }),
  });
  const ringCode = ((await arb.json()) as { result: string }).result;
  if (!ringCode || ringCode.length < 100) throw new Error("could not read WoCoKeyRing's runtime from Arbitrum");
  await f.call("anvil_setCode", [KEY_RING_ANCHOR_ADDRESS, ringCode]);
  // CALLER PUSH0 SSTORE, then RETURN 64 zero bytes: stores who called, and answers accountKey as (0, 0).
  await f.call("anvil_setCode", [FORK_LEDGER, "0x335f5560405ff3"]);
  await f.call("anvil_setCode", [FORK_PAYMASTER, "0x604060005260606000f3"]); // returns (context "", validationData 0)
  await f.call("anvil_setCode", [FORK_GUARD, "0x600160005260206000f3"]); // returns true to anything
  const dep = await f.send(DEV, ENTRY_POINT_V07_ADDRESS, encodeFunctionData({ abi: EP_ABI, functionName: "depositTo", args: [FORK_PAYMASTER] }), { value: 10n ** 18n });
  if (!dep.status) throw new Error("paymaster deposit failed");
}

export interface ForkEnvExtras {
  /** Drop the next send on the floor (a bundler that took it and lost it). */
  dropNext: boolean;
  /** The device clock follows the chain unless a test skews it. */
  skew: number;
}

/** handleOps for one op, as a bundler would hand it on; `extras.dropNext` loses it instead. */
function forkSend(f: Fork, extras: ForkEnvExtras): SafeOpTransport["send"] {
  return async (op, signature) => {
    if (extras.dropNext) {
      extras.dropNext = false;
      f.sent.push({ hash: entryPointUserOpHash(op, 8453), success: null, reason: "dropped" });
      return;
    }
    const r = await f.handleOps([{ op, signature }]);
    if (!r.ok) {
      f.sent.push({ hash: entryPointUserOpHash(op, 8453), success: null, reason: r.reason });
      throw new Error(r.reason);
    }
    for (const e of r.events) f.sent.push(e);
  };
}

/** The op's UserOperationEvent on the fork, with its fee. */
export async function forkReceipt(f: Fork, hash: string): Promise<SafeReceipt | null> {
  const logs = await f.call<{ topics: Hex[]; data: Hex; blockNumber: string }[]>("eth_getLogs", [
    { address: ENTRY_POINT_V07_ADDRESS, topics: [null, hash], fromBlock: `0x${(f.startBlock + 1).toString(16)}`, toBlock: "latest" },
  ]);
  for (const l of logs) {
    try {
      const e = decodeEventLog({ abi: EP_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (e.eventName === "UserOperationEvent") return { success: e.args.success, block: Number(l.blockNumber), actualGasCost: e.args.actualGasCost };
    } catch {
      /* another event */
    }
  }
  return null;
}

function forkBaseEnv<T extends SafeOpTransport>(f: Fork, transport: T, extras: ForkEnvExtras, over: Partial<SafeAccountEnv>, startNow = Math.floor(Date.now() / 1000)) {
  let chainNow = startNow;
  const env = {
    readState: async (a: string, _floor?: number, tag: SafeBlockTag = "latest") => {
      // As the live env: the pinned ledger's account key in the same call. anvil's `safe` is latest less
      // `--slots-in-an-epoch` (32): a removal's wait (5b4b-1b) reads it; the device clock follows the head only.
      const s = await readSafeAccountState(f.rpc, a, FORK_PINS.keyRing, fetch, undefined, undefined, FORK_PINS.ledger2, tag);
      if (tag === "latest") chainNow = s.timestamp;
      return s;
    },
    transport,
    pins: FORK_PINS,
    paymasters: [FORK_PAYMASTER],
    marks: memoryMarks(),
    now: () => chainNow + extras.skew,
    sleep: async () => {
      await f.mine(30);
    },
    receiptTimeoutMs: 0,
    pollMs: 4_000,
    outcomeMaxWaitMs: 4_000 * 20,
    ...over,
  } as SafeAccountEnv & { transport: T };
  return Object.assign(env, { extras, chainNow: () => chainNow });
}

/** Gas for a self-paid op on the fork: within the self-pay ceilings, the fee from the fork's own head. */
export const SELF_PAY_FORK_GAS = { firstOpVerification: 600_000n, verification: 150_000n, call: 200_000n, preVerification: 60_000n };

/**
 * A pipeline env over the fork that pays for itself (Phase 4c): no paymaster, the EntryPoint takes
 * the prefund from the Safe as on Base, the funds read is the REAL one (Multicall3 on the fork), and
 * every ask is recorded and answered yes unless `confirm` says otherwise. Its device clock starts at
 * the fork's (mined blocks run the fork ahead of the wall clock, and the ask's deadline is timed
 * on the device clock).
 */
export async function selfPayForkEnv(f: Fork, over: Partial<SafeAccountEnv> = {}, confirm: (a: SelfPayAsk) => Promise<boolean> = async () => true) {
  const extras: ForkEnvExtras = { dropNext: false, skew: 0 };
  const asks: SelfPayAsk[] = [];
  const transport: SelfPaySafeOpTransport = {
    payer: "account",
    async estimate(op): Promise<SafeGas> {
      const b = await f.call<{ baseFeePerGas: string }>("eth_getBlockByNumber", ["latest", false]);
      const fees = selfPayFees(BigInt(b.baseFeePerGas), null, []);
      return {
        verificationGasLimit: op.initCode === "0x" ? SELF_PAY_FORK_GAS.verification : SELF_PAY_FORK_GAS.firstOpVerification,
        callGasLimit: SELF_PAY_FORK_GAS.call,
        preVerificationGas: SELF_PAY_FORK_GAS.preVerification,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
      };
    },
    send: forkSend(f, extras),
    receipt: (hash) => forkReceipt(f, hash),
  };
  const env = forkBaseEnv(f, transport, extras, {
    paymasters: [],
    selfPay: {
      readFunds: selfPayFundsReader(f.rpc),
      confirm: async (a) => {
        asks.push(a);
        return confirm(a);
      },
    },
    ...over,
  }, await f.timestamp());
  return Object.assign(env, { asks });
}

/** A pipeline env over the fork: the real one-read, the EntryPoint through handleOps, the test paymaster. */
export function forkEnv(f: Fork, over: Partial<SafeAccountEnv> = {}) {
  const extras: ForkEnvExtras = { dropNext: false, skew: 0 };
  const transport: SponsoredSafeOpTransport = {
    payer: "sponsor",
    async estimate(op): Promise<SafeGas> {
      const b = await f.call<{ baseFeePerGas: string }>("eth_getBlockByNumber", ["latest", false]);
      const base = BigInt(b.baseFeePerGas);
      return {
        verificationGasLimit: op.initCode === "0x" ? 300_000n : 1_000_000n,
        callGasLimit: 400_000n,
        preVerificationGas: 60_000n,
        maxPriorityFeePerGas: 1_000_000n,
        maxFeePerGas: base * 2n + 1_000_000n,
      };
    },
    async sponsor() {
      return { paymasterAndData: `${FORK_PAYMASTER}${(100_000).toString(16).padStart(32, "0")}${"0".repeat(32)}` };
    },
    send: forkSend(f, extras),
    receipt: (hash) => forkReceipt(f, hash),
  };
  return forkBaseEnv(f, transport, extras, over);
}

/** The app's owner signer for `key`, bound to `account`, its clock the env's. */
export function forkSigner(key: Uint8Array, account: string, env: SafeAccountEnv): SafeOwnerSigner {
  return appOwnerSigner(key, account, FORK_PINS, () => env.now());
}
