/**
 * The account's own list of the WoCo names it holds ("Your domains"), kept on its own content feed so
 * the app lists them without our server: on Base a browser cannot scan the registry's logs (plan G1).
 *
 * The list holds HINTS; the chain decides. A listed name this account does not hold is never shown (the
 * browser asks the registry about every listed name), and a held name missing from the list is added
 * back by hand ("add a name you hold"). So a wrong list can hide a name, never claim one.
 *
 * The scope is in the TOPIC (chain, registry, account), never the body: two builds on different
 * registries never meet, so neither can write over the other's list (Fable 12-15, Q1).
 *
 * Tidying (Fable 12-15, rule P): a name the chain says this account does not hold is MARKED with that
 * read's block time, and dropped only when a later read, a day of chain time on, still says so. One read
 * is never enough: a public endpoint one block behind truthfully answers "no holder" for a name minted
 * seconds ago. A lagging endpoint reports an older block time too, so it can delay a drop, never bring
 * one forward. Nothing is written only to tidy: a tidy rides an add or a removal.
 */

import { validateLabel } from "./label.js";

export const NAMES_RECORD_FORMAT = "woco.names.v1";

/**
 * Names one list holds. The bound is the chain read, not the record (a content feed pages to ~1 MB):
 * every listed name is asked about in ONE request, and on 2026-12-18 both of Base's public endpoints
 * answered 1,000 names in one (publicnode refused 2,000: request too large). Half that, so a list never
 * nears a refusal. An add past it is refused; a listed name is never dropped to make room.
 */
export const NAMES_RECORD_MAX = 500;

/** How long, in chain time, a name stays listed after the chain first said this account does not hold it. */
export const NAME_GONE_GRACE_SECONDS = 24 * 60 * 60;

export interface NamesEntry {
  /** Lower case; passes `validateLabel`. */
  label: string;
  /** Block time (seconds) of the first read that said this account does not hold it. Absent = not marked. */
  gone?: number;
}

export interface NamesRecordV1 {
  format: typeof NAMES_RECORD_FORMAT;
  names: NamesEntry[];
}

/** What one chain read said about a listed name: this account holds it, or it does not (another holder, or none). */
export type NameVerdict = "held" | "not-held";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const isChainTime = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** The list's topic, owned by the account's current content-feed signer. */
export function namesRecordTopic(chainId: number, registry: string, account: string): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("names record: bad chain id");
  if (!ADDRESS_RE.test(registry) || !ADDRESS_RE.test(account)) throw new Error("names record: addresses only");
  return `woco/names/v1/${chainId}/${registry.toLowerCase()}/${account.toLowerCase()}`;
}

/**
 * The entries of a list as read, or null when the value is not one: an unreadable list is never "empty",
 * so it is never written over. Entries are checked one by one: an invalid label is left out, capitals are
 * lowered, and a repeat is merged into its newest place (marked only if every copy was). More names than the
 * bound is not a list this build writes - a later one may raise the bound - so it is null too: never cut
 * and saved over (Fable 12-18, 5).
 */
export function parseNamesRecord(value: unknown): NamesEntry[] | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { format?: unknown; names?: unknown };
  if (v.format !== NAMES_RECORD_FORMAT || !Array.isArray(v.names)) return null;
  const byLabel = new Map<string, NamesEntry>();
  for (const raw of v.names as unknown[]) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as { label?: unknown; gone?: unknown };
    if (typeof r.label !== "string") continue;
    const label = r.label.toLowerCase();
    if (validateLabel(label) !== null) continue;
    let gone = isChainTime(r.gone) ? r.gone : undefined;
    const prior = byLabel.get(label);
    if (prior) gone = prior.gone === undefined || gone === undefined ? undefined : Math.max(prior.gone, gone);
    byLabel.delete(label);
    byLabel.set(label, gone === undefined ? { label } : { label, gone });
  }
  return byLabel.size > NAMES_RECORD_MAX ? null : [...byLabel.values()];
}

/** The value written for `entries`. */
export function namesRecordBody(entries: readonly NamesEntry[]): NamesRecordV1 {
  return {
    format: NAMES_RECORD_FORMAT,
    names: entries.map((e) => (e.gone === undefined ? { label: e.label } : { label: e.label, gone: e.gone })),
  };
}

/** True when `label` is listed and not marked: what a claim waits for before it mints. */
export function isListed(entries: readonly NamesEntry[], label: string): boolean {
  const l = label.toLowerCase();
  return entries.some((e) => e.label === l && e.gone === undefined);
}

/** Verdicts from one chain read's records: held when `account` is the holder, not held otherwise (another, or none). */
export function namesVerdicts(
  records: readonly { label: string; owner: string | null }[],
  account: string,
): Map<string, NameVerdict> {
  const me = account.toLowerCase();
  return new Map(records.map((r) => [r.label.toLowerCase(), r.owner === me ? "held" : "not-held"]));
}

/**
 * Rule P on `entries`, from ONE chain read at `blockTime` (seconds). A name with no verdict (the read
 * failed, or did not ask about it) stays as it is. `keep`, the name being added, is never marked or dropped.
 */
export function tidyNames(
  entries: readonly NamesEntry[],
  verdicts: ReadonlyMap<string, NameVerdict>,
  blockTime: number,
  keep?: string,
): NamesEntry[] {
  if (!isChainTime(blockTime)) throw new Error("names record: bad block time");
  const kept = keep?.toLowerCase();
  const out: NamesEntry[] = [];
  for (const e of entries) {
    const verdict = e.label === kept ? undefined : verdicts.get(e.label);
    if (verdict === "held") out.push({ label: e.label });
    else if (verdict === "not-held") {
      if (e.gone === undefined) out.push({ label: e.label, gone: blockTime });
      else if (blockTime < e.gone + NAME_GONE_GRACE_SECONDS) out.push(e);
    } else out.push(e);
  }
  return out;
}

/**
 * `entries` with `label` listed and unmarked, appended when new; "full" when it is new and the list is at
 * its bound. Throws on an invalid label: nothing that could never be minted goes on the list.
 */
export function withName(entries: readonly NamesEntry[], label: string): NamesEntry[] | "full" {
  const l = label.toLowerCase();
  const why = validateLabel(l);
  if (why !== null) throw new Error(`names record: ${why}`);
  if (entries.some((e) => e.label === l)) return entries.map((e) => (e.label === l ? { label: l } : e));
  if (entries.length >= NAMES_RECORD_MAX) return "full";
  return [...entries, { label: l }];
}

/** `entries` without `label`. */
export function withoutName(entries: readonly NamesEntry[], label: string): NamesEntry[] {
  const l = label.toLowerCase();
  return entries.filter((e) => e.label !== l);
}
