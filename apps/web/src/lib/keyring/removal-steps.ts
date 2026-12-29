import { FEATURES } from "@woco/shared";
import type { AfterStep, FinishProgress, RotationProgress } from "./rotate.js";

/**
 * What a passkey removal (#186) shows the person while it runs, in the order it happens, up to the moment the passkey
 * is locked out. Websites, event pages, the contact list and likes move after that, in the background, on a line of
 * their own ({@link finishingLine}) - never as list lines ticked before they ran (owner test 12-07; Fable sign-off
 * item 5: a failed step shown ticked once the next one reported).
 */
export const REMOVAL_STEPS = [
  { id: "keys", label: "Making new keys" },
  { id: "copy", label: "Moving your events and websites to new keys" },
  { id: "onchain", label: "Taking the passkey off your account" },
  { id: "lockout", label: "Signing the passkey out" },
] as const;

/** The line a progress report belongs to. */
export function removalStepIndex(p: RotationProgress): number {
  switch (p.step) {
    case "keys":
      return 0;
    case "copy":
      return 1;
    case "onchain":
    case "confirming":
      return 2;
    case "lockout":
      return 3;
  }
}

/** "9 of 23" for the copy, once it knows its total. */
export function removalStepCount(p: RotationProgress): { done: number; total: number } | null {
  return p.step === "copy" && p.total > 0 ? { done: p.done, total: p.total } : null;
}

/** Under Safe, while Base's safe head is awaited: off the account, not "removed" yet (Fable 12-07 design, Words). */
export const CONFIRMING_ON_BASE_MESSAGE =
  "The passkey is off your account. WoCo is confirming it on Base - this takes a few minutes. You can leave this page; it finishes by itself.";

/** The same wait running out, for a recovery code (two doors PR 3): `FLIP_UNCONFIRMED_MESSAGE` in a code's words. */
export const OLD_CODE_CONFIRMING_MESSAGE =
  "Your old code is off your account and WoCo is still confirming it. It finishes by itself the next time you open WoCo.";

/** A device record the removal could not take off yet (`removeRecordAfterList` throws it; the done screen says it). */
export const RECORD_NOT_YET_REMOVED_MESSAGE =
  "That passkey is off your account onchain, but WoCo couldn't record it yet - it may still open your account until it does. WoCo tries again next time you open it; you can also try again now.";

const SERVER_NOT_TOLD_MESSAGE =
  "One last step didn't finish: until it does, the removed passkey may still be able to sign in. WoCo tries again the next time you open it.";

const EVENTS_NOT_MOVED_MESSAGE =
  "Some of your events haven't moved to the new keys yet: until they do, the removed passkey could still change their ticket settings. WoCo tries again the next time you open it.";

const SITES_NOT_MOVED_MESSAGE =
  "Some of your websites or event pages haven't moved to the new keys yet. They stay online as they are; WoCo tries again the next time you open it.";

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

function listed(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * The done screen's sentences for the steps left to do. A lock-out step left: only its sentences (the removed passkey
 * may still reach something) - nothing after it has run, and naming the moves would claim things the account may
 * not have (Fable 12-07 sign-off, finding 4). Otherwise what only moves; receipts only where they exist.
 */
export function unfinishedLines(unfinished: readonly (AfterStep | string)[], receipts: boolean = FEATURES.holdingReceiptsAllowed): string[] {
  const has = (s: AfterStep) => unfinished.includes(s);
  const out: string[] = [];
  if (has("server")) out.push(SERVER_NOT_TOLD_MESSAGE);
  if (has("records")) out.push(RECORD_NOT_YET_REMOVED_MESSAGE);
  if (has("organiser")) out.push(EVENTS_NOT_MOVED_MESSAGE);
  if (out.length > 0) return out;
  if (has("sites") || has("pages")) out.push(SITES_NOT_MOVED_MESSAGE);
  const rest = [has("list") ? "contact list" : null, has("receipts") && receipts ? "saved receipts" : null, has("social") ? "likes and follows" : null].filter(
    (x): x is string => !!x,
  );
  const verb = rest.length === 1 && rest[0] === "contact list" ? "hasn't" : "haven't";
  if (rest.length > 0) out.push(`Your ${listed(rest)} ${verb} moved to the new keys yet - WoCo tries again the next time you open it.`);
  return out;
}

/** The background finish, as one line under "Passkey removed" (Fable 12-07 design, Words). */
export function finishingLine(p: FinishProgress): string {
  const counts = [
    p.sites.total > 0 ? `websites ${p.sites.done} of ${p.sites.total}` : null,
    p.pages.total > 0 ? `event pages ${p.pages.done} of ${p.pages.total}` : null,
  ].filter(Boolean);
  const lead = counts.length > 0 ? `Finishing up - ${counts.join(", ")}.` : "Finishing up.";
  const online = p.sites.total + p.pages.total > 0 ? " Your websites stay online throughout." : "";
  return `${lead} You can keep using WoCo. If you close it, this finishes next time you open it.${online}`;
}

// Rough seconds until "Passkey removed", ESTIMATED by the 12-07 speed design from the serial run measured that day
// (copy four at a time at about 1 s a feed, with no version probe under the new keys; about 20 s for the keys, the
// onchain change and the lock-out). Not yet measured on the parallel copy: update them after the first real run.
// Websites and event pages move after it, in the background, and are not in the wait.
const FIXED_S = 20;
const PER_EVENT_S = 1;
const PER_SITE_S = 1.5;

export interface RemovalWorkload {
  events: number;
  sites: number;
}

export function removalMinutes(w: RemovalWorkload): number {
  return Math.max(1, Math.round((FIXED_S + w.events * PER_EVENT_S + w.sites * PER_SITE_S) / 60));
}

/** The confirm's time line: how long, and why, before the person commits. Unread counts = no number. */
export function removalEstimate(w: RemovalWorkload | null): string {
  if (!w) return "This can take a minute or two - keep this page open.";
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
