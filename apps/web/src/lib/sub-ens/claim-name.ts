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
 * What the list holds is `names-list.ts`'s rule, the same one "Your domains" reads by; a list it calls
 * stuck refuses every save until it reads again or the person starts it again (`restartOwnNames`).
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
} from "@woco/shared/sub-ens/names-record";
import type { SubEnsClaimResult } from "../api/sub-ens.js";
import { shownMessage } from "../shown-error.js";
import type { ContentFeedResult, ContentFeedSigner } from "../swarm/content-feed.js";
import { readNameRecords, type NameRead } from "./name-records.js";
import { NAMES_WALK_BACK, NamesListNotReadable, NamesListStuck, namesListOf } from "./names-list.js";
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
  /**
   * `full`: the list is at its bound. `not-held`: the chain says another holder, or none. `unchecked`: the
   * chain could not be read. `stuck`: the list's newest versions read as lost (`names-list.ts`) - "Your
   * domains" offers to start it again.
   */
  | { ok: false; why: "invalid" | "full" | "not-held" | "unchecked" | "stuck" | "not-saved"; error: string };

const FULL = `Your names list is full (${NAMES_RECORD_MAX} names). Release a name you no longer use, then try again.`;
const NOT_HELD = "That name isn't held by this account.";
const UNCHECKED = "Couldn't check that name just now - try again in a moment.";
const NAMES_UNCHECKED = "Couldn't check your names just now - nothing was changed. Try again in a moment.";
const CLAIM_NOT_SAVED = "Couldn't save the name to your list, so nothing was claimed - try again in a moment.";
const ADD_NOT_SAVED = "Couldn't save your names list - try again in a moment.";
const STUCK = "Your names list can't be read just now - nothing was changed. Try again in a moment; if it keeps happening, Your domains can start your list again.";

class ListFullError extends Error {}
class NothingToChange extends Error {}
class ListReadsAgain extends Error {}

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
  const refused = (why: "full" | "not-held" | "unchecked" | "stuck" | "not-saved", error: string): NameSaveResult => ({ ok: false, why, error });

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
      if (base.read.status === "found" && listed === null) throw new NamesListNotReadable();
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
          const entries = await namesListOf(read, signer.address, topic, deps.io);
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
    if (e instanceof NamesListStuck) return refused("stuck", STUCK);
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
          const before = await namesListOf(read, signer.address, topic, deps.io);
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

export type NamesRestartResult =
  | { status: "restarted"; kept: number }
  /** The list reads after all: nothing was written. */
  | { status: "reads" }
  | { status: "refused"; error: string };

/**
 * "Start my list again": only for a list that is STUCK (`names-list.ts`), and only as the person's own
 * choice - a stuck head may be one false 404, and names only it lists then leave the list (they stay the
 * account's on the chain, and "Add a name you hold" puts each back). The new version lists every name an
 * earlier readable version lists that the chain says this account holds, newest versions first, up to the
 * bound. The profile name needs no place on it (`ownNames` always checks it). A chain that could not be
 * read, or a list that reads, a value that is not a list, or a read that could not answer: nothing written.
 */
export async function restartOwnNames(deps: NamesWriteDeps = liveNamesWriteDeps()): Promise<NamesRestartResult> {
  if (!deps.safe) return { status: "reads" };
  const account = (await deps.account())?.toLowerCase();
  if (!account) return { status: "refused", error: ADD_NOT_SAVED };
  let signer: ContentFeedSigner | null;
  try {
    signer = await deps.signer();
  } catch (e) {
    return { status: "refused", error: shownMessage(e, ADD_NOT_SAVED) };
  }
  if (!signer) return { status: "refused", error: ADD_NOT_SAVED };
  const topic = namesRecordTopic(deps.chainId, deps.registry, account);

  try {
    return await deps.io.exclusive(signer.address, async (): Promise<NamesRestartResult> => {
      const base = await deps.io.readBase(signer.address, topic);
      const stuckAt = await stuckHead(base.read, signer.address, topic, deps.io);
      if (stuckAt === null) return { status: "reads" };
      const labels = await salvageLabels(stuckAt, signer.address, topic, deps.io);
      const chain = labels.length > 0 ? await deps.readChain(labels) : { records: [], blockTime: 0 };
      if (!chain) return { status: "refused", error: NAMES_UNCHECKED };
      const held = chain.records.filter((r) => r.owner === account).map((r) => ({ label: r.label }));
      const written = await deps.io.write({
        signer,
        topic,
        base,
        build: async (read) => {
          // Another device's save may have landed since: a list that reads is never started again.
          if ((await stuckHead(read, signer.address, topic, deps.io)) === null) throw new ListReadsAgain();
          return namesRecordBody(held);
        },
      });
      return written === "verified" ? { status: "restarted", kept: held.length } : { status: "refused", error: ADD_NOT_SAVED };
    });
  } catch (e) {
    if (e instanceof ListReadsAgain) return { status: "reads" };
    return { status: "refused", error: shownMessage(e, ADD_NOT_SAVED) };
  }
}

/** The version a stuck list's walk starts from, or null when the list reads. Throws for anything else. */
async function stuckHead(read: ContentFeedResult<unknown>, owner: string, topic: string, io: NamesFeedIO): Promise<number | null> {
  try {
    await namesListOf(read, owner, topic, io);
    return null;
  } catch (e) {
    if (e instanceof NamesListStuck && read.status === "unavailable" && read.unusableAt !== undefined) return read.unusableAt;
    throw e;
  }
}

/**
 * Every label the readable versions below `head` list, within the walk, newest versions first, up to the bound.
 * Only versions that are gone are stepped over - absent, or spent (`length`, `not-json`, `missing-page`). One that
 * could not answer, or holds what this build does not read, refuses the restart: it may hold names, and writing
 * past it would drop them (Fable 12-28, 1).
 */
async function salvageLabels(head: number, owner: string, topic: string, io: NamesFeedIO): Promise<string[]> {
  const labels = new Set<string>();
  for (let v = head - 1; v >= 0 && head - v <= NAMES_WALK_BACK; v--) {
    const r = await io.readAt(owner, topic, v);
    if (r.status === "absent") continue;
    if (r.status === "unavailable") {
      if (r.unusableAt === undefined) throw new Error("names list: an older version could not be read");
      if (r.spentBy === "page-count") throw new NamesListNotReadable();
      continue;
    }
    const entries = parseNamesRecord(r.value);
    if (entries === null) throw new NamesListNotReadable();
    for (const e of entries) {
      if (labels.size >= NAMES_RECORD_MAX) return [...labels];
      labels.add(e.label);
    }
  }
  return [...labels];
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
