/**
 * An in-memory Safe account on an in-memory EntryPoint, for the Phase 3 client tests: it applies
 * the DECODED calls with Safe's own reverts (GS204 already an owner, GS205 wrong prev, GS201 the
 * last owner, StaleRing) and refuses at validation as the EntryPoint does (AA10 initCode for a
 * deployed sender, AA22 expired, AA24 not an owner's signature, AA25 nonce). A reverted op lands
 * with success = false and spends its nonce. The real contracts are exercised on the Base fork
 * (apps/web/test-fork); this model is what makes the flow tests and mutation runs fast.
 */
import { safeAccountAddress } from "@woco/shared/safe/account";
import type { SafeAccountState } from "@woco/shared/safe/account-state";
import { decodeSafeAccountCall, SAFE_SENTINEL, type SafeCallPins } from "@woco/shared/safe/calls";
import { anchorToRingRef } from "@woco/shared/keyring/anchor";
import { entryPointUserOpHash, recoverSafeOpSigner, type SafeOperation } from "@woco/shared/safe/safe-op";
import { safeOpMaxCost } from "@woco/shared/safe/sponsorship";
import { SAFE_4337_MODULE_ADDRESS, SAFE_L2_SINGLETON_ADDRESS } from "@woco/shared/safe/stack";
import type { SafeAccountEnv, SafeDeviceMarks, SafeGas, SafeOpTransport, SponsoredSafeOpTransport } from "../src/lib/auth/safe-account.js";

export const TEST_PAYMASTER = "0x00000000000000000000000000000000000ba7e5";
export const TEST_LEDGER = "0x00000000000000000000000000000000000ed9e2";
export const TEST_KEY_RING = "0x00000000000000000000000000000000000a11c3";
export const PINS: SafeCallPins = { keyRing: TEST_KEY_RING, ledger2: TEST_LEDGER };

const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

export interface Sim {
  deployed: boolean;
  owners: string[];
  threshold: number;
  nonce: bigint;
  ring: string | null;
  block: number;
  timestamp: number;
  modules: string[];
  fallbackHandler: string;
  guard: string;
  singleton: string;
  /** Ledger v3's account key for this account (zero = never set), its epoch, and every key it ever set. */
  accountKey: string | null;
  accountKeyEpoch: number;
  usedAccountKeys: string[];
}

export type OpEvent = { kind: "estimate" | "sponsor" | "send" | "mine"; nonce?: bigint };

export class FakeSafeChain {
  sim: Sim;
  readonly account: string;
  readonly mempool: { op: SafeOperation; signature: string; hash: string }[] = [];
  readonly receipts = new Map<string, { success: boolean; block: number }>();
  readonly log: OpEvent[] = [];
  /** Answers queued for the next reads (a lagging replica, a failure). */
  readonly readQueue: (SafeAccountState | Error)[] = [];
  /** Mine at send (a bundler that includes at once). */
  autoMine = true;
  /** Make `send` throw (the op is still in the mempool unless `dropOnSend`). */
  sendThrows = false;
  dropOnSend = false;
  /** Receipts the transport will not find (an indexer behind). */
  hideReceipts = false;
  sponsorPaymaster = TEST_PAYMASTER;
  gas: SafeGas = { verificationGasLimit: 300_000n, callGasLimit: 200_000n, preVerificationGas: 60_000n, maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1_000n };
  /** What `sponsor` returns beyond the paymaster bytes (a transport trying to steer the op). */
  sponsorExtra: Record<string, unknown> = {};
  readonly refusals: string[] = [];
  /**
   * Self-pay (Phase 4c), as EntryPoint v0.7 counts it for an op with no paymaster: the Safe pays
   * `prefund - deposit` at validation (AA21 when short), the fee is taken from the deposit at the
   * price min(max fee, tip + base fee) - the whole max fee when they are equal - and the rest of the
   * prefund stays as the deposit. A sponsored op touches none of these.
   */
  balanceWei = 0n;
  depositWei = 0n;
  baseFee = 5_000_000n;
  /** Every landed op's UserOperationEvent. */
  readonly events: { hash: string; sender: string; paymaster: string; nonce: bigint; success: boolean; actualGasCost: bigint; block: number }[] = [];
  /** What this chain's calls decode against, and its env's pins: `ledger2: null` = Base before 5c. */
  pins: SafeCallPins = PINS;

  constructor(readonly firstOwner: string, init: Partial<Sim> = {}) {
    this.account = safeAccountAddress(firstOwner);
    this.sim = {
      deployed: false,
      owners: [],
      threshold: 0,
      nonce: 0n,
      ring: null,
      block: 1_000,
      timestamp: 1_800_000_000,
      modules: [],
      fallbackHandler: word("0x"),
      guard: word("0x"),
      singleton: word("0x"),
      accountKey: null,
      accountKeyEpoch: 0,
      usedAccountKeys: [],
      ...init,
    };
    if (init.deployed) {
      this.deploy(init.owners ?? [firstOwner]);
      if (init.threshold !== undefined) this.sim.threshold = init.threshold;
    }
  }

  /** Deploy as the factory would (anyone may), owners in list order. */
  deploy(owners: string[] = [this.firstOwner]): void {
    Object.assign(this.sim, {
      deployed: true,
      owners: owners.map((o) => o.toLowerCase()),
      threshold: 1,
      modules: [SAFE_4337_MODULE_ADDRESS],
      fallbackHandler: word(SAFE_4337_MODULE_ADDRESS),
      guard: word("0x"),
      singleton: word(SAFE_L2_SINGLETON_ADDRESS),
    });
  }

  state(): SafeAccountState {
    const s = this.sim;
    return {
      chainId: 8453,
      block: s.block,
      timestamp: s.timestamp,
      deployed: s.deployed,
      owners: [...s.owners],
      threshold: s.threshold,
      modules: [...s.modules],
      moduleNext: s.deployed ? SAFE_SENTINEL : `0x${"0".repeat(40)}`,
      fallbackHandler: s.fallbackHandler,
      guard: s.guard,
      singleton: s.singleton,
      nonce: s.nonce,
      ring: s.ring,
      // The ledger is read in the same call, as the live env does with a ledger pinned (5b4b).
      accountKey: this.pins.ledger2 ? { key: s.accountKey ?? `0x${"0".repeat(40)}`, epoch: BigInt(s.accountKeyEpoch) } : null,
    };
  }

  advance(seconds: number, blocks = 1): void {
    this.sim.timestamp += seconds;
    this.sim.block += blocks;
  }

  /** Validate then execute every op in the mempool, in order, in one block. */
  mine(): void {
    this.log.push({ kind: "mine" });
    this.advance(2);
    const pending = this.mempool.splice(0);
    for (const { op, signature, hash } of pending) {
      const why = this.validate(op, signature);
      if (why) {
        this.refusals.push(why);
        continue;
      }
      const selfPaid = op.paymasterAndData === "0x";
      const prefund = selfPaid ? safeOpMaxCost(op) : 0n;
      if (selfPaid) {
        const missing = prefund > this.depositWei ? prefund - this.depositWei : 0n;
        if (this.balanceWei < missing) {
          this.refusals.push("AA21 didn't pay prefund");
          continue;
        }
        this.balanceWei -= missing;
        this.depositWei += missing - prefund;
      }
      if (op.initCode !== "0x") this.deploy([this.firstOwner]);
      this.sim.nonce++;
      const before = structuredClone(this.sim);
      let success = true;
      try {
        this.execute(op);
      } catch (e) {
        success = false;
        this.refusals.push((e as Error).message);
        Object.assign(this.sim, before, { nonce: this.sim.nonce, block: this.sim.block, timestamp: this.sim.timestamp });
      }
      let actualGasCost = 0n;
      if (selfPaid) {
        const price = op.maxFeePerGas === op.maxPriorityFeePerGas ? op.maxFeePerGas : op.maxPriorityFeePerGas + this.baseFee < op.maxFeePerGas ? op.maxPriorityFeePerGas + this.baseFee : op.maxFeePerGas;
        // Half of each limit used, PVG in full, 10% of the unused call gas as the penalty.
        const used = op.preVerificationGas + op.verificationGasLimit / 2n + op.callGasLimit / 2n + op.callGasLimit / 20n;
        actualGasCost = used * price > prefund ? prefund : used * price;
        this.depositWei += prefund - actualGasCost;
      }
      this.receipts.set(hash, { success, block: this.sim.block });
      this.events.push({ hash, sender: op.safe, paymaster: selfPaid ? `0x${"0".repeat(40)}` : op.paymasterAndData.slice(0, 42), nonce: op.nonce, success, actualGasCost, block: this.sim.block });
    }
  }

  private validate(op: SafeOperation, signature: string): string | null {
    if (op.safe !== this.account) return "AA20 wrong account";
    if (op.initCode !== "0x" && this.sim.deployed) return "AA10 sender already constructed";
    if (op.initCode === "0x" && !this.sim.deployed) return "AA20 account not deployed";
    if (op.nonce !== this.sim.nonce) return "AA25 invalid account nonce";
    if (this.sim.timestamp > op.validUntil || this.sim.timestamp <= op.validAfter) return "AA22 expired or not due";
    const signer = recoverSafeOpSigner(op, 8453, `0x${signature.slice(26)}`);
    const owners = this.sim.deployed ? this.sim.owners : [this.firstOwner.toLowerCase()];
    if (signer === null || !owners.includes(signer)) return "AA24 signature error";
    return null;
  }

  private execute(op: SafeOperation): void {
    const calls = decodeSafeAccountCall(op.safe, op.callData, this.pins);
    const s = this.sim;
    for (const c of calls) {
      switch (c.fn) {
        case "addOwner":
          if (s.owners.includes(c.owner)) throw new Error("GS204");
          s.owners.unshift(c.owner);
          break;
        case "removeOwner": {
          const i = s.owners.indexOf(c.owner);
          const prev = i === 0 ? SAFE_SENTINEL : s.owners[i - 1];
          if (i < 0 || prev !== c.prev) throw new Error("GS205");
          if (s.owners.length - 1 < s.threshold) throw new Error("GS201");
          s.owners.splice(i, 1);
          break;
        }
        case "swapOwner": {
          const i = s.owners.indexOf(c.oldOwner);
          const prev = i === 0 ? SAFE_SENTINEL : s.owners[i - 1];
          if (i < 0 || prev !== c.prev) throw new Error("GS205");
          if (s.owners.includes(c.newOwner)) throw new Error("GS204");
          s.owners[i] = c.newOwner;
          break;
        }
        case "setRing": {
          const prev = anchorToRingRef(c.prev);
          if (prev !== s.ring) throw new Error("StaleRing");
          s.ring = anchorToRingRef(c.next);
          break;
        }
        case "setAccountKey":
          // Ledger v3: the same key is a no-op; a key ever set before reverts (the account's own exempt).
          if (c.key === s.accountKey) break;
          if (c.key !== this.account && s.usedAccountKeys.includes(c.key)) throw new Error("KeyAlreadyUsed");
          if (c.key !== this.account) s.usedAccountKeys.push(c.key);
          s.accountKey = c.key;
          s.accountKeyEpoch++;
          break;
      }
    }
  }

  transport(): SponsoredSafeOpTransport {
    return {
      payer: "sponsor",
      estimate: async (op) => {
        this.log.push({ kind: "estimate", nonce: op.nonce });
        return { ...this.gas };
      },
      sponsor: async (op) => {
        this.log.push({ kind: "sponsor", nonce: op.nonce });
        const pad = `${this.sponsorPaymaster}${(50_000).toString(16).padStart(32, "0")}${(0).toString(16).padStart(32, "0")}`;
        return { paymasterAndData: pad, ...this.sponsorExtra } as { paymasterAndData: string };
      },
      send: async (op, signature) => {
        this.log.push({ kind: "send", nonce: op.nonce });
        if (!this.dropOnSend) this.mempool.push({ op, signature, hash: entryPointUserOpHash(op, 8453) });
        if (this.autoMine && !this.dropOnSend) this.mine();
        if (this.sendThrows) throw new Error("bundler: socket hang up");
      },
      receipt: async (hash) => (this.hideReceipts ? null : (this.receipts.get(hash) ?? null)),
    };
  }

  /** A full env over this chain; its transport is this chain's sponsored one unless `over` gives another. */
  env<T extends SafeOpTransport = SponsoredSafeOpTransport>(
    over: Partial<Omit<SafeAccountEnv, "transport">> & { transport?: T } = {},
    marks: SafeDeviceMarks = memoryMarks(),
  ): SafeAccountEnv & { transport: T } {
    return {
      readState: async () => {
        const next = this.readQueue.shift();
        if (next instanceof Error) throw next;
        return next ?? this.state();
      },
      transport: this.transport(),
      pins: this.pins,
      paymasters: [TEST_PAYMASTER],
      marks,
      now: () => this.sim.timestamp,
      sleep: async () => this.advance(4),
      receiptTimeoutMs: 0,
      pollMs: 4_000,
      outcomeMaxWaitMs: 15 * 60_000,
      ...over,
    } as SafeAccountEnv & { transport: T };
  }
}

export function memoryMarks(): SafeDeviceMarks & { floors: Map<string, number>; deployed: Set<string> } {
  const floors = new Map<string, number>();
  const deployed = new Set<string>();
  return {
    floors,
    deployed,
    floor: (a) => floors.get(a) ?? null,
    raiseFloor: (a, b) => floors.set(a, Math.max(floors.get(a) ?? 0, b)),
    seenDeployed: (a) => deployed.has(a),
    markDeployed: (a) => deployed.add(a),
  };
}
