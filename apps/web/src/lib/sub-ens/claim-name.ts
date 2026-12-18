/**
 * Claiming, adding and releasing a WoCo name: the ONE place a name is minted from (Fable 12-15, rule C),
 * and the only writer of the account's names list (`@woco/shared/sub-ens/names-record`).
 *
 * Under the Safe stack a name goes on the list BEFORE it is minted, and the mint is asked for only once a
 * thorough read shows it listed: this device's save read back `verified`, or the list already had it.
 * Nothing finds names afterwards (on Base no browser can scan the chain for them, plan G1), so a name
 * minted unlisted would be missing from "Your domains" until added back by hand. A save that could not
 * be confirmed, a list that cannot be read, writes held by a passkey removal, or no signer: nothing is
 * minted, and the person is asked to try again. A list it cannot read is never written over.
 *
 * Every save also tidies (rule P, `tidyNames`), from one chain read of what is listed, taken inside the
 * save; nothing is written only to tidy. A release takes its name off the list only once the release
 * has gone through, and a failed removal never fails the release: the tidy collects the name later.
 *
 * Under the Kernel stack the server's list is the truth (`getOwnedSubEns`): nothing is written here.
 */

import { SUB_ENS_DEPLOYMENTS, validateLabel, type ApiResponse, type SubEnsChainId } from "@woco/shared";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";
import {
  NAMES_RECORD_MAX,
  isListed,
  namesRecordBody,
  namesRecordTopic,
  namesVerdicts,
  parseNamesRecord,
  tidyNames,
  withName,
  withoutName,
  type NamesEntry,
} from "@woco/shared/sub-ens/names-record";
import type { SubEnsClaimResult } from "../api/sub-ens.js";
import { ShownError, shownMessage } from "../shown-error.js";
import type { ContentFeedResult, ContentFeedSigner } from "../swarm/content-feed.js";
import { readNameRecords, type NameRead } from "./name-records.js";
import { liveNamesFeedIO, type NamesFeedIO } from "./names-record-io.js";
import { SUB_ENS_CHAIN_ID } from "./rpc.js";

export interface NamesWriteDeps {
  /** True under the Safe stack: the list is the account's own. */
  safe: boolean;
  chainId: SubEnsChainId;
  registry: string;
  /** The account that holds the names (the server mints to it), or null when signed out. */
  account(): Promise<string | null>;
  /** The content-feed signer, as for an everyday write. Throws, with a message to show, while writes are held. */
  signer(): Promise<ContentFeedSigner | null>;
  io: NamesFeedIO;
  readChain(labels: readonly string[]): Promise<NameRead | null>;
  /** The mint itself (`POST /api/sub-ens/claim`). */
  claim(label: string): Promise<ApiResponse<SubEnsClaimResult>>;
}

export type NameSaveResult =
  | { ok: true }
  /** `full`: the list is at its bound. `not-held`: the chain says another holder, or none. `unchecked`: the chain could not be read. */
  | { ok: false; why: "invalid" | "full" | "not-held" | "unchecked" | "not-saved"; error: string };

const FULL = `Your names list is full (${NAMES_RECORD_MAX} names). Release a name you no longer use, then try again.`;
const NOT_HELD = "That name isn't held by this account.";
const UNCHECKED = "Couldn't check that name just now - try again in a moment.";
const UNREADABLE = "Your names list could not be read - nothing was changed.";
const CLAIM_NOT_SAVED = "Couldn't save the name to your list, so nothing was claimed - try again in a moment.";
const ADD_NOT_SAVED = "Couldn't save your names list - try again in a moment.";

/** A head jammed by a race is built past from the newest version before it that reads; this many are tried. */
const WALK_BACK = 16;

class ListFullError extends Error {}
class NothingToChange extends Error {}

/**
 * Claim `label` for the signed-in account. Same answer as the mint (`claimSubEnsLabel`); under the Safe
 * stack a refused save is a refusal, with nothing minted.
 */
export async function claimName(label: string, deps: NamesWriteDeps = liveNamesWriteDeps()): Promise<ApiResponse<SubEnsClaimResult>> {
  if (!deps.safe) return deps.claim(label);
  const saved = await saveName(label, deps, { requireHeld: false, notSaved: CLAIM_NOT_SAVED });
  if (!saved.ok) return { ok: false, error: saved.error };
  return deps.claim(label);
}

/**
 * "Add a name you hold": put `label` back on the list. Only when the chain says this account holds it;
 * a chain that could not be read refuses. Under the Kernel stack there is no list to add to.
 */
export async function addOwnName(label: string, deps: NamesWriteDeps = liveNamesWriteDeps()): Promise<NameSaveResult> {
  if (!deps.safe) return { ok: true };
  return saveName(label, deps, { requireHeld: true, notSaved: ADD_NOT_SAVED });
}

/**
 * Run `release`, then take `label` off the list. A release that throws leaves the list alone; a removal
 * that fails is swallowed (the name reads "not held" from now on, and the tidy drops it).
 */
export async function releaseOwnName<R>(
  label: string,
  release: () => Promise<R>,
  deps: NamesWriteDeps = liveNamesWriteDeps(),
): Promise<R> {
  const result = await release();
  if (deps.safe) {
    try {
      await removeName(label, deps);
    } catch {
      // The tidy collects it.
    }
  }
  return result;
}

async function saveName(
  label: string,
  deps: NamesWriteDeps,
  opts: { requireHeld: boolean; notSaved: string },
): Promise<NameSaveResult> {
  const name = label.toLowerCase();
  const invalid = validateLabel(name);
  if (invalid !== null) return { ok: false, why: "invalid", error: invalid };
  const refused = (why: "full" | "not-held" | "unchecked" | "not-saved", error: string): NameSaveResult => ({ ok: false, why, error });

  const account = (await deps.account())?.toLowerCase();
  if (!account) return refused("not-saved", opts.notSaved);
  let signer: ContentFeedSigner | null;
  try {
    signer = await deps.signer();
  } catch (e) {
    return refused("not-saved", shownMessage(e, opts.notSaved));
  }
  if (!signer) return refused("not-saved", opts.notSaved);
  const topic = namesRecordTopic(deps.chainId, deps.registry, account);

  try {
    return await deps.io.exclusive(signer.address, async (): Promise<NameSaveResult> => {
      const base = await deps.io.readBase(signer.address, topic);
      const listed = base.read.status === "absent" ? [] : base.read.status === "found" ? parseNamesRecord(base.read.value) : null;
      if (base.read.status === "found" && listed === null) throw new ShownError(UNREADABLE);
      // A clean thorough head that has it: that IS the read-back.
      const already = base.read.status === "found" && base.read.scanClean && listed !== null && isListed(listed, name);
      if (already && !opts.requireHeld) return { ok: true };

      const chain = await deps.readChain([...(listed ?? []).map((e) => e.label), name]);
      if (opts.requireHeld) {
        if (!chain) return refused("unchecked", UNCHECKED);
        if (chain.records.find((r) => r.label === name)?.owner !== account) return refused("not-held", NOT_HELD);
        if (already) return { ok: true };
      }
      const verdicts = chain ? namesVerdicts(chain.records, account) : null;

      const written = await deps.io.write({
        signer,
        topic,
        base,
        // Built again on every attempt, from that attempt's head: another device's name stays.
        build: async (read) => {
          const entries = await entriesOf(read, signer.address, topic, deps.io);
          const tidied = chain && verdicts ? tidyNames(entries, verdicts, chain.blockTime, name) : entries;
          const next = withName(tidied, name);
          if (next === "full") throw new ListFullError();
          return namesRecordBody(next);
        },
      });
      return written === "verified" ? { ok: true } : refused("not-saved", opts.notSaved);
    });
  } catch (e) {
    if (e instanceof ListFullError) return refused("full", FULL);
    return refused("not-saved", shownMessage(e, opts.notSaved));
  }
}

async function removeName(label: string, deps: NamesWriteDeps): Promise<void> {
  const name = label.toLowerCase();
  const account = (await deps.account())?.toLowerCase();
  const signer = await deps.signer();
  if (!account || !signer) return;
  const topic = namesRecordTopic(deps.chainId, deps.registry, account);
  await deps.io.exclusive(signer.address, async () => {
    const base = await deps.io.readBase(signer.address, topic);
    if (base.read.status === "absent") return;
    const listed = base.read.status === "found" ? parseNamesRecord(base.read.value) : null;
    if (base.read.status === "found" && base.read.scanClean && listed !== null && !listed.some((e) => e.label === name)) return;
    const rest = (listed ?? []).map((e) => e.label).filter((l) => l !== name);
    const chain = rest.length > 0 ? await deps.readChain(rest) : null;
    try {
      await deps.io.write({
        signer,
        topic,
        base,
        build: async (read) => {
          const before = await entriesOf(read, signer.address, topic, deps.io);
          const without = withoutName(before, name);
          const next = chain ? tidyNames(without, namesVerdicts(chain.records, account), chain.blockTime) : without;
          // The head this attempt read may not list it either (the first read was inconclusive): no version
          // that changes nothing.
          if (JSON.stringify(next) === JSON.stringify(before)) throw new NothingToChange();
          return namesRecordBody(next);
        },
      });
    } catch (e) {
      if (!(e instanceof NothingToChange)) throw e;
    }
  });
}

/**
 * A version jammed by a race (as holding's `spentByRace`, Fable 12-18): every chunk found and
 * signature-checked, and they do not make one value. A page that reads ABSENT is not one - a lost
 * chunk or a false 404 can cause it, and that version may hold names whose saves were confirmed.
 */
function spentByRace(read: ContentFeedResult<unknown>): boolean {
  return read.status === "unavailable" && read.unusableAt !== undefined && (read.spentBy === "length" || read.spentBy === "not-json");
}

/**
 * The list a save builds on. A head jammed by a race is built past from the newest version before it
 * that reads; versions jammed the same way are stepped over. Anything uncertain stops the save rather
 * than build on less than the list held: a head or version spent any other way, a version that reads
 * absent below one that exists, or no readable version within WALK_BACK. Nothing to build on only below
 * version 0. A list that is not one is never written over.
 */
async function entriesOf(read: ContentFeedResult<unknown>, owner: string, topic: string, io: NamesFeedIO): Promise<NamesEntry[]> {
  if (read.status === "absent") return [];
  if (read.status === "found") {
    const entries = parseNamesRecord(read.value);
    if (entries === null) throw new ShownError(UNREADABLE);
    return entries;
  }
  if (!spentByRace(read) || read.unusableAt === undefined) throw new Error("names list: head not readable");
  for (let v = read.unusableAt - 1; v >= 0; v--) {
    if (read.unusableAt - v > WALK_BACK) throw new Error("names list: no readable version near the head");
    const older = await io.readAt(owner, topic, v);
    if (older.status === "found") return entriesOf(older, owner, topic, io);
    if (!spentByRace(older)) throw new Error("names list: an older version could not be read");
  }
  return [];
}

export function liveNamesWriteDeps(): NamesWriteDeps {
  const auth = async () => (await import("../auth/auth-store.svelte.js")).auth;
  return {
    safe: ACCOUNT_STACK === "safe",
    chainId: SUB_ENS_CHAIN_ID,
    registry: SUB_ENS_DEPLOYMENTS[SUB_ENS_CHAIN_ID].registry,
    account: async () => (await auth()).parent ?? null,
    signer: async () => {
      const a = await auth();
      // False = the person stopped the setup: no signer, so nothing is saved or minted.
      if (!(await a.ensureContentSigner())) return null;
      return a.getContentFeedSigner();
    },
    io: liveNamesFeedIO,
    readChain: (labels) => readNameRecords(labels),
    claim: async (label) => (await import("../api/sub-ens.js")).claimSubEnsLabel({ label }),
  };
}
