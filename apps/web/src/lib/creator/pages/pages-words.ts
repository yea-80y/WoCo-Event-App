import type { PageBehind } from "@woco/shared";
import type { RefreshStatus, StuckPage } from "./refresh-run.js";

/** What to call these pages after "your". */
export function pagesWords(pages: readonly PageBehind[]): { what: string; are: "is" | "are" } {
  const sites = pages.filter((p) => p.kind === "site").length;
  const events = pages.length - sites;
  if (sites > 0 && events > 0) return { what: "website and event pages", are: "are" };
  const what = sites > 0 ? "website" : "event page";
  return pages.length === 1 ? { what, are: "is" } : { what: `${what}s`, are: "are" };
}

export const STILL_OLD = "Search and link previews still show the old details";

/** The line under a change that was just saved. `otherwise`: when no published page is behind, or nobody could tell yet. */
export function lineWords(status: RefreshStatus | null, otherwise = ""): string {
  if (status?.kind === "looking") return "";
  if (status?.kind === "behind") return `${STILL_OLD}.`;
  if (status?.kind !== "updating" && status?.kind !== "updated") return otherwise;
  const { what, are } = pagesWords(status.pages);
  return status.kind === "updating" ? `Updating your ${what}…` : `Your ${what} ${are} updated.`;
}

/** Why, in the server's own words, and of which page (`named: false` on that page's own card, which says it already). */
export const reasons = (pages: readonly StuckPage[], named = true): string[] =>
  pages.flatMap(({ name, why }) => (why?.error ? [named && name ? `${name}: ${why.error}` : why.error] : []));

/** Refusals that pressing again does not end: something has to be done on the page's own screen first. */
const NEEDS_ITS_SCREEN = new Set(["STRIPE_VERIFICATION_REQUIRED", "BATCH_PURCHASE_REQUIRED", "FREE_HOSTING_QUOTA_EXCEEDED"]);

/** Where the organiser has to go for these pages, when that is the only thing that helps. */
export function screenFor(pages: readonly StuckPage[]): { path: string; label: string } | null {
  if (pages.length === 0 || !pages.every(({ why }) => why?.code && NEEDS_ITS_SCREEN.has(why.code))) return null;
  const event = pages.every((p) => p.kind === "event") ? pages[0] : null;
  return event ? { path: `/creator/events/${event.id}`, label: "Open the event" } : { path: "/creator/sites", label: "Open your websites" };
}
