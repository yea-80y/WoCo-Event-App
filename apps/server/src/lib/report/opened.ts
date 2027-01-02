/** One report as the person deciding needs it: what was sent, how long is left, and what we know of the page it names. */

import { feedSignerRecordHealth, getRecordedFeedSigner } from "../event/feed-signer-record.js";
import { getListingSeed, listingStateHealth, needsRestoreFromSnapshot } from "../event/listing-state.js";
import { siteOwnerRefusal } from "../site/site-owner-rule.js";
import { allNameTargets } from "../sub-ens/name-targets.js";
import { canonicalId, getTakedown, listTakedowns, recordTakedown, takedownsHealth, type TakedownKind, type TakedownRow } from "../takedown/store.js";
import { allNcaRecords, ncaRecord, type NcaRecord } from "./nca-record.js";
import { targetLink } from "./notify.js";
import { contentReportsHealth, dueAt, getReport, kindOf, listReports, rankOf, worstKindOf, worstRankOf, type StoredReport } from "./store.js";

const CONTENT_GATEWAY_URL = "https://gateway.woco-net.com";
/** The law's own limit for a private sexual image (s.10(3A)), from when the report arrived. */
const INTIMATE_LIMIT_MS = 48 * 60 * 60_000;

/** What would be hidden for it. Null when it names no page. */
export function takedownOf(t: StoredReport["target"]): { kind: TakedownKind; id: string } | null {
  if (t.kind === "other" || !t.id) return null;
  const kind = t.kind === "profile" ? "account" : t.kind;
  const id = canonicalId(kind, t.id);
  return id ? { kind, id } : null;
}

export const isAbout = (t: StoredReport["target"], kind: TakedownKind, id: string): boolean => {
  const named = takedownOf(t);
  return named?.kind === kind && named.id === id;
};

/** About this, or about something this account made. By our own records, never by what its page says. */
export function concerns(t: StoredReport["target"], kind: TakedownKind, id: string): boolean {
  if (isAbout(t, kind, id)) return true;
  const named = kind === "account" ? takedownOf(t) : null;
  if (named?.kind === "site") return siteOwnerRefusal(named.id, id) === null;
  return named?.kind === "event" && (getRecordedFeedSigner(named.id)?.creatorAddress === id || !!getTakedown(kind, id)?.events?.includes(named.id));
}

/**
 * Also by the maker its listing names, as `eventVerdict` does for an event with no record of its own. A listing
 * from elsewhere can name anyone: a reason to say it is hidden or to keep it so, never to let somebody hide it.
 */
function mayConcern(t: StoredReport["target"], kind: TakedownKind, id: string): boolean {
  if (concerns(t, kind, id)) return true;
  const named = kind === "account" ? takedownOf(t) : null;
  if (named?.kind !== "event" || getRecordedFeedSigner(named.id)) return false;
  return canonicalId("account", getListingSeed(named.id)?.creatorAddress ?? "") === id;
}

/** What hides the page a report names: a takedown of its own, or of the account that made it. Asked for many reports at once. */
export function hiddenBy(): (t: StoredReport["target"]) => TakedownRow | null {
  const accounts = listTakedowns().filter((r) => r.kind === "account");
  return (t) => {
    const named = takedownOf(t);
    return named && (getTakedown(named.kind, named.id) ?? accounts.find((r) => mayConcern(t, "account", r.id)) ?? null);
  };
}

/** False: a record of who made which event cannot be read or is not whole yet, so "not this account's" would be a guess. */
const makersKnown = (): boolean => feedSignerRecordHealth().ok && listingStateHealth().ok && !needsRestoreFromSnapshot();

/** A child or a private image: rank 0 and 1. */
const isWorst = (rank: number): boolean => rank < 2;

/**
 * Not to be put back from the desk: taken down as one of the two worst, or ever reported as one. Also when a
 * report that could say so is gone or cannot be read, or nobody can tell which events an account made.
 * Everything is read once, for as many rows as are asked about.
 */
export function onlyByCommand(): (row: TakedownRow) => boolean {
  const agency = allNcaRecords();
  const cannotTell = !agency || contentReportsHealth().unreadable !== 0;
  const noMaker = !makersKnown();
  const worst = [...listReports().filter((r) => isWorst(worstRankOf(r))), ...(agency ?? [])];
  return (row) => {
    const said = [{ reason: row.reason, report: row.report }, ...(row.also ?? [])];
    if (cannotTell || (row.kind === "account" && noMaker) || said.some((s) => isWorst(rankOf(s.reason)))) return true;
    const answers = said.flatMap((s) => (s.report ? [getReport(s.report)] : []));
    return answers.some((r) => !r || isWorst(worstRankOf(r))) || worst.some((r) => mayConcern(r.target, row.kind, row.id));
  };
}

/**
 * Asked before a closed report is deleted on time. One of the two worst leaves its kind, and nothing else of it, on
 * what it was about and is still hidden. False: that cannot be told or was not saved, so the report stays for now.
 */
export function leaveItsMark(r: StoredReport): boolean {
  const reason = worstKindOf(r);
  if (!isWorst(rankOf(reason))) return true;
  if (takedownsHealth().unreadable !== 0 || !makersKnown()) return false;
  return listTakedowns()
    .filter((t) => mayConcern(r.target, t.kind, t.id))
    .every((t) => recordTakedown({ kind: t.kind, id: t.id, reason, by: t.by }).ok);
}

export interface OpenedReport {
  report: StoredReport;
  /** Our reading of it, or the reporter's when we have none. */
  kind: string;
  /** The worst it was ever said to be: it decides what closing asks for. */
  worstRank: number;
  /** The worst any report about the same page was ever said to be: it decides how the page itself is treated. */
  pageRank: number;
  dueAt: string;
  legalDueAt?: string;
  /** Built from ids we checked, never from what the reporter typed. Once hidden, none that names a file. */
  links: string[];
  takedown: { kind: TakedownKind; id: string } | null;
  /** `own` false: its maker's account is hidden, and it with it. No Swarm address: what was hidden can still be fetched by one elsewhere. */
  down: (Pick<TakedownRow, "kind" | "id" | "reason" | "note" | "at"> & { own: boolean; picturesLeft: number; onlyByCommand: boolean }) | null;
  nca: NcaRecord | null;
  samePage: { id: string; kind: string; state: "open" | "closed" }[];
}

export function openedReport(id: string): OpenedReport | null {
  const r = getReport(id);
  if (!r) return null;
  const named = takedownOf(r.target);
  const link = targetLink(r.target);
  const row = hiddenBy()(r.target);
  const same = named ? listReports().filter((o) => o.id !== r.id && isAbout(o.target, named.kind, named.id)) : [];
  const pages = named?.kind === "site" && !row ? allNameTargets().filter((b) => b.kind === "site" && b.id === named.id) : [];
  return {
    report: r,
    kind: kindOf(r),
    worstRank: worstRankOf(r),
    pageRank: Math.min(...[r, ...same].map(worstRankOf)),
    dueAt: new Date(dueAt(r)).toISOString(),
    ...([r.reason, kindOf(r)].includes("intimate") ? { legalDueAt: new Date(Date.parse(r.createdAt) + INTIMATE_LIMIT_MS).toISOString() } : {}),
    links: [...(link ? [link] : []), ...pages.map((b) => `${CONTENT_GATEWAY_URL}/bzz/${b.latestRef}/`)],
    takedown: named,
    down: row && {
      kind: row.kind, id: row.id, reason: row.reason, at: row.at, ...(row.note ? { note: row.note } : {}),
      own: row.kind === named?.kind, picturesLeft: row.about?.picturesLeft?.length ?? 0, onlyByCommand: onlyByCommand()(row),
    },
    nca: ncaRecord(r.id),
    samePage: same.map((o) => ({ id: o.id, kind: kindOf(o), state: o.state })),
  };
}
