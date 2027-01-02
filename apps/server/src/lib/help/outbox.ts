/**
 * Requests for a hand with a website (`packages/shared/src/help/help-request.ts`), on their way to our inbox.
 *
 *   .data/no-backup/help-requests/{id}.json   one not yet emailed to us, fsynced before the person is told it arrived
 *
 * The email is the record: the file goes when it has left, so no name or phone number stays on the
 * server, and it stays out of the backup so that none stays there either. A failed send is tried
 * again from the file. One that cannot be read is never written over, and `/api/health` alarms.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SUPPORT_EMAIL } from "@woco/shared";
import { HELP_REPLY_HOURS, parseHelpRequest, type HelpRequest } from "@woco/shared/help/help-request";
import { SENT_SITE_DAYS, SENT_SITE_ROUTE } from "@woco/shared/site/sent-site";
import { getFromAddress } from "../email/client.js";
import { companyFooterHtml, companyFooterText } from "../email/company-footer.js";
import { redactAddresses } from "../email/failure-ledger.js";
import { sendEmail } from "../email/send.js";
import type { OutboundEmail } from "../email/types.js";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "no-backup", "help-requests");
const TAG = "help-requests";
const APP = "https://woco.eth.limo";
const FILE_RE = /^[0-9a-f]{24}\.json$/;
/** Nobody has been told about a request still here after this. */
export const UNSENT_ALARM_MS = 30 * 60_000;
/** Bounds the disk while mail is down (about 15 KB each at most). */
export const MAX_WAITING = 1_000;

export interface WaitingHelp {
  v: 1;
  id: string;
  createdAt: number;
  request: HelpRequest;
  /** Opens the website that came with it (`lib/sent-site/store.ts`). */
  key?: string;
}

const rows = new Map<string, WaitingHelp>();
let unreadable = 0;
let dirUnreadable = false;
let loaded = false;

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  if (!existsSync(DIR)) return;
  let names: string[];
  try {
    names = readdirSync(DIR).filter((n) => FILE_RE.test(n));
  } catch (err) {
    dirUnreadable = true;
    console.error(`[${TAG}] ${DIR} cannot be listed - nobody can ask for help until it is restored:`, err);
    return;
  }
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const r = JSON.parse(readFileSync(join(DIR, name), "utf-8")) as Partial<WaitingHelp>;
      const parsed = parseHelpRequest(r.request);
      if (r.v !== 1 || r.id !== id || typeof r.createdAt !== "number" || !parsed.ok || (r.key !== undefined && typeof r.key !== "string")) throw new Error("unrecognised shape");
      rows.set(id, { v: 1, id, createdAt: r.createdAt, request: parsed.request, ...(r.key !== undefined ? { key: r.key } : {}) });
    } catch (err) {
      unreadable++;
      console.error(`[${TAG}] ${name} is unreadable and left untouched:`, err instanceof Error ? err.message : err);
    }
  }
}

/** Null when it is not on disk: the person must then be told, not thanked. */
export function addHelpRequest(request: HelpRequest, key: string | null, now = Date.now()): WaitingHelp | null {
  ensureLoaded();
  if (dirUnreadable || rows.size >= MAX_WAITING) return null;
  const r: WaitingHelp = { v: 1, id: randomBytes(12).toString("hex"), createdAt: now, request, ...(key ? { key } : {}) };
  if (!writeJsonAtomic(join(DIR, `${r.id}.json`), r, TAG)) return null;
  rows.set(r.id, r);
  return r;
}

/** UK time: that is where the promise is kept. */
const clock = (ts: number): string =>
  new Date(ts).toLocaleString("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function buildHelpEmail({ createdAt, request: r, key }: WaitingHelp): OutboundEmail {
  const due = clock(createdAt + HELP_REPLY_HOURS * 60 * 60_000);
  const lines = [
    "Somebody needs a hand with their website.",
    "",
    `Reply by: ${due} (UK time)`,
    `Name: ${r.name ?? "not given"}`,
    `Phone: ${r.phone ?? "not given"}`,
    `Email: ${r.email ?? "not given"}`,
    ...(r.when ? [`A good time to ring: ${r.when}`] : []),
    "",
    ...(r.design && key
      ? [
          `Their website so far (the link works for ${SENT_SITE_DAYS} days, keep it to yourself):`,
          `${APP}/#${SENT_SITE_ROUTE}/${r.design}-${key}`,
          'To hand it back: open it, finish it, press "Send to someone", and send them the new link.',
        ]
      : r.design || r.designMissed
        ? ["They have started a website, but it did not come along with this message."]
        : ["They have not sent a website along."]),
    "",
    "Never ask for a passkey, a code or a card number.",
    "",
    "What they wrote (not checked, links included):",
    // Marked line by line: what they wrote cannot pass for one of ours.
    ...(r.words ?? "(nothing more)").split("\n").map((l) => `> ${l}`),
  ];
  const text = lines.join("\n");
  return {
    from: `"WoCo help" <${getFromAddress()}>`,
    to: [SUPPORT_EMAIL],
    ...(r.email ? { replyTo: [r.email] } : {}),
    subject: `Needs a hand: reply by ${due}`,
    // Plain text in a <pre>: nothing a stranger typed is read as markup. A mail program may still link an address in it.
    html: `<pre style="font:14px/1.5 system-ui,sans-serif;white-space:pre-wrap">${esc(text)}</pre>${companyFooterHtml("#6b6a63")}`,
    text: `${text}\n${companyFooterText()}`,
  };
}

type Send = (msg: OutboundEmail) => Promise<void>;
const live: Send = (msg) => sendEmail(msg, { noLedger: true, addressFree: true, context: { kind: "help-request" } });
let send = live;

/** A flood must not bury the inbox. What is over waits on disk, oldest first, and `/api/health` alarms. */
const MAILS = [{ limit: 60, windowMs: 60 * 60_000 }];
let mails = new SlidingWindowLimiter(MAILS, 1);
const sending = new Set<string>();
/** Id -> how often it could not be sent. */
const failed = new Map<string, number>();
const TRIED_AT_ONCE = 60;

/** Never throws: it is on disk already. */
export async function mailHelpRequest(r: WaitingHelp): Promise<boolean> {
  if (!rows.has(r.id) || sending.has(r.id) || !mails.peek("all", Date.now(), sending.size + 1)) return false;
  sending.add(r.id);
  try {
    await send(buildHelpEmail(r));
    mails.record("all");
  } catch (err) {
    failed.set(r.id, (failed.get(r.id) ?? 0) + 1);
    console.error(`[${TAG}] one is saved but could not be emailed; it will be tried again:`, redactAddresses(err instanceof Error ? err.message : String(err)));
    return false;
  } finally {
    sending.delete(r.id);
  }
  rows.delete(r.id);
  failed.delete(r.id);
  try {
    rmSync(join(DIR, `${r.id}.json`), { force: true });
  } catch (err) {
    // It would be emailed again after a restart, which is the better mistake.
    console.error(`[${TAG}] one was emailed but its file could not be deleted:`, err instanceof Error ? err.message : err);
  }
  return true;
}

/** The ones that failed least go first, so one that never can be sent holds nobody else up. */
export async function retryHelpRequests(): Promise<void> {
  ensureLoaded();
  const tries = (r: WaitingHelp): number => failed.get(r.id) ?? 0;
  const next = [...rows.values()].sort((a, b) => tries(a) - tries(b) || a.createdAt - b.createdAt).slice(0, TRIED_AT_ONCE);
  for (const r of next) await mailHelpRequest(r);
}

/** Counts only: the page is public. */
export function helpRequestsHealth(now = Date.now()) {
  ensureLoaded();
  const unsent = [...rows.values()].filter((r) => now - r.createdAt >= UNSENT_ALARM_MS).length;
  return { ok: !dirUnreadable && unreadable === 0 && unsent === 0 && rows.size < MAX_WAITING / 2, unsent, unreadable: dirUnreadable ? "all" : unreadable };
}

export function _setHelpSenderForTest(fn: Send | null): void {
  send = fn ?? live;
  mails = new SlidingWindowLimiter(MAILS, 1);
}
/** Tests only: read the folder again as a restart would. */
export function _reloadHelpForTest(): void {
  rows.clear();
  failed.clear();
  unreadable = 0;
  dirUnreadable = false;
  loaded = false;
}
