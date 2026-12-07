import type { RotationProgress } from "./rotate.js";

/**
 * What a passkey removal (#186) shows the person while it runs, in the order it happens. Every line names real
 * work: the websites and event pages are moved after the passkey is off the account, and before this list they
 * ran under lines that were all ticked (owner test 12-07: it looked finished, or stuck).
 */
export const REMOVAL_STEPS = [
  { id: "keys", label: "Making new keys" },
  { id: "events", label: "Moving your events" },
  { id: "copy", label: "Copying your profile and website settings" },
  { id: "onchain", label: "Taking the passkey off your account" },
  { id: "signout", label: "Signing the passkey out" },
  { id: "sites", label: "Moving your websites" },
  { id: "pages", label: "Moving your event pages" },
  { id: "finish", label: "Finishing up" },
] as const;

/** The line a progress report belongs to. */
export function removalStepIndex(p: RotationProgress): number {
  switch (p.step) {
    case "keys":
      return 0;
    case "events":
      return 1;
    case "sites":
    case "profile":
      return 2;
    case "onchain":
      return 3;
    case "after":
      switch (p.part) {
        case "server":
        case "records":
        case "organiser":
          return 4;
        case "sites":
          return 5;
        case "pages":
          return 6;
        default:
          return 7;
      }
  }
}

/** "3 of 8" for the steps that count, once they know their total. */
export function removalStepCount(p: RotationProgress): { done: number; total: number } | null {
  const counts = p.step === "events" || (p.step === "after" && (p.part === "sites" || p.part === "pages"));
  return counts && p.total > 0 ? { done: p.done, total: p.total } : null;
}

// Rough seconds, measured 12-07 on a live account with 8 events and 5 websites (events ~10 s each, websites
// ~25 s each, one at a time; the rest ~90 s in all, a named event page included). Update them when the removal
// changes speed.
const FIXED_S = 90;
const PER_EVENT_S = 10;
const PER_SITE_S = 25;

export interface RemovalWorkload {
  events: number;
  sites: number;
}

export function removalMinutes(w: RemovalWorkload): number {
  return Math.max(1, Math.round((FIXED_S + w.events * PER_EVENT_S + w.sites * PER_SITE_S) / 60));
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The confirm's time line: how long, and why, before the person commits. Unread counts = no number. */
export function removalEstimate(w: RemovalWorkload | null): string {
  if (!w) return "This can take a few minutes - keep this page open.";
  const m = removalMinutes(w);
  const what = [w.events > 0 ? plural(w.events, "event") : null, w.sites > 0 ? plural(w.sites, "website") : null].filter(Boolean);
  const lead = what.length > 0 ? `With ${what.join(" and ")} to move, this` : "This";
  return `${lead} takes about ${m === 1 ? "a minute" : `${m} minutes`} - keep this page open.`;
}

/**
 * How much a removal would move, from the platform's lists: a hint for the estimate, null when unread. Opening
 * the confirm never asks for a passkey: the site list is read only on a session already here.
 */
export async function readRemovalWorkload(parent: string): Promise<RemovalWorkload | null> {
  try {
    const [{ getEventsByCreatorResult }, { authGet }] = await Promise.all([import("../api/events.js"), import("../api/client.js")]);
    const [events, sites] = await Promise.all([
      getEventsByCreatorResult(parent),
      authGet<unknown[]>("/api/sites/mine", undefined, { establish: false }),
    ]);
    if (!events.ok || !sites.ok) return null;
    return { events: (events.data ?? []).length, sites: (sites.data ?? []).length };
  } catch {
    return null;
  }
}
