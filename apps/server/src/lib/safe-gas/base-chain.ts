/**
 * The Base reads the Safe sponsorship makes on OUR RPC, never the bundler's (Phase 4 rules 7-8, 22,
 * 27): the account's state, its proxy code and `masterCopy()`, the paymaster's `signers()`, the
 * EntryPoint's `UserOperationEvent` logs, and the code-hash / deposit probes for health.
 */

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { KEY_RING_ANCHOR_ADDRESS } from "@woco/shared/keyring/anchor";
import { readSafeAccountState, type SafeAccountState } from "@woco/shared/safe/account-state";
import { ENTRY_POINT_V07_ADDRESS, SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { getChainRpcUrl } from "../chain/event-contract.js";
import { jsonRpc, type JsonRpcOptions } from "./json-rpc.js";

/** keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"). */
export const USER_OPERATION_EVENT_TOPIC = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";

const MASTER_COPY_SELECTOR = "0xa619486e";
const SIGNERS_SELECTOR = `0x${bytesToHex(keccak_256(new TextEncoder().encode("signers(address)"))).slice(0, 8)}`;
const BALANCE_OF_SELECTOR = "0x70a08231";
const ADDRESS = /^0x[0-9a-f]{40}$/;
const WORD = /^0x[0-9a-f]{64}$/;

export interface SafeGasChain {
  readState(account: string): Promise<SafeAccountState>;
  /** keccak256 of the code at `block`, or null when `wantCode` is false; `masterCopy()` always, at `block`. */
  proxy(account: string, block: number, wantCode: boolean): Promise<{ codeHash: string | null; masterCopy: string }>;
  isPaymasterSigner(paymaster: string, signer: string): Promise<boolean>;
  /** Raw `eth_getLogs` answer for `UserOperationEvent` with topic1 = `userOpHash`, from `fromBlock` to latest. */
  userOpLogs(userOpHash: string, fromBlock: number): Promise<unknown>;
  codeHash(address: string): Promise<string>;
  entryPointDeposit(account: string): Promise<bigint>;
}

const word = (hexNo0x: string) => hexNo0x.padStart(64, "0");
const blockTag = (block: number) => {
  if (!Number.isSafeInteger(block) || block <= 0) throw new Error("base read: bad block");
  return `0x${block.toString(16)}`;
};

function wordOf(v: unknown, what: string): string {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (!WORD.test(s)) throw new Error(`base read: ${what} is not one word`);
  return s;
}

export function baseChain(rpcUrl: string = getChainRpcUrl(SAFE_ACCOUNT_CHAIN_ID), doFetch: typeof fetch = fetch): SafeGasChain {
  const opts: JsonRpcOptions = { timeoutMs: 8_000, maxBytes: 256 * 1024, doFetch };
  const call = (method: string, params: unknown[]) => jsonRpc(rpcUrl, method, params, opts);
  const ethCallWord = async (to: string, data: string, tag: string, what: string) => wordOf(await call("eth_call", [{ to, data }, tag]), what);
  return {
    readState: (account) => readSafeAccountState(rpcUrl, account, KEY_RING_ANCHOR_ADDRESS, doFetch),

    async proxy(account, block, wantCode) {
      if (!ADDRESS.test(account)) throw new Error("base read: not an address");
      const tag = blockTag(block);
      const [code, master] = await Promise.all([
        wantCode ? call("eth_getCode", [account, tag]) : Promise.resolve(null),
        ethCallWord(account, MASTER_COPY_SELECTOR, tag, "masterCopy"),
      ]);
      let codeHash: string | null = null;
      if (wantCode) {
        if (typeof code !== "string" || !/^0x(?:[0-9a-f]{2})*$/i.test(code)) throw new Error("base read: code is not bytes");
        codeHash = `0x${bytesToHex(keccak_256(hexToBytes(code.slice(2))))}`;
      }
      if (!/^0x0{24}/.test(master)) throw new Error("base read: masterCopy is not an address");
      return { codeHash, masterCopy: `0x${master.slice(26)}` };
    },

    async isPaymasterSigner(paymaster, signer) {
      if (!ADDRESS.test(paymaster) || !ADDRESS.test(signer)) return false;
      const w = await ethCallWord(paymaster, `${SIGNERS_SELECTOR}${word(signer.slice(2))}`, "latest", "signers");
      return BigInt(w) === 1n;
    },

    userOpLogs(userOpHash, fromBlock) {
      if (!WORD.test(userOpHash)) throw new Error("base read: not a userOpHash");
      return call("eth_getLogs", [
        { address: ENTRY_POINT_V07_ADDRESS, topics: [USER_OPERATION_EVENT_TOPIC, userOpHash], fromBlock: blockTag(fromBlock), toBlock: "latest" },
      ]);
    },

    async codeHash(address) {
      const code = await call("eth_getCode", [address, "latest"]);
      if (typeof code !== "string" || !/^0x(?:[0-9a-f]{2})*$/i.test(code)) throw new Error("base read: code is not bytes");
      return `0x${bytesToHex(keccak_256(hexToBytes(code.slice(2))))}`;
    },

    async entryPointDeposit(account) {
      return BigInt(await ethCallWord(ENTRY_POINT_V07_ADDRESS, `${BALANCE_OF_SELECTOR}${word(account.toLowerCase().slice(2))}`, "latest", "deposit"));
    },
  };
}
