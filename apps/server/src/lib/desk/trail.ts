/**
 * What was changed at the safety desk: shown there, and sent to our own inbox a minute later. A
 * change nobody made is the only sign a stolen sign-in gives, so it must be seen somewhere the
 * thief is not.
 *
 *   .data/desk-trail.json - the last thousand, newest last. Ids and our own words only.
 *
 * Losing it loses the list and nothing else: each decision is also kept with what it was about.
 * A file that will not parse is never overwritten; the emails still go, and `/api/health` `desk` alarms.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SUPPORT_EMAIL } from "@woco/shared";
import { getFromAddress } from "../email/client.js";
import { companyFooterHtml, companyFooterText } from "../email/company-footer.js";
import { redactAddresses } from "../email/failure-ledger.js";
import { sendEmail } from "../email/send.js";
import type { OutboundEmail } from "../email/types.js";
import { writeJsonAtomic } from "../marketing/persist.js";

const FILE = join(process.cwd(), ".data", "desk-trail.json");
const TAG = "desk-trail";
const KEPT = 1_000;
const IN_ONE_EMAIL = 200;
const UNTOLD_ALARM_MS = 30 * 60_000;

export interface DeskChange {
  at: string;
  by: string;
  what: string;
  /** Its email has left. */
  told?: true;
}

let changes: DeskChange[] = [];
let loaded = false, unreadable = false, unsaved = false;

function isTrail(x: unknown): x is { v: 1; changes: DeskChange[] } {
  const t = x as { v?: unknown; changes?: unknown } | null;
  return t?.v === 1 && Array.isArray(t.changes) && t.changes.every((l: DeskChange | null) => !!l && typeof l.at === "string" && typeof l.by === "string" && typeof l.what === "string");
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  if (!existsSync(FILE)) return;
  try {
    const t = JSON.parse(readFileSync(FILE, "utf-8")) as unknown;
    if (!isTrail(t)) throw new Error("unrecognised shape");
    changes = t.changes;
  } catch (err) {
    unreadable = true;
    console.error("[desk] the list of changes is unreadable and left untouched:", err instanceof Error ? err.message : err);
  }
}

function save(): void {
  unsaved = unreadable || !writeJsonAtomic(FILE, { v: 1, changes }, TAG);
}

/** The change is made already, so this never throws: what could not be written down is still emailed. */
export function noteChange(by: string, what: string, now = Date.now()): void {
  ensureLoaded();
  // One not emailed yet is never dropped for room.
  const old = changes.length - KEPT + 1;
  if (old > 0) changes = changes.filter((l, i) => i >= old || !l.told);
  changes.push({ at: new Date(now).toISOString(), by, what });
  save();
}

export function lastChanges(n = 50): DeskChange[] {
  ensureLoaded();
  return changes.slice(-n).reverse().map((l) => ({ ...l }));
}

export function buildDeskEmail(lines: DeskChange[], more: number): OutboundEmail {
  const text = [
    `${lines.length + more} change${lines.length + more === 1 ? " was" : "s were"} made at the safety desk:`, "",
    ...lines.map((l) => `${l.at.slice(0, 16).replace("T", " ")} UTC  ${l.what}  (${l.by})`),
    ...(more > 0 ? [`... and ${more} more, in the next email.`] : []),
    "", "If this was not you, somebody else is signed in. In Cloudflare: Zero Trust, Access controls, Applications, the desk, Edit. Take away its policy, so nobody new gets in, then press Revoke existing tokens, which ends the sign-ins there are.",
  ].join("\n");
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    from: `"WoCo safety desk" <${getFromAddress()}>`,
    to: [SUPPORT_EMAIL],
    subject: lines.length + more === 1 ? `Safety desk: ${lines[0]!.what}` : `Safety desk: ${lines.length + more} changes`,
    html: `<pre style="font:14px/1.5 system-ui,sans-serif;white-space:pre-wrap">${esc(text)}</pre>${companyFooterHtml("#6b6a63")}`,
    text: `${text}\n${companyFooterText()}`,
  };
}

type Send = (msg: OutboundEmail) => Promise<void>;
const live: Send = (msg) => sendEmail(msg, { noLedger: true, addressFree: true, context: { kind: "desk-change" } });
let send = live;
let telling = false;

/** Every minute. One email for all that is new, so a day of closing reports does not bury the inbox. */
export async function tellOfChanges(): Promise<void> {
  ensureLoaded();
  const due = changes.filter((l) => !l.told);
  if (telling || due.length === 0) return;
  telling = true;
  try {
    const now = due.slice(0, IN_ONE_EMAIL);
    await send(buildDeskEmail(now, due.length - now.length));
    for (const l of now) l.told = true;
    save();
  } catch (err) {
    console.error("[desk] the email about changes was not sent; it will be tried again:", redactAddresses(err instanceof Error ? err.message : String(err)));
  } finally {
    telling = false;
  }
}

/** Public, so never how many or what. */
export function deskTrailHealth(now = Date.now()) {
  ensureLoaded();
  const untold = changes.some((l) => !l.told && now - Date.parse(l.at) >= UNTOLD_ALARM_MS);
  return { ok: !unreadable && !unsaved && !untold, unreadable, unsaved, untold };
}

export function _setDeskSenderForTest(fn: Send | null): void {
  send = fn ?? live;
}

/** Tests only: read the file again as a restart would. */
export function _reloadTrailForTest(): void {
  changes = [];
  loaded = unreadable = unsaved = telling = false;
}
