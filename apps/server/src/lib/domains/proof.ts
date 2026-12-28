/**
 * Proving control of a domain's DNS, the way Vercel and GitHub Pages do: a TXT record at _woco-verify.<domain>.
 * Asked for only when another account holds the domain, last held it, or uses a name under the same domain
 * (service.ts `claimNeed`): records left pointing here after a disconnect would otherwise show whoever connects
 * the domain next ("dangling DNS").
 *
 * The value is random, one per claim (service.ts keeps it with its expiry and drops it once the domain is
 * connected), so a record left in a zone after a domain changed hands proves nothing later.
 */
import { randomBytes } from "node:crypto";
import { DOMAIN_PROOF_LABEL } from "@woco/shared/site/custom-domain";
import type { DnsReader } from "./dns-check.js";

/** How long one claim's value stays valid: long enough for a slow DNS provider, never for good. */
export const PROOF_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function newProofValue(): string {
  return `woco-verify=${randomBytes(16).toString("hex")}`;
}

/** True only when the record is there now. A DNS read that fails is no proof. */
export async function txtHasValue(hostname: string, value: string, reader: DnsReader): Promise<boolean> {
  try {
    const txt = await reader.txt(`${DOMAIN_PROOF_LABEL}.${hostname}`);
    return txt.map((t) => t.trim()).includes(value);
  } catch {
    return false;
  }
}
