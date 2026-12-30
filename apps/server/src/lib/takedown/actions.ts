/**
 * Taking something down and putting it back: what an operator does, behind `/api/ops/takedowns`.
 *
 * Order is load-bearing. The record is written first, and from that write on every route refuses
 * (gate.ts). What follows only tidies up: the public list is rebuilt, running sends end, open
 * payment pages expire, and the gateway is told. Each may fail and be repeated; none decides
 * whether the thing is down.
 *
 * It never cancels an event and never refunds: that is a decision of its own, and cannot be undone.
 */

import { createHash } from "node:crypto";
import { REPORT_REASONS } from "@woco/shared";
import {
  canonicalId, getTakedown, recordSessionsStep, recordTakedown, restoreTakedown, unfinishedTakedowns, verdictOf,
  type TakedownKind, type TakedownRow,
} from "./store.js";

/** Why something came down: a report's reasons, less the two that are complaints about us. */
export const TAKEDOWN_REASONS = REPORT_REASONS.map((r) => r.id).filter((id) => id !== "decision" && id !== "woco");

/** How long an operator's request waits for the payment pages. The minute job finishes the rest. */
const SESSIONS_WAIT_MS = 10_000;

export interface Money {
  /** Sales whose takings we hold, by currency in minor units: what a refund of everyone would come from. */
  heldSales: number;
  held: Record<string, number>;
  /** Sales already paid out. That money is with the organiser. */
  paidOutSales: number;
}

export interface TakedownDeps {
  /** Null when it cannot be read: a takedown must not wait on the content. */
  event(eventId: string): Promise<{ title?: string; creator?: string; imageHash?: string } | null>;
  /** From the server's own record, never the feed. */
  creatorOf(eventId: string): string | undefined;
  creatorEvents(address: string): Promise<Array<{ eventId: string; title: string }>>;
  isListed(eventId: string): boolean;
  isCancelled(eventId: string): boolean;
  ticketsSold(eventId: string): number;
  eventMoney(eventId: string): Money;
  accountMoney(address: string): Money;
  /** The last page this server published for each website and event page, and the feed it sits behind. */
  builds(): Array<{ kind: "site" | "event"; id: string; owner: string; latestRef: string; past?: string[]; manifest: string }>;
  /** What is stored there. `unreadable` = nobody could say just now. */
  pictureAt(ref: string): Promise<"picture" | "other" | "unreadable">;
  /** Public events showing this picture. Rejects when the list cannot be read. */
  eventsShowing(ref: string): Promise<Array<{ eventId: string; title: string }>>;
  /** The WoCo app itself. */
  appRef(): string | null;
  stripeAccountOf(address: string): string | undefined;
  /** Rejects when Stripe could not be asked. Resolves with how many were expired. */
  expireSessions(account: string, eventId: string | null): Promise<number>;
  /** Ends an account's running emails, or one event's. */
  endSends(org: string, eventId: string | null, reason: string): number;
  rebuildList(eventId: string | null): void;
  syncGateway(): Promise<boolean>;
  releaseFromGateway(refs: string[]): Promise<string[]>;
}

export interface Preview {
  kind: TakedownKind;
  id: string;
  /** `unknown` = the list cannot be read, and nothing can be taken down until it is repaired. */
  verdict: "open" | "removed" | "unknown";
  /** False: nothing here knows this id. It can still be taken down. */
  found: boolean;
  title?: string;
  owner?: string;
  listed?: boolean;
  cancelled?: boolean;
  ticketsSold?: number;
  money?: Money;
  /** The account's events, whichever kind was asked about: is this one page, or the person? */
  events?: Array<{ eventId: string; title: string }>;
  sites?: string[];
  /** What our gateway will refuse. */
  refs: string[];
  /** The event's picture, and anything to know first. The takedown must say whether it comes down too. */
  picture?: { ref: string; warning?: string };
  /** Send this back to confirm: it changes when what is behind the id does. */
  confirm: string;
}

const codeOf = (p: Omit<Preview, "confirm">): string =>
  createHash("sha256")
    .update(JSON.stringify([p.kind, p.id, p.found, p.title ?? null, p.owner ?? null, (p.events ?? []).length, p.sites ?? [], [...p.refs].sort(), p.picture?.ref ?? null]))
    .digest("hex")
    .slice(0, 8);

/**
 * What an operator should know before an event's picture comes down with it. The organiser signs that
 * address, so it may name anything: a genuine event's poster (a copied event uses the very same file),
 * somebody's profile photo, a page. No record says whose it is, so a person looks and decides.
 */
async function pictureWarning(ref: string, eventId: string, deps: TakedownDeps): Promise<string | undefined> {
  if (isOthers(ref, null, deps)) return "It is not a picture: it is a page or the app";
  const [what, shown] = await Promise.all([
    deps.pictureAt(ref).catch(() => "unreadable" as const),
    deps.eventsShowing(ref).catch(() => null),
  ]);
  const others = (shown ?? []).filter((e) => e.eventId !== eventId);
  if (others.length > 0) return `Another event shows it too: ${others.slice(0, 5).map((e) => `${e.title} (${e.eventId})`).join(", ")}`;
  if (what === "other") return "It is not a picture";
  return what === "unreadable" || shown === null ? "It could not be checked just now" : undefined;
}

/** The app, or a page of somebody other than `owner`: a takedown never names those. */
function isOthers(ref: string, owner: string | null, deps: TakedownDeps): boolean {
  if (ref === deps.appRef()) return true;
  return deps.builds().some((b) => (b.latestRef === ref || b.manifest === ref || !!b.past?.includes(ref)) && b.owner !== owner);
}

export async function previewTakedown(kind: TakedownKind, rawId: string, deps: TakedownDeps): Promise<Preview | null> {
  const id = canonicalId(kind, rawId);
  if (id === null) return null;
  const verdict = verdictOf(kind, id);
  const known = getTakedown(kind, id)?.refs ?? [];
  const eventsOf = async (address: string | undefined) =>
    address ? await deps.creatorEvents(address).catch(() => []) : [];
  const done = (p: Omit<Preview, "confirm" | "kind" | "id" | "verdict" | "refs"> & { refs: string[] }): Preview => {
    const full = { kind, id, verdict, ...p, refs: [...new Set([...known, ...p.refs])] };
    return { ...full, confirm: codeOf(full) };
  };

  if (kind === "ref") return done({ found: true, refs: [id] });

  const builds = deps.builds().filter((b) => (kind === "account" ? b.owner === id : b.kind === kind && b.id === id));
  const pages = builds.flatMap((b) => [b.manifest, b.latestRef, ...(b.past ?? [])]);

  if (kind === "site") {
    const owner = builds[0]?.owner;
    return done({ found: builds.length > 0, ...(owner ? { owner } : {}), events: await eventsOf(owner), refs: pages });
  }
  if (kind === "account") {
    const events = await eventsOf(id);
    const sites = builds.filter((b) => b.kind === "site").map((b) => b.id).sort();
    return done({ found: events.length > 0 || sites.length > 0, owner: id, events, sites, money: deps.accountMoney(id), refs: pages });
  }
  const event = await deps.event(id).catch(() => null);
  const owner = deps.creatorOf(id) ?? event?.creator?.toLowerCase();
  const picture = event?.imageHash && !/^0+$/.test(event.imageHash) ? canonicalId("ref", event.imageHash) : null;
  const warning = picture ? await pictureWarning(picture, id, deps) : undefined;
  return done({
    found: !!event || !!owner,
    ...(event?.title ? { title: event.title } : {}),
    ...(owner ? { owner } : {}),
    listed: deps.isListed(id),
    cancelled: deps.isCancelled(id),
    ticketsSold: deps.ticketsSold(id),
    money: deps.eventMoney(id),
    events: await eventsOf(owner),
    refs: pages,
    ...(picture ? { picture: { ref: picture, ...(warning ? { warning } : {}) } } : {}),
  });
}

export interface TakedownRequest {
  kind: TakedownKind;
  id: string;
  by: string;
  reason: string;
  confirm: string;
  note?: string;
  report?: string;
  /** Required for an event that has one. */
  picture?: string;
  /** Other files to refuse on our gateway. */
  refs?: string[];
}

export type TakedownOutcome =
  | { ok: true; created: boolean; row: TakedownRow; gatewayTold: boolean }
  | { ok: false; status: 400 | 409 | 503; error: string };

export async function takeDown(req: TakedownRequest, deps: TakedownDeps): Promise<TakedownOutcome> {
  if (!TAKEDOWN_REASONS.includes(req.reason as (typeof TAKEDOWN_REASONS)[number])) {
    return { ok: false, status: 400, error: `\`reason\` is one of ${TAKEDOWN_REASONS.join(", ")}` };
  }
  const extra = (req.refs ?? []).map((h) => canonicalId("ref", h));
  if (extra.includes(null)) return { ok: false, status: 400, error: "`refs` are 64-character Swarm addresses" };
  const p = await previewTakedown(req.kind, req.id, deps);
  if (!p) return { ok: false, status: 400, error: `Not a valid ${req.kind} id` };
  if (p.picture && req.picture !== "down" && req.picture !== "leave") {
    return { ok: false, status: 400, error: 'Look at its picture, then say `picture`: "down" or "leave"' };
  }
  if (p.picture && req.picture === "down") extra.push(p.picture.ref);
  const named = [...(extra as string[]), ...(req.kind === "ref" ? [p.id] : [])];
  if (named.some((h) => isOthers(h, req.kind === "ref" ? null : p.owner ?? null, deps))) {
    return { ok: false, status: 400, error: "One of those is the WoCo app or somebody else's page. Take a page down by its website or event id." };
  }
  if (req.confirm !== p.confirm) {
    return { ok: false, status: 409, error: "`confirm` does not match. Preview it again: what is behind this id is not what you saw." };
  }
  const recorded = recordTakedown({
    kind: req.kind,
    id: p.id,
    reason: req.reason,
    by: req.by,
    ...(req.note ? { note: req.note } : {}),
    ...(req.report ? { report: req.report } : {}),
    refs: [...p.refs, ...(extra as string[])],
  });
  if (!recorded.ok) {
    return recorded.why === "bad-id"
      ? { ok: false, status: 400, error: `Not a valid ${req.kind} id` }
      : { ok: false, status: 503, error: recorded.why === "unreadable" ? "The takedown record for this cannot be read, so it was not changed. What it names is already down." : "Not saved to disk: NOTHING was taken down" };
  }
  console.warn(`[takedowns] ${req.kind} ${p.id} ${recorded.created ? "TAKEN DOWN" : "already down, repeated"} by ${req.by}: ${req.reason}`);

  attempt("the public list", () => { if (req.kind !== "ref") deps.rebuildList(req.kind === "event" ? p.id : null); });
  attempt("running emails", () => {
    const org = req.kind === "account" ? p.id : req.kind === "event" ? p.owner : undefined;
    if (org) deps.endSends(org, req.kind === "event" ? p.id : null, "Stopped by WoCo");
  });
  const [gatewayTold] = await Promise.all([
    deps.syncGateway().catch(() => false),
    Promise.race([expireFor(recorded.row, deps), new Promise((r) => setTimeout(r, SESSIONS_WAIT_MS).unref())]),
  ]);
  return { ok: true, created: recorded.created, row: getTakedown(req.kind, p.id) ?? recorded.row, gatewayTold };
}

function attempt(what: string, step: () => unknown): void {
  try {
    step();
  } catch (err) {
    console.error(`[takedowns] ${what}: a follow-up step failed (the takedown stands):`, err);
  }
}

/** Two runs of one row at once would only ask Stripe twice. */
const expiring = new Set<string>();

async function expireFor(row: TakedownRow, deps: TakedownDeps): Promise<void> {
  if (!row.sessions || row.sessions.done || expiring.has(row.id)) return;
  expiring.add(row.id);
  const at = () => new Date().toISOString();
  try {
    const creator = row.kind === "account" ? row.id : deps.creatorOf(row.id) ?? (await deps.event(row.id).catch(() => null))?.creator?.toLowerCase();
    const account = creator ? deps.stripeAccountOf(creator) : undefined;
    // Nobody to sell for: whoever pays anyway gets the ticket they paid for, as any late payment does.
    const n = account ? await deps.expireSessions(account, row.kind === "event" ? row.id : null) : 0;
    if (n > 0) console.log(`[takedowns] ${row.kind} ${row.id}: expired ${n} open payment page(s)`);
    recordSessionsStep(row.kind, row.id, { done: true, at: at() });
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    console.error(`[takedowns] ${row.kind} ${row.id}: open payment pages not expired, will retry:`, error);
    recordSessionsStep(row.kind, row.id, { done: false, at: at(), error });
  } finally {
    expiring.delete(row.id);
  }
}

/** Every minute and after a restart. */
export async function finishTakedowns(deps: TakedownDeps): Promise<void> {
  for (const row of unfinishedTakedowns()) await expireFor(row, deps);
}

export type RestoreOutcome =
  | { ok: true; stillRefused: string[]; stillHidden: boolean }
  | { ok: false; status: 404 | 503; error: string };

/**
 * Put it back. Money needs nothing: the next payout sweep sees the hold gone. Emails that were
 * ended stay ended: the organiser resumes them.
 *
 * `stillHidden`: an event whose account is blocked stays down with the account.
 */
export async function putBack(kind: TakedownKind, id: string, by: string, note: string, deps: TakedownDeps, hidden: (eventId: string) => boolean): Promise<RestoreOutcome> {
  const done = restoreTakedown(kind, id, by, note);
  if (!done.ok) {
    if (done.why === "not-down") return { ok: false, status: 404, error: "That is not taken down" };
    return { ok: false, status: 503, error: done.why === "unreadable" ? "The record cannot be read. Repair the file first: until then it stays down." : "Not saved to disk: it is still down" };
  }
  console.warn(`[takedowns] ${kind} ${done.row.id} PUT BACK by ${by}: ${note}`);
  attempt("the public list", () => { if (kind !== "ref") deps.rebuildList(kind === "event" ? done.row.id : null); });
  const released = new Set(await deps.releaseFromGateway(done.freedRefs).catch(() => [] as string[]));
  return {
    ok: true,
    stillRefused: done.row.refs.filter((h) => !released.has(h)),
    stillHidden: kind === "event" && hidden(done.row.id),
  };
}
