import { SUPPORT_EMAIL, type PageBehind } from "@woco/shared";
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

/** Pressed for, and still not done. */
export const SLOW = "This is taking longer than usual. You can leave this page - it is tried again by itself.";

/** What stands in the way when it is something to act on, and what to press for it (`update`: nothing but trying again). */
type Press = "update" | "stripe" | "reload";
const OLD_APP = { why: "This tab may have an older version of WoCo open. Reload the page and it is tried again.", press: "reload" } as const;
const WAYS: Record<string, { why: string; press?: Press }> = {
  STRIPE_VERIFICATION_REQUIRED: { why: "Websites need a verified Stripe account, and yours is not verified at the moment.", press: "stripe" },
  FREE_HOSTING_QUOTA_EXCEEDED: { why: `Your free website storage is full. Write to ${SUPPORT_EMAIL} and we will help.` },
  CLIENT_BUILD_REQUIRED: OLD_APP,
  COLLECTION_MISMATCH: OLD_APP,
};
const ANYTHING_ELSE = { why: "We tried, and it did not go through. Try again in a few minutes.", press: undefined };

const wayOf = ({ why }: StuckPage) => why && (WAYS[why.code ?? ""] ?? ANYTHING_ELSE);

/** Each reason once. None for a page that only waits for the button: no key open here, or being published elsewhere. */
export const reasons = (pages: readonly StuckPage[]): string[] => [...new Set(pages.flatMap((p) => wayOf(p)?.why ?? []))];

/** What helps every one of them, or `update` while that still helps one. */
export function pressFor(pages: readonly StuckPage[]): Press {
  const [first = "update", ...others] = new Set(pages.map((p) => wayOf(p)?.press ?? "update"));
  return others.length === 0 ? first : "update";
}
