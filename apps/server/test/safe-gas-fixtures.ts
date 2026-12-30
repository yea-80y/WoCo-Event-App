/**
 * Fixtures for the Safe sponsorship tests (Phase 4): a Base read that answers what each test sets, and
 * a bundler that signs its sponsorships the way Pimlico's paymaster does (the eth-signed verifying
 * hash), so the policy's own checks run against real signatures.
 */

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { safeAccountAddress } from "@woco/shared/safe/account";
import type { SafeAccountState } from "@woco/shared/safe/account-state";
import { encodeSafeAccountCall, type SafeAccountCall, type SafeCallPins } from "@woco/shared/safe/calls";
import { encodeSafeOpSignature, entryPointUserOpHash, signSafeOp, type SafeOperation } from "@woco/shared/safe/safe-op";
import { paymasterVerifyingHash, SAFE_PAYMASTER_ADDRESS } from "@woco/shared/safe/sponsorship";
import { SAFE_4337_MODULE_ADDRESS, SAFE_L2_SINGLETON_ADDRESS, SAFE_PROXY_RUNTIME_HASH } from "@woco/shared/safe/stack";
import { BundlerError, type BundlerFees, type BundlerSponsorship, type SafeBundler, type UnpackedUserOp } from "../src/lib/safe-gas/bundler.js";
import type { SafeGasChain } from "../src/lib/safe-gas/base-chain.js";
import type { MonthlyChanges, MonthlyFile, MonthlyRows } from "../src/lib/safe-gas/monthly-changes.js";
import { liveMonthlyChanges, SafeSponsorPolicy, type SafeSponsorDeps, type SponsorCaller } from "../src/lib/safe-gas/policy.js";

export const addressOf = (key: Uint8Array) => privateKeyToAddress(`0x${bytesToHex(key)}`).toLowerCase();

export const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
export const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
export const K3 = hexToBytes("5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
export const PM_KEY = hexToBytes("7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
export const A1 = addressOf(K1);
export const A2 = addressOf(K2);
export const A3 = addressOf(K3);
export const PM_SIGNER = addressOf(PM_KEY);
export const ORG_KEY = "0x00000000000000000000000000000000000002a9";
export const TEST_LEDGER = "0x00000000000000000000000000000000000ed9e2";
export const TEST_KEY_RING = "0x00000000000000000000000000000000000a11c3";
export const PINS: SafeCallPins = { keyRing: TEST_KEY_RING, ledger2: TEST_LEDGER };
/** The account A1 created. */
export const ACCOUNT = safeAccountAddress(A1).toLowerCase();
export const NOW_S = 1_800_000_000;
export const NOW_MS = NOW_S * 1000;
export const IP = "198.51.100.7";

export const ref = (n: number) => n.toString(16).padStart(64, "0");
export const b32 = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
const u128 = (n: bigint) => n.toString(16).padStart(32, "0");
const hex6 = (n: number) => n.toString(16).padStart(12, "0");

export function deployedState(over: Partial<SafeAccountState> = {}): SafeAccountState {
  return {
    chainId: 8453,
    block: 1_000,
    timestamp: NOW_S,
    deployed: true,
    owners: [A1],
    threshold: 1,
    modules: [SAFE_4337_MODULE_ADDRESS],
    moduleNext: `0x${"0".repeat(39)}1`,
    fallbackHandler: word(SAFE_4337_MODULE_ADDRESS),
    guard: `0x${"0".repeat(64)}`,
    singleton: word(SAFE_L2_SINGLETON_ADDRESS),
    nonce: 5n,
    ring: ref(1),
    ...over,
  };
}

export function undeployedState(over: Partial<SafeAccountState> = {}): SafeAccountState {
  return deployedState({
    deployed: false,
    owners: [],
    threshold: 0,
    modules: [],
    fallbackHandler: `0x${"0".repeat(64)}`,
    singleton: `0x${"0".repeat(64)}`,
    nonce: 0n,
    ring: null,
    ...over,
  });
}

export class FakeChain implements SafeGasChain {
  state: SafeAccountState | Error = deployedState();
  code: string = SAFE_PROXY_RUNTIME_HASH;
  master: string = SAFE_L2_SINGLETON_ADDRESS;
  signers = new Set<string>([PM_SIGNER]);
  logs: unknown = [];
  logsError = false;
  readonly counts = { readState: 0, proxy: 0, proxyCode: 0, signers: 0, logs: 0 };

  async readState(): Promise<SafeAccountState> {
    this.counts.readState++;
    if (this.state instanceof Error) throw this.state;
    return this.state;
  }
  async proxy(_a: string, _b: number, wantCode: boolean) {
    this.counts.proxy++;
    if (wantCode) this.counts.proxyCode++;
    return { codeHash: wantCode ? this.code : null, masterCopy: this.master };
  }
  async isPaymasterSigner(_p: string, s: string) {
    this.counts.signers++;
    return this.signers.has(s);
  }
  async userOpLogs() {
    this.counts.logs++;
    if (this.logsError) throw new Error("rpc down");
    return this.logs;
  }
  async codeHash() {
    return "0x00";
  }
  async entryPointDeposit() {
    return 0n;
  }
}

/** The SafeOperation an unpacked op stands for (`gas` and `paymasterAndData` where the op has none yet). */
export function opFromUnpacked(u: UnpackedUserOp, fill?: { gas: BundlerSponsorship; paymasterAndData: string }): SafeOperation {
  const n = (v: string | undefined, d: bigint) => (v === undefined || v === "0x0" ? d : BigInt(v));
  return {
    safe: u.sender,
    nonce: BigInt(u.nonce),
    initCode: u.factory ? `${u.factory}${(u.factoryData ?? "0x").slice(2)}` : "0x",
    callData: u.callData,
    verificationGasLimit: n(u.verificationGasLimit, fill?.gas.verificationGasLimit ?? 0n),
    callGasLimit: n(u.callGasLimit, fill?.gas.callGasLimit ?? 0n),
    preVerificationGas: n(u.preVerificationGas, fill?.gas.preVerificationGas ?? 0n),
    maxPriorityFeePerGas: BigInt(u.maxPriorityFeePerGas),
    maxFeePerGas: BigInt(u.maxFeePerGas),
    paymasterAndData:
      fill?.paymasterAndData ??
      (u.paymaster ? `${u.paymaster}${u128(BigInt(u.paymasterVerificationGasLimit!))}${u128(BigInt(u.paymasterPostOpGasLimit!))}${(u.paymasterData ?? "0x").slice(2)}` : "0x"),
    validAfter: 0,
    validUntil: 0,
  };
}

/** Eth-signed (`\x19Ethereum Signed Message:\n32`) signature over a 32-byte hash, r || s || v, as the paymaster checks it. */
export async function ethSignHash(hash: string, key: Uint8Array): Promise<string> {
  return (await privateKeyToAccount(`0x${bytesToHex(key)}`).signMessage({ message: { raw: hexToBytes(hash.slice(2)) } })).toLowerCase();
}

export class FakeBundler implements SafeBundler {
  feeAnswer: BundlerFees | Error = { maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n };
  feeCalls = 0;
  gas = { verificationGasLimit: 120_000n, callGasLimit: 90_000n, preVerificationGas: 50_000n, pmVerification: 35_470n, pmPostOp: 1n };
  paymaster: string = SAFE_PAYMASTER_ADDRESS;
  mode = "00";
  validity = 600;
  validAfterOffset: number | null = null;
  signKey: Uint8Array = PM_KEY;
  /** Change the paymasterData Pimlico returns, after signing. */
  mutateData: ((data: string) => string) | null = null;
  sponsorError: BundlerError | null = null;
  sendError: BundlerError | null = null;
  sendHash: string | null = null;
  /** Holds every send until released (concurrency tests). */
  sendGate: Promise<void> | null = null;
  readonly sponsored: UnpackedUserOp[] = [];
  readonly sent: UnpackedUserOp[] = [];

  chainError: BundlerError | null = null;
  /** Calls that reached the "bundler": like PimlicoBundler, a good answer is remembered unless forced. */
  chainCalls = 0;
  private chainChecked = false;

  constructor(private readonly now: () => number) {}

  async checkChain(force = false): Promise<void> {
    if (this.chainChecked && !force) return;
    this.chainCalls++;
    if (this.chainError) throw this.chainError;
    this.chainChecked = true;
  }

  async fees(): Promise<BundlerFees> {
    await this.checkChain();
    this.feeCalls++;
    if (this.feeAnswer instanceof Error) throw this.feeAnswer;
    return this.feeAnswer;
  }

  async sponsor(u: UnpackedUserOp): Promise<BundlerSponsorship> {
    await this.checkChain();
    this.sponsored.push(u);
    if (this.sponsorError) throw this.sponsorError;
    const nowS = Math.floor(this.now() / 1000);
    const until = nowS + this.validity;
    const after = this.validAfterOffset === null ? 0 : nowS + this.validAfterOffset;
    const head = `${this.paymaster}${u128(this.gas.pmVerification)}${u128(this.gas.pmPostOp)}${this.mode}${hex6(until)}${hex6(after)}`;
    const gas: BundlerSponsorship = {
      verificationGasLimit: this.gas.verificationGasLimit,
      callGasLimit: this.gas.callGasLimit,
      preVerificationGas: this.gas.preVerificationGas,
      paymaster: this.paymaster,
      paymasterVerificationGasLimit: this.gas.pmVerification,
      paymasterPostOpGasLimit: this.gas.pmPostOp,
      paymasterData: "0x",
    };
    const op = opFromUnpacked(u, { gas, paymasterAndData: `${head}${"00".repeat(65)}` });
    const sig = await ethSignHash(paymasterVerifyingHash(op, 8453), this.signKey);
    let data = `0x${head.slice(106)}${sig.slice(2)}`;
    if (this.mutateData) data = this.mutateData(data);
    return { ...gas, paymasterData: data };
  }

  async send(u: UnpackedUserOp): Promise<string> {
    await this.checkChain();
    this.sent.push(u);
    if (this.sendGate) await this.sendGate;
    if (this.sendError) throw this.sendError;
    return this.sendHash ?? entryPointUserOpHash({ ...opFromUnpacked(u) }, 8453);
  }
}
export interface Harness {
  policy: SafeSponsorPolicy;
  chain: FakeChain;
  bundler: FakeBundler;
  unlocked: { value: boolean; throws: boolean; before: boolean };
  mark: { ok: boolean; calls: string[]; unlocked: boolean[] };
  clock: { ms: number };
  caller: SponsorCaller;
}

/** The live monthly limits over a file in memory. */
export function monthlyInMemory(file: MonthlyFile = memoryFile()): MonthlyChanges {
  return liveMonthlyChanges(file);
}

export function memoryFile(): MonthlyFile & { json: string } {
  const f = {
    json: "{}",
    load: () => JSON.parse(f.json) as MonthlyRows,
    save: (rows: MonthlyRows) => ((f.json = JSON.stringify(rows)), true),
  };
  return f;
}

export function harness(over: Partial<SafeSponsorDeps> = {}): Harness {
  const clock = { ms: NOW_MS };
  const chain = new FakeChain();
  const bundler = new FakeBundler(() => clock.ms);
  const unlocked = { value: true, throws: false, before: false };
  const mark = { ok: true, calls: [] as string[], unlocked: [] as boolean[] };
  const policy = new SafeSponsorPolicy({
    chain,
    bundler,
    isUnlocked: async () => {
      if (unlocked.throws) throw new Error("gate down");
      return unlocked.value;
    },
    wasUnlocked: () => unlocked.before,
    noteSponsored: (a, opts) => {
      mark.calls.push(a);
      mark.unlocked.push(opts.unlocked);
      return mark.ok;
    },
    pins: PINS,
    monthly: monthlyInMemory(),
    nowMs: () => clock.ms,
    ...over,
  });
  return { policy, chain, bundler, unlocked, mark, clock, caller: { parentAddress: ACCOUNT, delegationSigner: A1, ip: IP } };
}

/** A sponsor body for `calls` against the harness account. */
export function body(calls: readonly SafeAccountCall[], over: Record<string, unknown> = {}, account = ACCOUNT, pins: SafeCallPins = PINS): Record<string, unknown> {
  return {
    sender: account,
    nonce: "5",
    initCode: "0x",
    callData: encodeSafeAccountCall(account, calls, pins),
    validUntil: NOW_S + 180,
    ...over,
  };
}

/** The owner's `userOp.signature` for the op a sponsor answer describes, as the client signs it. */
export function ownerSignature(
  req: Record<string, unknown>,
  answer: { paymasterAndData: string; gas: Record<string, string> },
  key: Uint8Array,
  times: { validAfter?: number; validUntil?: number } = {},
): { op: SafeOperation; signature: string } {
  const op: SafeOperation = {
    safe: req.sender as string,
    nonce: BigInt(req.nonce as string),
    initCode: req.initCode as string,
    callData: req.callData as string,
    verificationGasLimit: BigInt(answer.gas.verificationGasLimit!),
    callGasLimit: BigInt(answer.gas.callGasLimit!),
    preVerificationGas: BigInt(answer.gas.preVerificationGas!),
    maxPriorityFeePerGas: BigInt(answer.gas.maxPriorityFeePerGas!),
    maxFeePerGas: BigInt(answer.gas.maxFeePerGas!),
    paymasterAndData: answer.paymasterAndData,
    validAfter: times.validAfter ?? 0,
    validUntil: times.validUntil ?? (req.validUntil as number),
  };
  const raw = signSafeOp(op, 8453, key);
  return { op, signature: encodeSafeOpSignature(op, 8453, [raw]) };
}
