/**
 * What the files of a published page say of its events, as one short mark kept with the record of
 * its deploy (name-targets.ts). A publish that would store another mark says something else
 * (pages-behind.ts).
 */
import { createHash } from "node:crypto";
import { hexToBytes } from "@noble/hashes/utils.js";
import { beeFeedUpdateIdentifier, calculateSocAddress, parseEventPageHead, type EventPageHead, type SiteEventCopies } from "@woco/shared";
import { nameTargetFor, recordNameTarget, type PageWords } from "../sub-ens/name-targets.js";

const markOf = (said: unknown): string => createHash("sha256").update(JSON.stringify(said)).digest("hex").slice(0, 32);
/** One order of its fields, whoever built it: what a browser sent, or what this server would suggest. */
const inOrder = (head: EventPageHead) => parseEventPageHead(JSON.parse(JSON.stringify(head)));

export const siteWords = ({ at, events }: SiteEventCopies): PageWords =>
  ({ at, mark: markOf(events.map((e) => [e.eventId, e.featured === true, inOrder(e.head)])) });

export const eventPageWords = (head: EventPageHead): PageWords => ({ at: Date.now(), mark: markOf(inOrder(head)) });

/** The words of builds whose organiser has still to sign for, by the address of the update that does. */
const unsigned = new Map<string, { manifest: string; latestRef: string; words: PageWords }>();
/** Far more than are published at once. One dropped is published once more than it had to be. */
const UNSIGNED_MAX = 1_000;

/**
 * The words to record for a build whose page moves to it only once its organiser's browser has
 * signed `update`: none yet, so a publish cut off in between leaves the page behind, not up to date.
 */
export function onceSigned(
  words: PageWords,
  update: { owner: string; topic: string; index: number },
  build: { manifest: string; latestRef: string },
): PageWords {
  const owner = hexToBytes(update.owner.replace(/^0x/, "").toLowerCase());
  unsigned.set(Buffer.from(calculateSocAddress(beeFeedUpdateIdentifier(update.topic, update.index), owner)).toString("hex"), { ...build, words });
  if (unsigned.size > UNSIGNED_MAX) unsigned.delete(unsigned.keys().next().value!);
  return { ...words, mark: "" };
}

/** An update signed in a browser is stored (routes/swarm.ts). */
export function updateStored(address: string): void {
  const waited = unsigned.get(address);
  if (!waited) return;
  unsigned.delete(address);
  const target = nameTargetFor(waited.manifest);
  // Another publish has been stored since: this update is not its.
  if (target?.latestRef === waited.latestRef) recordNameTarget(waited.manifest, { ...target, words: waited.words });
}
