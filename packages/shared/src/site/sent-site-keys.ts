/**
 * What the secret in a sent website's link stands for: the id its pieces are kept under, which the
 * server sees, and the key they are sealed with, which it never does. Neither gives the other away.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { SENT_SITE_ROUTE, SENT_SITE_SECRET_RE } from "./sent-site.js";

const LABEL = "woco/sent-site/v1";

export function sentSiteKeys(secret: string): { id: string; key: Uint8Array } {
  if (!SENT_SITE_SECRET_RE.test(secret)) throw new Error("not the secret of a sent website");
  const from = hexToBytes(secret);
  const out = (what: string, length: number) => hkdf(sha256, from, utf8ToBytes(LABEL), utf8ToBytes(what), length);
  return { id: bytesToHex(out("id", 16)), key: out("key", 32) };
}

/** What a piece is sealed with beside its key: one cannot stand in another's place. */
export const sentPieceLabel = (n: number): Uint8Array => utf8ToBytes(`${LABEL}:${n}`);

/** The secret in a link, or in a message that holds one. */
export function sentSecretIn(text: string): string | null {
  const at = text.indexOf(`#${SENT_SITE_ROUTE}/`);
  if (at < 0) return null;
  const secret = text.slice(at + SENT_SITE_ROUTE.length + 2).slice(0, 64);
  return SENT_SITE_SECRET_RE.test(secret) ? secret : null;
}
