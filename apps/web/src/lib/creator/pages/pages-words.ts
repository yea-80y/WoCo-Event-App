import type { PageRef } from "./refresh-run.js";

/** What to call these pages in a sentence. */
export function pagesWords(pages: readonly PageRef[]): { what: string; are: "is" | "are" } {
  const sites = pages.filter((p) => p.kind === "site").length;
  const events = pages.length - sites;
  if (sites > 0 && events > 0) return { what: "website and event pages", are: "are" };
  const what = sites > 0 ? "website" : "event page";
  return pages.length === 1 ? { what, are: "is" } : { what: `${what}s`, are: "are" };
}
