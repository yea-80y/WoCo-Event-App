/**
 * The Safe stack WoCo accounts are built from: Safe 1.4.1 (L2 singleton) driven through
 * ERC-4337 by Safe4337Module 0.3.0 on EntryPoint v0.7.
 *
 * WHY EVERY VALUE HERE IS FROZEN. An account's address is CREATE2 over the factory, the
 * singleton and the setup call, and the setup names the module. Change one of them and every
 * counterfactual account moves to an address nobody has funded, named or bound a passkey to.
 * `test/safe/account.test.ts` pins addresses taken from the factory itself on Base.
 *
 * Addresses are the same on every chain these contracts are deployed to (deterministic
 * deployment). The code hashes are keccak256 of `eth_getCode` on Base (8453), taken 2026-12-02
 * and matched to the published deployments (woco-ops `phase0-base-pins-20261202.md`): a health
 * check or a deploy step compares against these, never against whatever is at the address.
 */

import { ENTRY_POINT_V07_ADDRESS } from "../kernel/chain.js";

export { ENTRY_POINT_V07_ADDRESS };

/** SafeL2 1.4.1 singleton (`safe-deployments` v1.4.1 `safe_l2.json`). L2 so indexers see each execution as an event. */
export const SAFE_L2_SINGLETON_ADDRESS = "0x29fcb43b46531bca003ddc8fcb67ffe91900c762" as const;

/** SafeProxyFactory 1.4.1. */
export const SAFE_PROXY_FACTORY_ADDRESS = "0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec67" as const;

/**
 * Safe4337Module 0.3.0. Both an enabled module (the EntryPoint executes through it) and the
 * Safe's fallback handler: it extends CompatibilityFallbackHandler, so the account keeps
 * ERC-1271 `isValidSignature` without a second handler. It is also the EIP-712
 * `verifyingContract` of every SafeOp. Accepts EntryPoint v0.7 only (compiled in).
 */
export const SAFE_4337_MODULE_ADDRESS = "0x75cf11467937ce3f2f357ce24ffc3dbf8fd5c226" as const;

/** SafeModuleSetup 0.3.0: delegatecalled once from `setup` to enable the 4337 module. */
export const SAFE_MODULE_SETUP_ADDRESS = "0x2dd68b007b46fbe91b9a7c3eda5a7a1063cb5b47" as const;

/** MultiSendCallOnly 1.4.1: the ONLY contract an account op may delegatecall (batches). */
export const MULTI_SEND_CALL_ONLY_ADDRESS = "0x9641d764fc13c8b624c04430c7356c1c7c8102e2" as const;

/**
 * The ONE chain a WoCo account's owners are read on: Base. The same address exists on every
 * chain these contracts are on, and its FIRST key controls it wherever it was never changed,
 * so everything WoCo binds to an account (sessions, names, the key ring, roles) is decided
 * here only (Fable, Phase 1 sign-off 2026-12-02).
 */
export const SAFE_ACCOUNT_CHAIN_ID = 8453 as const;

/**
 * The most ways in a WoCo account holds - passkeys, an email sign-in, recovery codes (WoCo's limit,
 * not Safe's): the client refuses an ADD past it, but for a recovery's ({@link MAX_RECOVERY_OWNERS}). Removals
 * work at any count the owner read accepts (`SAFE_MAX_OWNERS`, 32), so an account someone pushed past
 * it can still shrink (Fable, Phase 3 consult rule 9). Moved here from `kernel/co-owners.ts`, which
 * re-exports it until the reset.
 */
export const MAX_CO_OWNERS = 10;

/**
 * The most an ordinary add may leave (two doors, plan check 12-29 Q7): the last slot is kept free for
 * recovering with a code, whose first step puts a fresh passkey on the account BEFORE the dead one goes.
 * Whatever kind of key is added: every passkey account is asked for a code, and a rule that had to read
 * which keys are codes could be wrong. Only a code being replaced (its removal follows in the same press)
 * uses the last slot; a recovery has {@link MAX_RECOVERY_OWNERS}.
 */
export const MAX_ORDINARY_OWNERS = MAX_CO_OWNERS - 1;

/**
 * The most ways in an account holds while someone gets back in with a code (owner 12-30): two past
 * {@link MAX_CO_OWNERS}, so an account filled to it - a Replace whose removal never ran - still lets its owner in,
 * and lets them try again after a first try stopped half way. The HARD limit: `planAddOwner`, the sponsor, the device
 * records and the key ring's parser all hold this one, since none of them can tell a recovery's add from another; the
 * app stops every other add at 9 or 10 itself. A ring of 12 at the last generation is 126,551 of its 163,840 bytes.
 */
export const MAX_RECOVERY_OWNERS = MAX_CO_OWNERS + 2;

/** keccak256 of each contract's runtime code on Base (8453), 2026-12-02. */
export const SAFE_STACK_CODE_HASHES: Readonly<Record<string, string>> = Object.freeze({
  [SAFE_L2_SINGLETON_ADDRESS]: "0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff",
  [SAFE_PROXY_FACTORY_ADDRESS]: "0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317",
  [SAFE_4337_MODULE_ADDRESS]: "0x2aea997c4e3cf0e2f333025372e219abcfde81c21fc2f8fb066414a5685dd3e0",
  [SAFE_MODULE_SETUP_ADDRESS]: "0xaf2d170bb766d2773c3fa88717f5b3599827478074d3767d1dee55e5c2f3fbcb",
  [MULTI_SEND_CALL_ONLY_ADDRESS]: "0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939",
  [ENTRY_POINT_V07_ADDRESS.toLowerCase()]: "0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58",
});

/**
 * keccak256 of a deployed SafeProxy 1.4.1's runtime code (171 bytes), read from a WoCo-shaped account
 * on Base (2026-12-03). With `masterCopy()` (answered by the proxy itself, never by the singleton)
 * equal to the L2 singleton, it is how the server tells an account it will pay for from code that
 * only answers like a Safe (Fable Phase 4 rule 8).
 */
export const SAFE_PROXY_RUNTIME_HASH = "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c" as const;

/**
 * `SafeProxyFactory.proxyCreationCode()` (the SafeProxy 1.4.1 creation code, 486 bytes), read
 * from the factory on Base. Part of every account address: CREATE2 hashes it with the
 * singleton. Its keccak256 is pinned in the test.
 */
export const SAFE_PROXY_CREATION_CODE =
  "0x608060405234801561001057600080fd5b506040516101e63803806101e68339818101604052602081101561003357600080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ffffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004018080602001828103825260228152602001806101c46022913960400191505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff021916908373ffffffffffffffffffffffffffffffffffffffff1602179055505060ab806101196000396000f3fe608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033496e76616c69642073696e676c65746f6e20616464726573732070726f7669646564" as const;
