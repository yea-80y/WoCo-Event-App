/**
 * Whether the ticket wallet is stuck. Its transactions run in the order of their numbers, so one the
 * network lost holds up every mint signed after it, and each of those orders ends in a refund.
 */

import { chainFault } from "./mint-proof.js";

const STUCK_MS = 2 * 60_000;

interface Account {
  chainId: number;
  address: string;
  /** The highest number handed to a node. */
  sent: number;
  /** The chain's own count, the highest seen: a node behind may say less. It is the number everything waits for. Null = never read. */
  count: number | null;
  since: number;
  /** When it was last read: a chain nobody could ask is not a stuck one. */
  read: number;
}
const accounts = new Map<string, Account>();

/** A transaction with this number was handed to a node, whatever the node said. */
export function noteSponsorSent(chainId: number, address: string, nonce: number, now = Date.now()): void {
  const key = `${chainId}:${address.toLowerCase()}`;
  const a = accounts.get(key);
  if (!a) {
    accounts.set(key, { chainId, address, sent: nonce, count: null, since: now, read: 0 });
    return;
  }
  // Nothing was waiting: the wait begins now.
  if (a.count !== null && a.count > a.sent) a.since = now;
  a.sent = Math.max(a.sent, nonce);
}

/** Never throws. A count that cannot be read changes nothing. */
export async function checkSponsorAccounts(countOf: (chainId: number, address: string) => Promise<number>, now: () => number = Date.now): Promise<void> {
  for (const a of accounts.values()) {
    if (a.count !== null && a.count > a.sent) continue;
    try {
      const count = await countOf(a.chainId, a.address);
      a.read = now();
      if (a.count === null || count > a.count) {
        a.count = count;
        a.since = a.read;
      }
    } catch (err) {
      console.warn(`[sponsor-account] chain ${a.chainId}: its count could not be read:`, chainFault(err));
    }
  }
}

/** `stuckAt`: the number the chain is waiting for. Account numbers are public on the chain. */
export function sponsorAccountHealth(): { ok: boolean; stuckAt: number | null } {
  const stuck = [...accounts.values()].find((a) => a.count !== null && a.count <= a.sent && a.read - a.since > STUCK_MS);
  return { ok: !stuck, stuckAt: stuck ? stuck.count : null };
}

export function __forgetAccountsForTests(): void {
  accounts.clear();
}
