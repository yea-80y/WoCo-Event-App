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

export const PUBLISHED_SINCE_CODE = "PUBLISHED_SINCE";
export const PUBLISHED_SINCE_MESSAGE = "This page was published again meanwhile, in another tab or on another device, so this version did not go out. Publish again to put it online.";

/** One update of a page's own feed, which its organiser's browser signs. */
export interface FeedUpdate {
  owner: string;
  topic: string;
  index: number;
  /** The build it moves the page to, once that is recorded (page-signed.ts). */
  build?: { manifest: string; latestRef: string; words: string; dest: "woco" | "etherna" };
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

/** By address: the last update handed to a browser to sign there, stored since or not, whether or not its hold is over. */
const handedOut = new Map<string, { update: FeedUpdate; free: () => void; stored?: boolean }>();
/** Far more than are published at once. The page of one dropped is published once more than it had to be. */
const HANDED_OUT_MAX = 1_000;

/**
 * How long the index after a stored update is the least a deploy is given, whatever its lookup says.
 * A lookup is behind for seconds. Kept for good, it would write every later update of a page past
 * one that storage lost, and no reader of a feed looks beyond a gap.
 */
export const TAKEN_MS = 2 * 60_000;
const takenByFeed = new Map<string, { next: bigint; at: number }>();
const feedOf = ({ owner, topic }: Pick<FeedUpdate, "owner" | "topic">) => `${ownerHex(owner)}:${topic}`;

/**
 * Claim `key` for one deploy: the release function, or null when one is running.
 * `release(update)` keeps the key claimed until the browser's `update` is stored, or its time is up.
 */
export function beginDeploy(key: string): ((update?: FeedUpdate) => void) | null {
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  let held = true;
  // Once: by then the key may be another deploy's.
  const free = () => {
    if (held) inFlight.delete(key);
    held = false;
  };
  let released = false;
  return (update) => {
    if (released) return;
    released = true;
    if (!update) return free();
    const timer = setTimeout(free, CLIENT_POINTER_HOLD_MS);
    timer.unref();
    handedOut.set(updateAddress(update), { update, free: () => (clearTimeout(timer), free()) });
    if (handedOut.size > HANDED_OUT_MAX) handedOut.delete(handedOut.keys().next().value!);
  };
}

/**
 * The one build an update at `address` may move its page to, if this server handed that update out.
 * A signature slower than the hold finds its number given to a later publish, and storage may keep
 * whichever comes last: the page would go back to the older build, with nobody told.
 */
export const buildExpectedAt = (address: string): string | undefined => handedOut.get(address)?.update.build?.latestRef;

/** The browser's update at `address` was stored: the next deploy of its page may go. Which update, if one was waited for. */
export function updateTaken(address: string): FeedUpdate | undefined {
  const waited = handedOut.get(address);
  if (!waited || waited.stored) return undefined;
  waited.stored = true;
  takenByFeed.set(feedOf(waited.update), { next: BigInt(waited.update.index) + 1n, at: Date.now() });
  waited.free();
  return waited.update;
}

/** That update turns out not to be there: its number is the next one's, or the feed would have a gap. */
export function updateLost(update: FeedUpdate): void {
  if (takenByFeed.get(feedOf(update))?.next === BigInt(update.index) + 1n) takenByFeed.delete(feedOf(update));
}

/** The index a deploy signs next: what the lookup found, or the one after an update this server has just seen stored. */
export function nextIndexOf(feed: Pick<FeedUpdate, "owner" | "topic">, found: bigint): bigint {
  const taken = takenByFeed.get(feedOf(feed));
  if (!taken) return found;
  if (found < taken.next && Date.now() - taken.at < TAKEN_MS) return taken.next;
  takenByFeed.delete(feedOf(feed));
  return found;
}
