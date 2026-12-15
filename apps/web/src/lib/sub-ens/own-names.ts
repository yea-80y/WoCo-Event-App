/**
 * "Your domains" without a server: the rows, from the names the account's own record lists and what the chain says
 * about each (`name-records.ts`).
 *
 * A name is shown only when the chain says THIS account holds it, so a listed name that was never minted, was
 * released or was taken back is simply not there, and nothing the record says can add a name the account does not
 * hold. Roles are the server's (`GET /api/sub-ens/owned`, `roles.ts`), worked out the same way: the profile name is the
 * one in the account's own signed profile, counted only once the chain confirms it (`profile-name.ts`); otherwise a
 * name that points at a Swarm collection is a site address and one that does not is free.
 *
 * Pure: no fetch, no DOM. The row type is structural (the same fields as `OwnedSubEnsName` in `api/sub-ens.ts`), so
 * this module does not pull the API client into a node test.
 */

import { subEnsName, subEnsWebUrl } from "@woco/shared";
import type { NameRecord } from "./name-records.js";
import type { SubEnsNameRole } from "./roles.js";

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
 * @param profileLabel  The account's VERIFIED profile name (`verifiedProfileName`), or null.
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
