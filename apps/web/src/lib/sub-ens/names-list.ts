/**
 * What the account's names list holds, from a thorough read of its head: the ONE rule a save builds on
 * (`claim-name.ts`) and "Your domains" shows (`own-names-source.ts`), so the two never disagree.
 *
 * A head jammed by a race (two saves at one version, every chunk found and signed, not one value) is read
 * past from the newest version before it that reads; versions jammed the same way are stepped over.
 * Anything uncertain is never taken for less than the list held (Fable 12-18, 1): a head or version with
 * a page that reads absent, a version that reads absent below one that exists, or no readable version
 * within `NAMES_WALK_BACK` is STUCK - it may pass (one false 404), or a page may be lost for good, which
 * only the person's "start my list again" ends. A value, or a manifest (`page-count`), that this build
 * does not read is NOT stuck: it is another build's list, never written over and never started again.
 */

import { namesRecordBody, parseNamesRecord, type NamesEntry } from "@woco/shared/sub-ens/names-record";
import { ShownError } from "../shown-error.js";
import type { ContentFeedResult } from "../swarm/content-feed.js";
import type { NamesFeedIO } from "./names-record-io.js";

export const NAMES_LIST_UNREADABLE = "Your names list could not be read - nothing was changed.";

/** The list's address holds something this build does not read as a list (another format, more names than its bound). */
export class NamesListNotReadable extends ShownError {
  constructor() {
    super(NAMES_LIST_UNREADABLE);
    this.name = "NamesListNotReadable";
  }
}

/** The list's newest versions read as lost, not raced: see the file header. */
export class NamesListStuck extends Error {
  constructor(why: string) {
    super(`names list: ${why}`);
    this.name = "NamesListStuck";
  }
}

/** A head jammed by a race is read past from the newest version before it that reads; this many are tried. */
export const NAMES_WALK_BACK = 16;

/** A version jammed by a race (as holding's `spentByRace`): every chunk found and signature-checked, not one value. */
export function spentByRace(read: ContentFeedResult<unknown>): boolean {
  return read.status === "unavailable" && read.unusableAt !== undefined && (read.spentBy === "length" || read.spentBy === "not-json");
}

/**
 * The entries `read` stands for. Throws `NamesListNotReadable` for a value that is not a list this build
 * reads, `NamesListStuck` as the file header says, and a plain Error when a read could not answer at all.
 * The caller decides what a clean scan must mean: this reads a `found` head as it is.
 */
export async function namesListOf(
  read: ContentFeedResult<unknown>,
  owner: string,
  topic: string,
  io: Pick<NamesFeedIO, "readAt">,
): Promise<NamesEntry[]> {
  if (read.status === "absent") return [];
  if (read.status === "found") {
    const entries = parseNamesRecord(read.value);
    if (entries === null) throw new NamesListNotReadable();
    return entries;
  }
  if (read.unusableAt === undefined) throw new Error("names list: head not readable");
  // A manifest this code never writes: another build's list, never offered to be started again.
  if (read.spentBy === "page-count") throw new NamesListNotReadable();
  if (!spentByRace(read)) throw new NamesListStuck(`head v${read.unusableAt} spent by ${read.spentBy ?? "unknown"}`);
  for (let v = read.unusableAt - 1; v >= 0; v--) {
    if (read.unusableAt - v > NAMES_WALK_BACK) throw new NamesListStuck("no readable version near the head");
    const older = await io.readAt(owner, topic, v);
    if (older.status === "found") return namesListOf(older, owner, topic, io);
    if (older.status === "unavailable" && older.unusableAt === undefined) throw new Error("names list: an older version could not be read");
    if (older.status === "unavailable" && older.spentBy === "page-count") throw new NamesListNotReadable();
    if (!spentByRace(older)) throw new NamesListStuck(`v${v} ${older.status === "absent" ? "reads absent" : `spent by ${older.spentBy ?? "unknown"}`}`);
  }
  return [];
}

export type NamesListCopy = { status: "absent" } | { status: "found"; value: unknown };

export const NAMES_COPY_UNREAD = "Couldn't read your names list to move it - nothing was changed. Try again.";
export const NAMES_COPY_STUCK =
  "Your names list can't be read just now, so it can't move to your new keys - nothing was changed. Try again in a moment; if it keeps happening, start your list again under Your domains.";

/**
 * The list a passkey removal carries to the new signer (Fable 12-15, Q3): a clean head's value AS READ (a
 * list this build cannot parse moves untouched), or, for a head jammed by a race, the list it stands for.
 * After the flip nothing reads the old copy, so a name left behind is hidden until added back: anything
 * uncertain THROWS, with words for the person, and the removal stops before anything changes - an unread
 * or inconclusive head (copying it could move an older version), or a stuck list.
 */
export async function namesListToCopy(io: Pick<NamesFeedIO, "readBase" | "readAt">, owner: string, topic: string): Promise<NamesListCopy> {
  let read: ContentFeedResult<unknown>;
  try {
    read = (await io.readBase(owner, topic)).read;
  } catch {
    throw new Error(NAMES_COPY_UNREAD);
  }
  if (read.status === "absent") return { status: "absent" };
  if (read.status === "found") {
    if (!read.scanClean) throw new Error(NAMES_COPY_UNREAD);
    return { status: "found", value: read.value };
  }
  try {
    return { status: "found", value: namesRecordBody(await namesListOf(read, owner, topic, io)) };
  } catch (e) {
    throw new Error(e instanceof NamesListStuck ? NAMES_COPY_STUCK : NAMES_COPY_UNREAD);
  }
}
