/**
 * After a registration on a ledger that keeps one organiser key per account (version 3): is the event really this
 * account's, under this account's key? Read from the chain here, never taken from the server's answer - the key an
 * event names holds its terms and its tickets.
 */

import type { EventFeed } from "@woco/shared";
import { ShownError } from "../shown-error.js";

export const NOT_YOUR_KEY = "these tickets are controlled by a key that isn't yours. Please don't share this event, and contact support.";

export const KEY_NOT_READ = "we couldn't check these tickets onchain yet. Nothing is lost - please try again in a minute.";

/** Reads in all, each wait a second longer than the last: 15 s for a node that is behind. */
const TRIES = 6;

export type RegisteredRead = () => Promise<{ organiser: string; organiserKey: string } | null | undefined>;

/**
 * Throws when the event names another account or another key, and when it cannot be read: an id nobody has registered
 * yet reads the same as a node that is behind, and it could still be registered under another key. Trying again is
 * safe: a registration that landed is adopted, never sent twice.
 */
export async function requireOwnKey(
  mine: { organiser: string; key: string },
  read: RegisteredRead,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  for (let attempt = 0; attempt < TRIES; attempt++) {
    if (attempt > 0) await wait(1000 * attempt);
    const at = await read().catch(() => null);
    if (!at) continue;
    if (at.organiser.toLowerCase() === mine.organiser.toLowerCase() && at.organiserKey.toLowerCase() === mine.key.toLowerCase()) return;
    throw new ShownError(NOT_YOUR_KEY);
  }
  throw new ShownError(KEY_NOT_READ);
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
