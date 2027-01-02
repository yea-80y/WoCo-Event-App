/**
 * Client-owned Single-Owner-Chunk (SOC) write/read (Phase A of
 * CLIENT_FEED_SIGNER_HANDOVER.md).
 *
 * The client OWNS the SOC signing key and builds + signs the chunk locally
 * (`signSoc`, soc-sign.ts); the server holds the postage batch and merely
 * stamps + uploads the pre-signed chunk (`POST /api/swarm/soc`). Writes are
 * authenticated (the server re-verifies the signature recovers to the claimed
 * owner before stamping). Reads go through the unauthenticated server endpoint,
 * which resolves the chunk by its COMPUTED address (Etherna-safe — never /feeds).
 *
 * The payload is carried INLINE in the SOC (never a ref-style SOC), so the
 * envelope resolves on Etherna's Beehive fork too.
 */

import { authPost } from "../api/client.js";
import type { RequestSigningOptions } from "../auth/request-session.js";
import { signSoc, type SignedSocBody } from "./soc-sign.js";
import { assertWritable } from "./write-hold.js";

export interface SocWriteResult {
  /** Lowercased owner address (no 0x). */
  owner: string;
  /** SOC identifier (hex, no 0x). */
  identifier: string;
  /** The SOC's own Swarm address keccak256(identifier||owner) (hex, no 0x). */
  address: string;
}

/**
 * Sign a SOC with `signerPrivKey` over `{ identifier, payload }` and have the
 * server stamp + upload it. `identifier` must be 32 bytes; `payload` ≤ 4096 bytes.
 * `gatewayUrl` routes the stamp to the matching batch (Etherna user batch when
 * it names Etherna) — same signal as the /bytes rail. Content-feed callers always
 * pass their family's route (`FeedRoute`, lib/swarm/gateways.ts); left out, the
 * server stamps on the WoCo platform batch. Throws if not authenticated or the
 * upload fails.
 */
export async function signAndUploadSoc(args: {
  signerPrivKey: string;
  identifier: Uint8Array;
  payload: Uint8Array;
  gatewayUrl?: string;
  /** Wait out the relay's write budget instead of failing (`relay-pacing.ts`). */
  paceWhenBusy?: boolean;
  /** False: as {@link postSignedSoc}'s. */
  establish?: boolean;
}): Promise<SocWriteResult> {
  const { gatewayUrl, paceWhenBusy, establish, ...chunk } = args;
  const body = { ...signSoc(chunk), ...(gatewayUrl ? { gatewayUrl } : {}) };
  if (!paceWhenBusy) return postSignedSoc(body, { establish });
  const { pacedSend } = await import("./relay-pacing.js");
  return pacedSend(() => postSignedSoc(body, { establish }), (ms) => new Promise((r) => setTimeout(r, ms)));
}

/**
 * Have the server stamp + upload a SOC already signed (`signSoc`, soc-sign.ts).
 * `opts.establish: false` for a save nobody pressed a button for: no usable session here
 * means it fails, never a new sign-in. Refused while a removal holds its owner's writes
 * (`write-hold.ts`).
 */
export async function postSignedSoc(
  body: SignedSocBody & { gatewayUrl?: string },
  opts: RequestSigningOptions = {},
): Promise<SocWriteResult> {
  assertWritable(body.owner);
  const res = await authPost<SocWriteResult>("/api/swarm/soc", body, undefined, opts);
  if (!res.ok || !res.data) throw new Error(res.error || "SOC upload failed");
  return res.data;
}

// Reading lives in probe-soc.ts (#658): it needs no auth, and must load where the
// auth store cannot. Re-exported so existing importers keep working.
export { probeSoc } from "./probe-soc.js";
