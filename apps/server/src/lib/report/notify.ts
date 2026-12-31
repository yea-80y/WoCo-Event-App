/**
 * The email that tells us a report came in, to the address people already write to.
 *
 * It carries the report itself: whoever reads that inbox has to be able to act without a server
 * login. A failed send is retried from the stored report, never by the mail queue, which would
 * keep a second copy and could send twice.
 */

import { isIntimateImageReport, reportReason, SUPPORT_EMAIL } from "@woco/shared";
import { getFromAddress } from "../email/client.js";
import type { OutboundEmail } from "../email/types.js";
import { companyFooterHtml, companyFooterText } from "../email/company-footer.js";
import { redactAddresses } from "../email/failure-ledger.js";
import { sendEmail } from "../email/send.js";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { markSent, unsentReports, type StoredReport } from "./store.js";

const APP = "https://woco.eth.limo";

/** Where the reported thing is, built from its checked id and never from what the reporter typed. */
export function targetLink(t: StoredReport["target"]): string | null {
  if (t.kind === "event") return `${APP}/#/event/${t.id}`;
  if (t.kind === "profile") return `${APP}/#/profile/${t.id}`;
  return null;
}

/** What the law asks of us for this kind, said where it will be read. */
function duty(r: StoredReport): string {
  if (r.reason === "child-abuse") {
    return "Do not save, copy or forward any image. Take the page down, then report it to the National Crime Agency.";
  }
  if (isIntimateImageReport(r)) return "By law this must be down within 48 hours of the time above.";
  if (r.reason === "intimate") return "Treat it as due within 48 hours of the time above, although the report is missing something the law asks for.";
  return "";
}

const REPORTER = { subject: "the person in the image", behalf: "acting for the person in the image", other: "someone else" } as const;

export function buildReportEmail(r: StoredReport): OutboundEmail {
  const what = reportReason(r.reason)?.label ?? r.reason;
  const target = r.target.kind === "other" ? "no page named" : `${r.target.kind} ${r.target.id}`;
  const link = targetLink(r.target);
  const lines = [
    `Reference: ${r.id}`,
    `Received: ${r.createdAt}`,
    `What: ${what}`,
    `About: ${target}`,
    ...(link ? [`Open it: ${link}`] : []),
    ...(r.reporter ? [`Reported by: ${REPORTER[r.reporter]}${r.declared ? ", who declared it true and in good faith" : ""}`] : []),
    `Answer to: ${r.email ?? "no address given"}`,
    ...(duty(r) ? ["", duty(r)] : []),
    "",
    "What they wrote (not checked, links included):",
    ...(r.link ? [r.link] : []),
    r.details || "(nothing more)",
  ];
  const text = lines.join("\n");
  return {
    from: `"WoCo reports" <${getFromAddress()}>`,
    to: [SUPPORT_EMAIL],
    ...(r.email ? { replyTo: [r.email] } : {}),
    subject: `Report ${r.id}: ${what}`,
    // Plain text in a <pre>: nothing a stranger typed becomes a link or an image in our inbox.
    html: `<pre style="font:14px/1.5 system-ui,sans-serif;white-space:pre-wrap">${esc(text)}</pre>${companyFooterHtml("#6b6a63")}`,
    text: `${text}\n${companyFooterText()}`,
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type Send = (msg: OutboundEmail) => Promise<void>;
const live: Send = (msg) => sendEmail(msg, { noLedger: true, addressFree: true, context: { kind: "content-report" } });
let send = live;

/** A flood must not bury the inbox. What is over waits on disk, soonest due first, and `/api/health` alarms. */
const MAILS_PER_HOUR = 60;
let mails = new SlidingWindowLimiter([{ limit: MAILS_PER_HOUR, windowMs: 60 * 60_000 }], 1);

const sending = new Set<string>();

/** Never throws: the report is on disk already, and `/api/health` alarms while its email is owed. */
export async function notifyReport(r: StoredReport): Promise<boolean> {
  // Those on their way count too, or a burst arriving together would all pass.
  if (sending.has(r.id) || !mails.peek("all", Date.now(), sending.size + 1)) return false;
  sending.add(r.id);
  try {
    await send(buildReportEmail(r));
    mails.record("all");
    return markSent(r.id);
  } catch (err) {
    console.error(`[content-reports] ${r.id} is saved but could not be emailed; it will be tried again:`, redactAddresses(err instanceof Error ? err.message : String(err)));
    return false;
  } finally {
    sending.delete(r.id);
  }
}

export async function retryUnsentReports(): Promise<void> {
  for (const r of unsentReports().slice(0, MAILS_PER_HOUR)) await notifyReport(r);
}

export function _setReportSenderForTest(fn: Send | null): void {
  send = fn ?? live;
  mails = new SlidingWindowLimiter([{ limit: MAILS_PER_HOUR, windowMs: 60 * 60_000 }], 1);
}
