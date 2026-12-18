/**
 * The live Swarm I/O behind the account's names list (`claim-name.ts`, `own-names-source.ts`): the
 * `names` feed family's route, THOROUGH reads only, and saves that target the version a thorough read
 * proved next and read the bytes back (`writeAtNextVersion`). Lazy: the feed code loads on first use.
 *
 * Thorough because a list stamped on Etherna reaches our bee minutes later: a read that trusted our
 * gateway would answer the PREVIOUS version as clean, and a name claimed a moment ago would be missing
 * (Fable 12-15, Q5). Saves for one signer take turns across this browser's tabs (a Web Lock); across
 * devices the read-back is the guard.
 */
import type { ContentFeedResult, ContentFeedSigner, ContentFeedWriteBase } from "../swarm/content-feed.js";
import { FEED_ROUTES } from "../swarm/gateways.js";
import { withWebLock } from "../utils/web-lock.js";

const ROUTE = FEED_ROUTES.names;

/** One save of the list may hold the lock this long: it reads the chain, writes, reads back and may retry. */
export const NAMES_SAVE_LOCK_MS = 120_000;

/** Between 0.5 and 3 s, at random: two writers that met at one version part before trying again. */
export function namesSaveBackoffMs(random: () => number = Math.random): number {
  return 500 + Math.floor(random() * 2_500);
}

export interface NamesFeedIO {
  /** The list's head under `owner` (the content-feed signer), read thoroughly, and the version a save goes to. */
  readBase(owner: string, topic: string): Promise<ContentFeedWriteBase<unknown>>;
  /** One exact version, read thoroughly: to build past a head that will never read. */
  readAt(owner: string, topic: string, version: number): Promise<ContentFeedResult<unknown>>;
  /**
   * Save what `build` makes from the head, at the next version, and read it back. `build` runs again on a
   * newer head when another writer took the version first. Throws when the head cannot be read.
   */
  write(args: {
    signer: ContentFeedSigner;
    topic: string;
    base: ContentFeedWriteBase<unknown>;
    build: (read: ContentFeedResult<unknown>) => unknown;
  }): Promise<"verified" | "unconfirmed">;
  /** Run `job` while no other save for `signer` runs in this browser. */
  exclusive<T>(signer: string, job: () => Promise<T>): Promise<T>;
}

export const liveNamesFeedIO: NamesFeedIO = {
  async readBase(owner, topic) {
    const { readContentFeedWriteBase } = await import("../swarm/content-feed.js");
    return readContentFeedWriteBase(owner, topic, { route: ROUTE, skipLegacy: true });
  },
  async readAt(owner, topic, version) {
    const { readContentFeedAtVersion } = await import("../swarm/content-feed.js");
    return readContentFeedAtVersion(owner, topic, version, { route: ROUTE, thorough: true });
  },
  async write({ signer, topic, base, build }) {
    const { writeAtNextVersion } = await import("../swarm/verified-write.js");
    const { written } = await writeAtNextVersion({
      signerPrivKey: signer.privKey,
      ownerAddress: signer.address,
      topic,
      route: ROUTE,
      skipLegacy: true,
      base,
      build,
      // Not what the person sees: the entry points (`claim-name.ts`) put their own words on any refused save,
      // which for a claim must say nothing was claimed.
      inconclusive: "Your names list could not be read just now - try again in a moment.",
      onSuperseded: () => new Promise((resolve) => setTimeout(resolve, namesSaveBackoffMs())),
    });
    return written.status === "verified" ? "verified" : "unconfirmed";
  },
  exclusive(signer, job) {
    return withWebLock(`woco:names:save:${signer.toLowerCase()}`, job, {
      timeoutMs: NAMES_SAVE_LOCK_MS,
      timeoutMessage: "Saving your names list took too long - try again in a moment.",
    });
  },
};
