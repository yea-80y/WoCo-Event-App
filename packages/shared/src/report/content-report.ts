/**
 * Reporting something on WoCo: an event page, a website, a profile, or WoCo itself.
 *
 * The Online Safety Act 2023 asks for a way to report illegal content that is easy to find
 * and use (s.20) and a complaints procedure that also covers our own decisions (s.21). Both
 * go through this one form, so a person never has to work out which of the two they need.
 *
 * Nobody has to sign in or say who they are. An email address is asked for only so that we
 * can answer.
 */

import type { Hex0x } from "../types.js";

export type ReportTargetKind = "event" | "site" | "profile" | "other";

export interface ReportReason {
  id: string;
  label: string;
  /** How long an unanswered report may wait before the operator alarm goes red. */
  dueHours: number;
}

const URGENT_HOURS = 24;
/** Five working days with the weekend in it. */
const NORMAL_HOURS = 7 * 24;

/**
 * Ids are stored with each report: never reuse or rename one.
 * `intimate` has 48 hours in law (s.10(3A)); the alarm leaves a day of that to act in.
 */
export const REPORT_REASONS = [
  { id: "child-abuse", label: "Sexual content involving a child, or someone grooming a child", dueHours: URGENT_HOURS },
  { id: "intimate", label: "A private sexual image shared without consent", dueHours: URGENT_HOURS },
  { id: "violence", label: "Threats, harassment, hate or terrorism", dueHours: URGENT_HOURS },
  { id: "self-harm", label: "Encouraging suicide or self-harm", dueHours: URGENT_HOURS },
  { id: "scam", label: "A scam or a fake event", dueHours: URGENT_HOURS },
  { id: "illegal-sale", label: "Drugs, weapons or something else illegal for sale", dueHours: URGENT_HOURS },
  { id: "other-illegal", label: "Something else you think is illegal", dueHours: URGENT_HOURS },
  { id: "personal", label: "Your personal information", dueHours: NORMAL_HOURS },
  { id: "copyright", label: "Your work used without permission", dueHours: NORMAL_HOURS },
  { id: "decision", label: "WoCo removed or limited something of yours", dueHours: NORMAL_HOURS },
  { id: "woco", label: "A complaint about WoCo", dueHours: NORMAL_HOURS },
  { id: "other", label: "Something else", dueHours: NORMAL_HOURS },
] as const satisfies readonly ReportReason[];

export type ReportReasonId = (typeof REPORT_REASONS)[number]["id"];

export function reportReason(id: string): ReportReason | null {
  return REPORT_REASONS.find((r) => r.id === id) ?? null;
}

export const REPORT_MAX_DETAILS = 4_000;
export const REPORT_MAX_LINK = 500;
export const REPORT_MAX_EMAIL = 254;

export interface ReportTarget {
  kind: ReportTargetKind;
  /** The event id, site id or account address. Absent for `other`. */
  id?: string;
}

/** Whose image it is, asked only for `intimate`: the subject, someone acting for them, or anyone else. */
export type IntimateReporter = "subject" | "behalf" | "other";

export interface ContentReportInput {
  target: ReportTarget;
  reason: ReportReasonId;
  details: string;
  /** Only with `intimate`. */
  reporter?: IntimateReporter;
  /** Only with `intimate`: made in good faith, and true as far as the reporter knows. */
  declared?: true;
  /** Where it is, in the reporter's words: a link, usually. */
  link?: string;
  email?: string;
}

/** The server's `isSafeIdParam`. */
const ID_RE = /^[0-9a-zA-Z_-]{8,100}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
/** One plain address: it becomes a Reply-To, so no names, lists or line breaks. */
const EMAIL_RE = /^[^\s@<>,;:"'()[\]\\]+@[^\s@<>,;:"'()[\]\\]+\.[^\s@<>,;:"'()[\]\\]+$/;

/** What a report link names, or null when it names nothing that could exist. */
export function parseReportTarget(kind: unknown, id: unknown): ReportTarget | null {
  if (kind === "other") return { kind };
  if (typeof id !== "string") return null;
  if (kind === "profile") return ADDRESS_RE.test(id) ? { kind, id: id.toLowerCase() as Hex0x } : null;
  if (kind === "event" || kind === "site") return ID_RE.test(id) ? { kind, id } : null;
  return null;
}

/**
 * Does it hold everything s.20A(2) asks for, which starts the 48-hour clock in law? One that does
 * not is still a report of illegal content and is handled on the same alarm: this decides only
 * what the operator is told, never whether a report is taken.
 */
export function isIntimateImageReport(r: Pick<ContentReportInput, "reason" | "reporter" | "declared" | "email">): boolean {
  return r.reason === "intimate" && (r.reporter === "subject" || r.reporter === "behalf") && r.declared === true && !!r.email;
}

export type ParsedReport = { ok: true; report: ContentReportInput } | { ok: false; error: string };

const text = (x: unknown): string => (typeof x === "string" ? x.trim() : "");

/** The one check for the form and the server, so neither accepts what the other refuses. */
export function parseContentReport(body: unknown): ParsedReport {
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const t = (typeof b.target === "object" && b.target !== null ? b.target : {}) as Record<string, unknown>;

  const target = parseReportTarget(t.kind, t.id);
  if (!target) return { ok: false, error: "This report link is broken. Open the report page again from the thing you are reporting." };

  const reason = typeof b.reason === "string" ? reportReason(b.reason) : null;
  if (!reason) return { ok: false, error: "Choose what is wrong." };

  const link = text(b.link);
  if (link.length > REPORT_MAX_LINK) return { ok: false, error: `Keep the link under ${REPORT_MAX_LINK} characters.` };

  const details = text(b.details);
  if (details.length > REPORT_MAX_DETAILS) return { ok: false, error: `Keep the details under ${REPORT_MAX_DETAILS} characters.` };
  // A named page and a reason are already enough to act on. With no page, something has to say what it is about.
  if (target.kind === "other" && !link && !details) return { ok: false, error: "Tell us what this is about, or paste a link to it." };

  const email = text(b.email);
  if (email && (email.length > REPORT_MAX_EMAIL || !EMAIL_RE.test(email))) {
    return { ok: false, error: "Check the email address, or leave it empty." };
  }

  const intimate = reason.id === "intimate";
  const reporter = b.reporter === "subject" || b.reporter === "behalf" || b.reporter === "other" ? b.reporter : null;
  if (intimate && !reporter) return { ok: false, error: "Tell us whether the image is of you." };

  return {
    ok: true,
    report: {
      target,
      reason: reason.id as ReportReasonId,
      details,
      ...(intimate && reporter ? { reporter } : {}),
      ...(intimate && b.declared === true ? { declared: true as const } : {}),
      ...(link ? { link } : {}),
      ...(email ? { email } : {}),
    },
  };
}
