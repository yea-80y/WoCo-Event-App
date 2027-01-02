/**
 * When a published page has moved to its latest build. Its organiser's browser signs the update that
 * moves it, and this server stores it - but storage keeps the first update it was given at a number
 * and answers a second one the same way, and it can lose one it accepted. So the update is read
 * back from where it was put, and only when it names this build is the record given the words of it.
 * Until then the page is behind, and is published again. (That the rest of the network has it by then
 * is not known.)
 */
import { Topic } from "@ethersphere/bee-js";
import { mantarayNodeAddress } from "@woco/shared/swarm/mantaray";
import { nameTargetFor, recordNameTarget } from "../sub-ens/name-targets.js";
import { feedSources, readFeedUpdate } from "../swarm/feed-index.js";
import { updateLost, updateTaken, type FeedUpdate } from "./deploy-guard.js";

/** One that was not found is looked for again after these. After the last, one more publish settles it. */
const AGAIN_MS = [5_000, 30_000];
let again = AGAIN_MS;

/** The first read back of an update stored a moment ago, by its page's feed manifest. */
const reading = new Map<string, Promise<unknown>>();

/** False: it is not there, or nobody could say. */
async function readBack(update: Required<FeedUpdate>): Promise<boolean> {
  const { owner, topic, index, build } = update;
  const read = await readFeedUpdate(owner, Topic.fromString(topic), BigInt(index), feedSources(build.dest)).catch(() => null);
  // Perhaps only late: a publish that then finds the number taken is one more, a gap in the feed would hide them all.
  if (read?.status === "absent") updateLost(update);
  if (read?.status !== "found") return false;
  const target = nameTargetFor(build.manifest);
  // Another publish has been stored since: this update is not its.
  if (target?.latestRef === build.latestRef && mantarayNodeAddress(read.soc.payload) === build.latestRef) {
    recordNameTarget(build.manifest, { ...target, words: build.words });
  }
  return true;
}

/** An update signed in a browser was stored at `address` (routes/swarm.ts). */
export function updateStored(address: string): void {
  const update = updateTaken(address);
  if (!update?.build) return;
  const { build } = update;
  const signed = { ...update, build };
  const first = readBack(signed);
  reading.set(build.manifest, first);
  void (async () => {
    let known = await first;
    if (reading.get(build.manifest) === first) reading.delete(build.manifest);
    for (const ms of again) {
      if (known) return;
      await new Promise((r) => setTimeout(r, ms).unref());
      known = await readBack(signed);
    }
    if (!known) console.warn(`[page-signed] ${address}: the update of ${build.manifest} could not be read back; its page goes out once more`);
  })();
}

/** Once the update stored last for this page has been read back, if that is happening now. */
export const whenRead = (manifest: string): Promise<unknown> => reading.get(manifest) ?? Promise.resolve();

/** Tests only. */
export const __pageSignedTestHooks = {
  setWaits(ms: number[] = AGAIN_MS): void {
    again = ms;
  },
};
