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
  canonicalId, getTakedown, isRefDenied, recordSessionsStep, recordTakedown, restoreTakedown, unfinishedTakedowns, verdictOf,
  type TakedownKind, type TakedownRow,
} from "./store.js";

/** Why something came down: a report's reasons, less the two that are complaints about us. */
export const TAKEDOWN_REASONS = REPORT_REASONS.map((r) => r.id).filter((id) => id !== "decision" && id !== "woco");

const FOLDER_UNREADABLE =
  "The takedown folder on the server cannot be read, so nothing can be taken down. Until it is repaired and the server restarted, events are neither shown nor sold, but websites, accounts and files are STILL UP. To stop one address now, add it to the gateway's own list by hand (`/admin/never-show`).";

/** How long an operator's request waits for the payment pages. The minute job finishes the rest. */
const SESSIONS_WAIT_MS = 10_000;

export interface Money {
  /** Sales whose takings we hold, by currency in minor units: what a refund of everyone would come from. */
  heldSales: number;
  held: Record<string, number>;
  /** Sales already paid out. That money is with the organiser. */
  paidOutSales: number;
}

export type StoredFile = { kind: "picture"; ref: string } | { kind: "page"; of: "site" | "event"; id: string; ref: string };

export interface TakedownDeps {
  /**
   * Null when it cannot be read: a takedown must not wait on the content. `unknown`, here and in `site`:
   * its maker signed it and can put anything there, and nothing they put there may stop a takedown.
   */
  event(eventId: string): Promise<{ title?: unknown; creator?: unknown; imageHash?: unknown } | null>;
  /** From the server's own record, never the feed. */
  creatorOf(eventId: string): string | undefined;
  /** The key its feed is signed with, from the same record. */
  signerOf(eventId: string): string | undefined;
  /** The website as published now. Null when there is none; rejects when it cannot be read. */
  site(siteId: string): Promise<{ owner: string; name?: unknown; feedSigner?: string; pictures: unknown[] } | null>;
  /**
   * What this server stored for the account, newest first: every page it built, and the pictures of its websites.
   * The server's own record, so it also names what the account's saved designs no longer do.
   */
  stored(address: string): StoredFile[];
  /** Rejects when it cannot be read: an empty list would say the account has no events. */
  creatorEvents(address: string): Promise<Array<{ eventId: string; title: string }>>;
  isListed(eventId: string): boolean;
  isCancelled(eventId: string): boolean;
  ticketsSold(eventId: string): number;
  eventMoney(eventId: string): Money;
  accountMoney(address: string): Money;
  /** The last page this server published for each website and event page, and the feed it sits behind. */
  builds(): Array<{ kind: "site" | "event"; id: string; owner: string; latestRef: string; past?: string[]; manifest: string }>;
  /** That record cannot be read, so `builds` is empty for a reason that is not "none". */
  pagesUnread(): boolean;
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

export interface FileCheck {
  ref: string;
  /** What to know before it comes down. */
  warning?: string;
  /** Named by hand it still comes down: something illegal need not be a picture. */
  notPicture?: true;
  /** Nobody could say just now what it is. */
  unread?: true;
  /** Stored for a website of the same account, and not in this one's saved design. "down" leaves it: name it by hand. */
  notInDesign?: true;
  /** Other public events that show it. */
  alsoShownBy?: string[];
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
  feedSigner?: string;
  listed?: boolean;
  cancelled?: boolean;
  ticketsSold?: number;
  money?: Money;
  /** The account's events, whichever kind was asked about: is this one page, or the person? */
  events?: Array<{ eventId: string; title: string }>;
  sites?: string[];
  /** What our gateway will refuse. */
  refs: string[];
  /**
   * What the event or website shows. The takedown must say whether they come down too, and "down" takes
   * only those seen to be pictures: its maker chose these addresses, and could name anybody's file.
   */
  pictures: FileCheck[];
  /** The files named by hand: `refs`, or the one asked about. */
  files: FileCheck[];
  /** What this preview could not see, or leaves up. */
  notes: string[];
  /** Send this back to confirm: it changes when what is behind the id does. */
  confirm: string;
}

const codeOf = (p: Omit<Preview, "confirm">): string => {
  // Not `unread`: a slow read would then refuse a takedown of exactly what was seen. Nor what "down" leaves:
  // somebody storing pictures without pause would then never be taken down.
  const looked = (files: FileCheck[]) => files.map((f) => [f.ref, !!f.notPicture, f.alsoShownBy ?? []]);
  return createHash("sha256")
    .update(JSON.stringify([p.kind, p.id, p.found, p.title ?? null, p.owner ?? null, (p.events ?? []).length, p.sites ?? [], [...p.refs].sort(), looked(p.pictures.filter((f) => !f.notInDesign)), looked(p.files)]))
    .digest("hex")
    .slice(0, 8);
};

/** Then it goes on without: something that must come down cannot wait for a store that does not answer. */
const READ_WAIT_MS = 15_000;

async function inTime<T>(read: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("no answer in time")), READ_WAIT_MS); });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

const CHECKS_AT_ONCE = 16;
/** After this the rest are reported as unchecked, or a slow store would hold the operator's request. */
const CHECKS_WAIT_MS = 20_000;

/**
 * What an operator should know before a file comes down. The organiser signs the address of a picture,
 * so it may name anything: a genuine event's poster (a copied event uses the very same file), somebody's
 * profile photo, a page. No record says whose it is, so a person looks and decides.
 */
async function checkFiles(refs: string[], own: string | null, deps: TakedownDeps): Promise<FileCheck[]> {
  const until = Date.now() + CHECKS_WAIT_MS;
  const out: FileCheck[] = [];
  for (let i = 0; i < refs.length; i += CHECKS_AT_ONCE) {
    const ask = Date.now() < until;
    out.push(...(await Promise.all(refs.slice(i, i + CHECKS_AT_ONCE).map((ref) => checkFile(ref, own, deps, ask)))));
  }
  return out;
}

async function checkFile(ref: string, own: string | null, deps: TakedownDeps, ask: boolean): Promise<FileCheck> {
  if (isOthers(ref, null, deps)) return { ref, notPicture: true, warning: "It is not a picture: it is a page or the app" };
  const [what, shown] = ask
    ? await Promise.all([deps.pictureAt(ref).catch(() => "unreadable" as const), deps.eventsShowing(ref).catch(() => null)])
    : ["unreadable" as const, null];
  const others = (shown ?? []).filter((e) => e.eventId !== own);
  const unsure = what === "unreadable" || shown === null;
  const says = [
    ...(what === "other" ? ["It is not a picture: it could be part of the app, or of every website"] : []),
    ...(others.length > 0 ? [`Another event shows it too: ${others.slice(0, 5).map((e) => `${e.title} (${e.eventId})`).join(", ")}`] : []),
    ...(unsure ? ["It could not be checked fully just now"] : []),
  ];
  return {
    ref,
    ...(says.length > 0 ? { warning: says.join(". ") } : {}),
    ...(what === "other" ? { notPicture: true as const } : {}),
    ...(what === "unreadable" ? { unread: true as const } : {}),
    ...(others.length > 0 ? { alsoShownBy: others.map((e) => e.eventId).sort() } : {}),
  };
}

/** The app, or a page of somebody other than `owner`: a takedown never names those. */
function isOthers(ref: string, owner: string | null, deps: TakedownDeps): boolean {
  if (ref === deps.appRef()) return true;
  return deps.builds().some((b) => (b.latestRef === ref || b.manifest === ref || !!b.past?.includes(ref)) && b.owner !== owner);
}

const text = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

/**
 * The files behind the pictures its maker signed. A page puts whatever they wrote behind our gateway's address, so one
 * written another way (`<address>?x`) still shows. What cannot be told for certain is said, never dropped.
 */
function pictureRefs(signed: unknown[], notes: string[]): string[] {
  const refs: string[] = [], odd: string[] = [];
  for (const x of signed) {
    if (!x || (typeof x === "string" && /^0*$/.test(x))) continue;
    const plain = typeof x === "string" ? canonicalId("ref", x) : null;
    const inside = plain ?? (typeof x === "string" ? /[0-9a-f]{64}/i.exec(x)?.[0].toLowerCase() : undefined);
    if (inside) refs.push(inside);
    if (!plain) odd.push(String(typeof x === "string" ? x : JSON.stringify(x)).slice(0, 100));
  }
  if (odd.length > 0) {
    notes.push(`${odd.length} of its pictures ${odd.length === 1 ? "is" : "are"} not written as a plain address, so what the page shows may not be listed here: look at the page, and take any other file down by itself. ${odd.slice(0, 3).map((x) => JSON.stringify(x)).join(", ")}`);
  }
  return refs;
}

/** Enough to find one on a page by eye. The rest are counted in a note. */
const MAX_STORED_PICTURES = 100;

function notInDesign(stored: string[], shows: string[], notes: string[]): FileCheck[] {
  const more = [...new Set(stored)].filter((h) => !shows.includes(h));
  if (more.length > MAX_STORED_PICTURES) notes.push(`${more.length - MAX_STORED_PICTURES} older pictures its account stored are not listed.`);
  return more.slice(0, MAX_STORED_PICTURES).map((ref) => ({
    ref, notInDesign: true as const,
    warning: "Its account stored this for a website, and it is not in this one's saved design. Hiding its pictures does not take this one: if the page shows it, take the file down by itself",
  }));
}

/** Other files an operator names, in one spelling. Null when one is not an address. */
export function cleanRefs(refs: string[]): string[] | null {
  const clean = refs.map((h) => canonicalId("ref", h));
  return clean.includes(null) ? null : [...new Set(clean as string[])];
}

/** `named`: other files to refuse with it (`cleanRefs`). */
export async function previewTakedown(kind: TakedownKind, rawId: string, deps: TakedownDeps, named: string[] = []): Promise<Preview | null> {
  const id = canonicalId(kind, rawId);
  if (id === null) return null;
  const verdict = verdictOf(kind, id);
  const known = getTakedown(kind, id)?.refs ?? [];
  const notes: string[] = [];
  if (verdict === "unknown") notes.push(FOLDER_UNREADABLE);
  if (deps.pagesUnread()) notes.push("The record of published pages cannot be read: this names none of its pages, and cannot tell if a file is somebody else's page. Press again once it is repaired.");
  const eventsOf = async (address: string | undefined) => {
    if (!address) return [];
    return inTime(deps.creatorEvents(address)).catch(() => {
      notes.push(`The account's list of events could not be read.${kind === "account" ? " Some of its events may stay up: press again when it can be." : ""}`);
      return [];
    });
  };
  const done = async (p: Omit<Preview, "confirm" | "kind" | "id" | "verdict" | "pictures" | "files" | "notes"> & { pictures?: string[]; alsoStored?: string[] }): Promise<Preview> => {
    const { pictures: shows = [], alsoStored = [], ...rest } = p;
    const pictures = [...await checkFiles([...new Set(shows)], kind === "event" ? id : null, deps), ...notInDesign(alsoStored, shows, notes)];
    const files = await checkFiles([...new Set([...(kind === "ref" ? [id] : []), ...named])], kind === "event" ? id : null, deps);
    if (pictures.length + files.length > 0) notes.push("Files are checked against public events only: an unlisted event, a website or a profile may show the same one.");
    if (!p.found) notes.push("Nothing here knows this id. Check it before you go on.");
    const full = { kind, id, verdict, ...rest, refs: [...new Set([...known, ...rest.refs])], pictures, files, notes };
    return { ...full, confirm: codeOf(full) };
  };

  if (kind === "ref") return done({ found: true, refs: [id] });

  const builds = deps.builds().filter((b) => (kind === "account" ? b.owner === id : b.kind === kind && b.id === id));
  const recordedPages = builds.flatMap((b) => [b.manifest, b.latestRef, ...(b.past ?? [])]);
  /** With every page the server built for it, also one from before the record of pages kept earlier ones. */
  const pagesFor = (address: string | undefined): string[] => {
    const stored = address ? deps.stored(address) : [];
    return [...recordedPages, ...stored.flatMap((u) => (u.kind === "page" && (kind === "account" || (u.of === kind && u.id === id)) ? [u.ref] : []))];
  };

  if (kind === "site") {
    const site = await inTime(deps.site(id)).catch(() => {
      notes.push("The website could not be read, so its pictures are not listed here and stay up. Preview it again later.");
      return null;
    });
    const owner = builds[0]?.owner ?? site?.owner.toLowerCase();
    const pictures = pictureRefs(site?.pictures ?? [], notes);
    if (site) notes.push("Its pictures are listed from its saved design. The published page may be older, or show one from elsewhere: look at the page, and take any other file down by itself.");
    return done({
      found: builds.length > 0 || !!site,
      ...(text(site?.name) ? { title: text(site?.name) } : {}),
      ...(owner ? { owner } : {}),
      ...(site?.feedSigner ? { feedSigner: site.feedSigner.toLowerCase() } : {}),
      events: await eventsOf(owner),
      refs: pagesFor(owner),
      pictures,
      alsoStored: owner ? deps.stored(owner).flatMap((u) => (u.kind === "picture" ? [u.ref] : [])) : [],
    });
  }
  if (kind === "account") {
    const events = await eventsOf(id);
    const sites = builds.filter((b) => b.kind === "site").map((b) => b.id).sort();
    notes.push("Its pictures stay on our gateway: take down the event or website that shows one, or the file by itself.");
    return done({ found: events.length > 0 || sites.length > 0, owner: id, events, sites, money: deps.accountMoney(id), refs: pagesFor(id) });
  }
  const event = await inTime(deps.event(id)).catch(() => null);
  const owner = deps.creatorOf(id) ?? canonicalId("account", text(event?.creator) ?? "") ?? undefined;
  const signer = deps.signerOf(id);
  const pictures = pictureRefs([event?.imageHash], notes);
  if (!event) notes.push("The event could not be read, so its picture is not listed here and stays up. Preview it again later.");
  const onSites = deps.builds().filter((b) => b.kind === "site" && b.owner === owner).map((b) => b.id).sort();
  notes.push(`A website that lists it keeps its words in its own files until that website is published again, and this leaves them up.${onSites.length > 0 ? ` Its organiser's: ${onSites.join(", ")}.` : ""} If that cannot wait, take the website down too.`);
  return done({
    found: !!event || !!owner,
    ...(text(event?.title) ? { title: text(event?.title) } : {}),
    ...(owner ? { owner } : {}),
    ...(signer ? { feedSigner: signer } : {}),
    listed: deps.isListed(id),
    cancelled: deps.isCancelled(id),
    ticketsSold: deps.ticketsSold(id),
    money: deps.eventMoney(id),
    events: await eventsOf(owner),
    refs: pagesFor(owner),
    pictures,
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
  /** "down" or "leave". Required when the preview lists any. */
  picture?: string;
  /** Other files to refuse on our gateway. */
  refs?: string[];
}

export type TakedownOutcome =
  | { ok: true; created: boolean; row: TakedownRow; gatewayTold: boolean; picturesLeft: string[]; notes: string[] }
  | { ok: false; status: 400 | 409 | 503; error: string };

export async function takeDown(req: TakedownRequest, deps: TakedownDeps): Promise<TakedownOutcome> {
  if (!TAKEDOWN_REASONS.includes(req.reason as (typeof TAKEDOWN_REASONS)[number])) {
    return { ok: false, status: 400, error: `\`reason\` is one of ${TAKEDOWN_REASONS.join(", ")}` };
  }
  const extra = cleanRefs(req.refs ?? []);
  if (!extra) return { ok: false, status: 400, error: "`refs` are 64-character Swarm addresses" };
  const p = await previewTakedown(req.kind, req.id, deps, extra);
  if (!p) return { ok: false, status: 400, error: `Not a valid ${req.kind} id` };
  if (p.pictures.some((f) => !f.notInDesign) && req.picture !== "down" && req.picture !== "leave") {
    return { ok: false, status: 400, error: 'Look at its pictures, then say `picture`: "down" or "leave"' };
  }
  const pictures = req.picture === "down" ? p.pictures.filter((f) => !f.notPicture && !f.unread && !f.notInDesign).map((f) => f.ref) : [];
  if (p.files.map((f) => f.ref).some((h) => isOthers(h, req.kind === "ref" ? null : p.owner ?? null, deps))) {
    return { ok: false, status: 400, error: "One of those is the WoCo app or somebody else's page. Take a page down by its website or event id." };
  }
  if (req.confirm !== p.confirm) {
    return { ok: false, status: 409, error: "`confirm` does not match. Preview it again, with the same `refs`: what is behind this id is not what you saw." };
  }
  // Also what an earlier press took: a repeat only adds, so a "leave" after a "down" leaves nothing up.
  const refs = [...p.refs, ...extra, ...pictures];
  const picturesLeft = p.pictures.map((f) => f.ref).filter((h) => !refs.includes(h));
  const recorded = recordTakedown({
    kind: req.kind,
    id: p.id,
    reason: req.reason,
    by: req.by,
    ...(req.note ? { note: req.note } : {}),
    ...(req.report ? { report: req.report } : {}),
    refs,
    ...(req.kind === "account" ? { events: (p.events ?? []).map((e) => e.eventId) } : {}),
    about: {
      ...(p.owner ? { owner: p.owner } : {}),
      ...(p.feedSigner ? { feedSigner: p.feedSigner } : {}),
      ...(picturesLeft.length > 0 ? { picturesLeft } : {}),
    },
  });
  if (!recorded.ok) {
    if (recorded.why === "bad-id") return { ok: false, status: 400, error: `Not a valid ${req.kind} id` };
    return {
      ok: false,
      status: 503,
      error: {
        folder: FOLDER_UNREADABLE,
        unreadable: "The takedown record for this cannot be read, so it was not changed. What it names is already down.",
        "not-saved": "Not saved to disk: NOTHING was taken down",
      }[recorded.why],
    };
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
  return { ok: true, created: recorded.created, row: getTakedown(req.kind, p.id) ?? recorded.row, gatewayTold, picturesLeft: picturesLeft.filter((h) => !isRefDenied(h)), notes: p.notes };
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
    const creator = row.kind === "account" ? row.id : deps.creatorOf(row.id) ?? canonicalId("account", text((await deps.event(row.id).catch(() => null))?.creator) ?? "");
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
    return {
      ok: false,
      status: 503,
      error: {
        folder: "The takedown folder on the server cannot be read, so nothing was changed. Repair it and restart the server first.",
        unreadable: "The record cannot be read. Repair the file first: until then it stays down.",
        "not-saved": "Not saved to disk: it is still down",
      }[done.why],
    };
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
