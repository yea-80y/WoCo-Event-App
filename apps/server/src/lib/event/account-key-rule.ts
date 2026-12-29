/**
 * Ledger v3: every event of an account is registered under ONE organiser key.
 *
 * On v3 the key belongs to the account (`setAccountKey`), and every event naming the account
 * follows it. Until an account sets one, each event follows the key its own registration
 * named, and removing a passkey records only ONE of those as spent. An account with events
 * under two keys would leave the other usable by the removed device, so our sponsor never
 * sends the registration that would make a second one.
 *
 *  - The account key, read at `safe` and at `latest`: the same and set, the registration must
 *    name it; different, a move is landing (or being reorganised away) and it waits.
 *  - Never set: the account has never rotated, so the binding is at generation 0. An owner of
 *    the account must have named the key (a signed-in session alone can bind any key it
 *    holds), and it is the one every earlier registration of ours gave this account's events.
 *  - Not readable: refused. Publishing can wait; a wrong key cannot be taken back.
 *
 * `check + send + landing` runs one at a time per account in this process: two first
 * registrations together would each find no earlier key.
 */

import { recoverOrganiserKeyOwner } from "@woco/shared";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";
import { KEY_RING_ANCHOR_ADDRESS } from "@woco/shared/keyring/anchor";
import { readSafeAccountState, type SafeAccountState, type SafeBlockTag } from "@woco/shared/safe/account-state";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { newOwnerRefusal } from "@woco/shared/safe/calls";
import type { VerifyDelegationResult } from "@woco/shared";
import { isAccountSession } from "../auth/account-kind.js";
import { getChainRpcUrl, type EventContractTarget } from "../chain/event-contract.js";
import { platformKeyAddresses } from "../chain/ledger2-relay-chain.js";
import { registrationKeysOf } from "../chain/registration-keys.js";
import { noteRotationWithoutKey } from "./onchain-registry.js";

const ZERO = `0x${"0".repeat(40)}`;

export type AccountKeyRefusal =
  /** The organiser is not one of our accounts, so it could never move its key. */
  | "not_account"
  /** A key no account of ours derives: the account itself, an owner, a contract, a platform key. */
  | "not_a_key"
  /** The account's key is changing onchain right now. */
  | "moving"
  /** Not the key the account's events are under. */
  | "mismatch"
  /** No owner of the account signed for this key. */
  | "owner_unproven"
  /** The account has rotated without its key moving: every event it registers would follow the old one. */
  | "rotated_without_key"
  | "unavailable";

export class AccountKeyRuleError extends Error {
  constructor(readonly reason: AccountKeyRefusal) {
    super(`organiser key refused: ${reason}`);
    this.name = "AccountKeyRuleError";
  }
}

export interface AccountKeyRequest {
  target: EventContractTarget;
  /** The VERIFIED session parent. */
  organiser: string;
  parentKind: VerifyDelegationResult["parentKind"];
  /** What `checkOrganiserKeyBinding` proved: the key, at the account's current generation. */
  key: string;
  gen: number;
  /** The key ring that generation was read from (64 hex), null for none. */
  ring: string | null;
  /** The owner's signature over the key (`buildOrganiserKeyOwnerMessage`), as sent. */
  ownerSig: unknown;
}

export interface AccountKeyDeps {
  isOurAccount(kind: AccountKeyRequest["parentKind"]): boolean;
  readState(target: EventContractTarget, account: string, tag: SafeBlockTag): Promise<SafeAccountState>;
  registrationKeysOf(target: EventContractTarget, organiser: string): Promise<string[]>;
  platformKeys(): string[];
}

const liveDeps: AccountKeyDeps = {
  isOurAccount: (kind) => isAccountSession(ACCOUNT_STACK, kind),
  readState: (t, account, tag) =>
    readSafeAccountState(getChainRpcUrl(t.chainId), account, KEY_RING_ANCHOR_ADDRESS, fetch, undefined, undefined, t.address, tag),
  registrationKeysOf: (t, organiser) => registrationKeysOf(t, organiser),
  platformKeys: platformKeyAddresses,
};

/** `${chain}:${ledger}:${organiser}` -> the key of a registration that landed here: a node behind would not show it yet. */
const landed = new Map<string, string>();
const queues = new Map<string, Promise<unknown>>();

/** Whether `owner` controls the account in this read. With no code yet, only the key it is created from does. */
function controls(s: SafeAccountState, account: string, owner: string): boolean {
  return s.deployed ? s.owners.includes(owner) : safeAccountAddress(owner) === account;
}

async function refusal(r: AccountKeyRequest, lane: string, deps: AccountKeyDeps): Promise<AccountKeyRefusal | null> {
  if (!deps.isOurAccount(r.parentKind)) return "not_account";
  const pins = { keyRing: KEY_RING_ANCHOR_ADDRESS, ledger2: r.target.address };
  if (newOwnerRefusal(r.organiser, r.key, pins) !== null || deps.platformKeys().includes(r.key)) return "not_a_key";

  let safe: SafeAccountState, latest: SafeAccountState;
  try {
    [safe, latest] = await Promise.all([deps.readState(r.target, r.organiser, "safe"), deps.readState(r.target, r.organiser, "latest")]);
  } catch (err) {
    console.error(`[account-key] ${r.organiser}: account not readable (${(err as Error)?.name ?? "error"})`);
    return "unavailable";
  }
  if (!safe.accountKey || !latest.accountKey) return "unavailable";
  if (latest.owners.includes(r.key) || safe.owners.includes(r.key)) return "not_a_key";
  if (safe.accountKey.key !== latest.accountKey.key || safe.accountKey.epoch !== latest.accountKey.epoch) return "moving";
  if (latest.accountKey.key !== ZERO) return latest.accountKey.key === r.key ? null : "mismatch";

  if (r.gen !== 0) {
    // One operation moves the ring and sets the account key. So an account read that does not
    // name the ring this generation came from is a node behind, and its zero key proves nothing.
    if (safe.ring !== r.ring || latest.ring !== r.ring) return "moving";
    noteRotationWithoutKey(r.organiser);
    return "rotated_without_key";
  }
  const statement = { chainId: r.target.chainId, ledger: r.target.address.toLowerCase(), account: r.organiser, gen: r.gen, key: r.key };
  const owner = recoverOrganiserKeyOwner(statement, r.ownerSig);
  if (!owner || !controls(safe, r.organiser, owner) || !controls(latest, r.organiser, owner)) return "owner_unproven";
  let earlier: string[];
  try {
    earlier = await deps.registrationKeysOf(r.target, r.organiser);
  } catch (err) {
    console.error(`[account-key] ${r.organiser}: earlier registrations not readable (${(err as Error)?.name ?? "error"})`);
    return "unavailable";
  }
  const here = landed.get(lane);
  return [...earlier, ...(here ? [here] : [])].every((k) => k === r.key) ? null : "mismatch";
}

/**
 * Run `send` (the registration, to its landing) if the rule allows this key for this
 * account, one at a time per account. Throws {@link AccountKeyRuleError} when it does not.
 */
export async function registerUnderAccountKey<T>(
  req: AccountKeyRequest,
  send: () => Promise<T>,
  deps: AccountKeyDeps = liveDeps,
): Promise<T> {
  const r = { ...req, organiser: req.organiser.toLowerCase(), key: req.key.toLowerCase() };
  const lane = `${r.target.chainId}:${r.target.address.toLowerCase()}:${r.organiser}`;
  const run = (queues.get(lane) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const no = await refusal(r, lane, deps);
      if (no) throw new AccountKeyRuleError(no);
      // From here a broadcast may land whatever `send` answers, so the key counts as used.
      landed.set(lane, r.key);
      return send();
    });
  queues.set(lane, run);
  try {
    return await run;
  } finally {
    if (queues.get(lane) === run) queues.delete(lane);
  }
}

export function _resetAccountKeyRuleForTests(): void {
  landed.clear();
  queues.clear();
}
