/**
 * Proving control of a domain's DNS, the way Vercel and GitHub Pages do: a TXT record under the domain naming the
 * account. Asked for only when another account holds the domain or last held it (service.ts `claimNeed`): records
 * left pointing here after a disconnect would otherwise show whoever connects the domain next ("dangling DNS").
 *
 * The value is derived, not stored: sha256 of the account and the hostname. Anyone can compute it, but only whoever
 * controls the domain's DNS can publish it, and it names one account, so it moves the domain to that account only.
 */
import { createHash } from "node:crypto";
import { DOMAIN_PROOF_LABEL, proofRecord, type DomainRecord } from "@woco/shared/site/custom-domain";
import type { DnsReader } from "./dns-check.js";

export function proofValue(ownerAddress: string, hostname: string): string {
  const digest = createHash("sha256").update(`woco-domain-proof-v1\n${ownerAddress.toLowerCase()}\n${hostname}`).digest("hex");
  return `woco-verify=${digest.slice(0, 32)}`;
}

export function proofRecordFor(ownerAddress: string, hostname: string): DomainRecord {
  return proofRecord(hostname, proofValue(ownerAddress, hostname));
}

/** True only when the record is there now. A DNS read that fails is no proof. */
export async function hasProof(hostname: string, ownerAddress: string, reader: DnsReader): Promise<boolean> {
  try {
    const txt = await reader.txt(`${DOMAIN_PROOF_LABEL}.${hostname}`);
    return txt.map((t) => t.trim()).includes(proofValue(ownerAddress, hostname));
  } catch {
    return false;
  }
}
