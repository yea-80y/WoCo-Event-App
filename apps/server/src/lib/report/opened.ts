/** One report as the person deciding needs it: what was sent, how long is left, and what we know of the page it names. */

import { allNameTargets } from "../sub-ens/name-targets.js";
import { canonicalId, getTakedown, type TakedownKind, type TakedownRow } from "../takedown/store.js";
import { ncaRecord, type NcaRecord } from "./nca-record.js";
import { targetLink } from "./notify.js";
import { dueAt, getReport, kindOf, listReports, worstRankOf, type StoredReport } from "./store.js";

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

export function isHidden(t: StoredReport["target"]): boolean {
  const named = takedownOf(t);
  return !!named && getTakedown(named.kind, named.id) !== null;
}

export const isAbout = (t: StoredReport["target"], kind: TakedownKind, id: string): boolean => {
  const named = takedownOf(t);
  return named?.kind === kind && named.id === id;
};

export interface OpenedReport {
  report: StoredReport;
  /** Our reading of it, or the reporter's when we have none. */
  kind: string;
  /** The worst it was ever said to be: it decides what closing asks for, and whether it can be put back at the desk. */
  worstRank: number;
  dueAt: string;
  legalDueAt?: string;
  /** Built from ids we checked, never from what the reporter typed. */
  links: string[];
  takedown: { kind: TakedownKind; id: string } | null;
  down: TakedownRow | null;
  nca: NcaRecord | null;
  samePage: { id: string; kind: string; state: "open" | "closed" }[];
}

export function openedReport(id: string): OpenedReport | null {
  const r = getReport(id);
  if (!r) return null;
  const named = takedownOf(r.target);
  const link = targetLink(r.target);
  const pages = named?.kind === "site" ? allNameTargets().filter((b) => b.kind === "site" && b.id === named.id) : [];
  return {
    report: r,
    kind: kindOf(r),
    worstRank: worstRankOf(r),
    dueAt: new Date(dueAt(r)).toISOString(),
    ...([r.reason, kindOf(r)].includes("intimate") ? { legalDueAt: new Date(Date.parse(r.createdAt) + INTIMATE_LIMIT_MS).toISOString() } : {}),
    links: [...(link ? [link] : []), ...pages.map((b) => `${CONTENT_GATEWAY_URL}/bzz/${b.manifest}/`)],
    takedown: named,
    down: named ? getTakedown(named.kind, named.id) : null,
    nca: ncaRecord(r.id),
    samePage: named ? listReports().filter((o) => o.id !== r.id && isAbout(o.target, named.kind, named.id)).map((o) => ({ id: o.id, kind: kindOf(o), state: o.state })) : [],
  };
}
