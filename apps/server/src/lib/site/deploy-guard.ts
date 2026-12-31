/**
 * One deploy at a time per site or event page, on this server (#943).
 *
 * A deploy resolves its pointer feed's next index BEFORE it uploads the
 * collection, so that a refusal there costs nothing. That index is then held for
 * the whole upload. Two deploys of the same feed overlapping in that window would
 * resolve the same index, and the second update would land on a taken one -
 * which keeps the first's bytes and still answers 201 (#186), while its response
 * reports its own build. This server resolves every one of those indices (it
 * writes the platform-signed updates and hands the client-owned ones their
 * index), so refusing the overlap here closes the window. No waiting: the second
 * request is told to try again once the first is done.
 */
import { hexToBytes } from "@noble/hashes/utils.js";
import { beeFeedUpdateIdentifier, calculateSocAddress } from "@woco/shared";

const inFlight = new Set<string>();

export const DEPLOY_IN_PROGRESS_CODE = "DEPLOY_IN_PROGRESS";
export const DEPLOY_IN_PROGRESS_MESSAGE = "This is already being published - wait for it to finish, then try again.";

/** One update of a page's own feed, which its organiser's browser signs. */
export interface FeedUpdate {
  owner: string;
  topic: string;
  index: number;
}

const ownerHex = (owner: string) => owner.replace(/^0x/, "").toLowerCase();

/** Where that update is stored, 64-hex: only its owner's signature can put anything there. */
export const updateAddress = ({ owner, topic, index }: FeedUpdate): string =>
  Buffer.from(calculateSocAddress(beeFeedUpdateIdentifier(topic, index), hexToBytes(ownerHex(owner)))).toString("hex");

/**
 * How long a deploy that handed its pointer index to the CLIENT keeps the key: the client signs
 * and posts that index a second or two after the response, so a second deploy resolving in that
 * gap would get the same index (Fable sign-off on #946, F1). Its update being stored ends it.
 */
export const CLIENT_POINTER_HOLD_MS = 10_000;

const awaited = new Map<string, () => void>();
/** By feed: the index after the last update signed for one of this server's deploys. */
const nextByFeed = new Map<string, bigint>();
const feedOf = ({ owner, topic }: Pick<FeedUpdate, "owner" | "topic">) => `${ownerHex(owner)}:${topic}`;

/**
 * Claim `key` for one deploy: the release function, or null when one is running.
 * `release(update)` keeps the key claimed until the browser's `update` is stored, or its time is up.
 */
export function beginDeploy(key: string): ((update?: FeedUpdate) => void) | null {
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  let released = false;
  return (update) => {
    if (released) return;
    released = true;
    if (!update) return void inFlight.delete(key);
    const address = updateAddress(update);
    const free = () => {
      clearTimeout(timer);
      awaited.delete(address);
      inFlight.delete(key);
    };
    const timer = setTimeout(free, CLIENT_POINTER_HOLD_MS);
    timer.unref();
    awaited.set(address, () => {
      nextByFeed.set(feedOf(update), BigInt(update.index) + 1n);
      free();
    });
  };
}

/** The browser's update at `address` is stored: the next deploy of its page may go. */
export const updateSigned = (address: string): void => awaited.get(address)?.();

/** The index a deploy signs next: what the lookup found, never one this server has just seen taken. */
export function nextIndexOf(feed: Pick<FeedUpdate, "owner" | "topic">, found: bigint): bigint {
  const next = nextByFeed.get(feedOf(feed)) ?? 0n;
  return next > found ? next : found;
}
