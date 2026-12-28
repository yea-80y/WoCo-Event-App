/**
 * "Your domains" without a server: the rows, from the names the account's own record lists and what the chain says
 * about each (`name-records.ts`).
 *
 * A name is shown only when the chain says THIS account holds it, so a listed name that was never minted, was
 * released or was taken back is simply not there, and nothing the record says can add a name the account does not
 * hold. Roles are the server's (`GET /api/sub-ens/owned`, `roles.ts`), worked out the same way: the profile name is the
 * label in the account's own signed profile, read in the SAME chain batch as the listed names, so the holder check
 * here confirms it (Fable 12-15; not `verifiedProfileName`, whose check is the server's); otherwise a name that points
 * at a Swarm collection is a site address and one that does not is free.
 *
 * Pure: no fetch, no DOM. The row type is structural (the same fields as `OwnedSubEnsName` in `api/sub-ens.ts`), so
 * this module does not pull the API client into a node test.
 */

import { subEnsName, subEnsWebUrl, validateLabel, type UserProfile } from "@woco/shared";
import type { ContentFeedResult } from "../swarm/content-feed.js";
import type { NameRecord } from "./name-records.js";
import type { SubEnsNameRole } from "./roles.js";

/** The label in the account's own profile, or "unknown" when it could not be known. */
export type OwnProfileLabel = { status: "found"; label: string | null } | { status: "unknown" };

/**
 * The profile's label from a thorough read of the account's own profile feed (`readOwnProfileLabel`). A read
 * that failed or could not answer is "unknown", and so is one from an inconclusive scan: it may be an older
 * profile without the current name, and the list would then be "ok" with that name missing (Fable 12-18, 2).
 * No profile, or a label that is not a valid one, is no name.
 */
export function ownProfileLabelOf(read: ContentFeedResult<UserProfile> | null): OwnProfileLabel {
  if (!read || read.status === "unavailable") return { status: "unknown" };
  if (read.status === "absent") return { status: "found", label: null };
  if (!read.scanClean) return { status: "unknown" };
  const raw = read.value?.subEnsLabel;
  const label = typeof raw === "string" ? raw.toLowerCase() : null;
  return { status: "found", label: label && validateLabel(label) === null ? label : null };
}

export interface OwnNameRow {
  label: string;
  ensName: string;
  role: SubEnsNameRole;
  /** 64-hex Swarm reference the name points at (absent when it points at none). */
  contentHash?: string;
  /** The name's own web address (absent when it points at no Swarm collection). */
  previewUrl?: string;
}

/**
 * The rows for `account`, in the order of `records`.
 *
 * @param records       What the chain said about each listed name (`readNameRecords`, which asks each once, in lower
 *                      case). A failed read is the caller's to show as "couldn't check", never an empty list.
 * @param profileLabel  The label in the account's own profile, or null. Its record must be in `records`: a profile
 *                      label the chain does not show this account holding is no row.
 */
export function ownNameRows(args: {
  account: string;
  records: readonly NameRecord[];
  profileLabel: string | null;
}): OwnNameRow[] {
  const account = args.account.toLowerCase();
  const profile = args.profileLabel?.toLowerCase() ?? null;
  const rows: OwnNameRow[] = [];
  const seen = new Set<string>();
  for (const r of args.records) {
    const label = r.label.toLowerCase();
    if (r.owner !== account || seen.has(label)) continue;
    seen.add(label);
    rows.push({
      label,
      ensName: subEnsName(label),
      role: label === profile ? "profile" : r.swarmHash ? "url" : "free",
      // The name itself, never a gateway path: this address is shown to people (#576).
      ...(r.swarmHash ? { contentHash: r.swarmHash, previewUrl: subEnsWebUrl(label) } : {}),
    });
  }
  return rows;
}
