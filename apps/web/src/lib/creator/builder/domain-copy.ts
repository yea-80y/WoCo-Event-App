/**
 * What the domain card says. One place, so the website builder and the event-page builder say the same thing, and
 * every sentence names the record to change and what to change it to - never a bare "DNS error".
 */

import type { DomainCheck, DomainRecord } from "@woco/shared/site/custom-domain";

export type DomainStage = "add" | "securing" | "live";

/** Where a domain is: adding its records, the secure connection being set up, or live. */
export function stageOf(check: Pick<DomainCheck, "live" | "problem"> | null): DomainStage {
  if (check?.live) return "live";
  if (check?.problem === "securing") return "securing";
  return "add";
}

export const STAGE_LABEL: Record<DomainStage, string> = {
  add: "Waiting for your records",
  securing: "Securing",
  live: "Live",
};

const list = (values: string[] | undefined) => (values?.length ? values.join(", ") : "another address");

/**
 * The plain-language note for one hostname's last check, or null when there is nothing to say. `record` is the
 * record that hostname needs (for "change it to ..."), `provider` the DNS provider when known.
 */
export function problemNote(
  check: DomainCheck | null,
  record: DomainRecord | undefined,
  provider: string | undefined,
): { title: string; body: string } | null {
  if (!check || check.live) return null;
  if (check.unreadable) return { title: "We couldn't check just now", body: "We'll try again in a moment." };
  const h = check.hostname;
  switch (check.problem) {
    case "securing":
      return {
        title: "Setting up the secure connection",
        body: "Your records are right. Securing the domain usually takes under a minute.",
      };
    case "points-elsewhere":
      return {
        title: `${h} still points somewhere else`,
        body:
          `It leads to ${list(check.found)}.` +
          (record ? ` Change the record's value to ${record.value}.` : "") +
          (provider === "Cloudflare" ? " On Cloudflare, also set it to DNS only (grey cloud)." : ""),
      };
    case "extra-address":
      return {
        title: `${h} has a second address`,
        body: `Delete the record with ${list(check.found)}, so every visitor reaches this page.`,
      };
    case "ipv6-elsewhere":
      return {
        title: `${h} has an IPv6 (AAAA) record`,
        body: `Delete it (${list(check.found)}) - visitors on IPv6 would still reach the old website.`,
      };
    case "no-record":
      return {
        title: `We can't see the record for ${h} yet`,
        body: "New records usually show up within 15 minutes, sometimes a few hours. Check the name and value match exactly.",
      };
    default:
      return null;
  }
}

export function recordsHeading(count: number, provider: string | undefined, stage: DomainStage = "add"): string {
  if (stage !== "add") return count === 1 ? "We found your record" : "We found your records";
  const where = provider && provider !== "Unknown" ? provider : "your domain provider";
  return count === 1 ? `Add this record at ${where}` : `Add these ${count} records at ${where}`;
}
