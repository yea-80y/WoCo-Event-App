/**
 * After a registration on a ledger that keeps one organiser key per account (version 3): is the event really this
 * account's, under this account's key? Read from the chain here, never taken from the server's answer - the key an
 * event names holds its terms and its tickets.
 */

import type { EventFeed } from "@woco/shared";
import { ShownError } from "../shown-error.js";

export const NOT_YOUR_KEY = "these tickets are controlled by a key that isn't yours. Please don't share this event, and contact support.";

export type RegisteredRead = () => Promise<{ organiser: string; organiserKey: string } | null | undefined>;

/**
 * Throws when the event names another account or another key. An event that cannot be read after three tries goes on:
 * the server refuses a key no owner of the account signed for, a node may be a few blocks behind, and the dashboard
 * compares the key again before it signs any change.
 */
export async function requireOwnKey(
  mine: { organiser: string; key: string },
  read: RegisteredRead,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await wait(1000 * attempt);
    const at = await read().catch(() => null);
    if (!at) continue;
    if (at.organiser.toLowerCase() === mine.organiser.toLowerCase() && at.organiserKey.toLowerCase() === mine.key.toLowerCase()) return;
    throw new ShownError(NOT_YOUR_KEY);
  }
  console.warn("[publish] could not read the event's key onchain just now");
}

/**
 * `feed` naming only the onchain ids in `checked` (by series id). The organiser signs the server's copy of the feed,
 * and that copy could name an event other than the one whose key was read back.
 */
export function withCheckedIds(feed: EventFeed, checked: ReadonlyMap<string, string>): EventFeed {
  return {
    ...feed,
    series: feed.series.map(({ onChainEventId: _named, ...s }) => {
      const id = checked.get(s.seriesId);
      return id ? { ...s, onChainEventId: id } : s;
    }),
  };
}

/** `requireOwnKey` for `onChainEventId` on this build's ledger. */
export async function requireOwnKeyOnChain(onChainEventId: string, mine: { organiser: string; key: string }): Promise<void> {
  const { liveLedger2ClientIO: io } = await import("./organiser-changes-live.js");
  const ledger = await io.deployment();
  await requireOwnKey(mine, async () => ledger && (await io.readSeries(ledger.address, [onChainEventId]))[0]);
}
