/**
 * The record step of adding a passkey on this device under Safe (5b4b-2 PR 3b; Fable 3b consult Q1): run by
 * `addCoOwnerWithRecord` after the op is planned, sponsored and signed, and before it is sent.
 *
 * WHY THE ENVELOPE GOES LAST. The new passkey's envelope cannot be taken back (a SOC version is never deleted), is
 * found from that passkey alone, and holds the account's identity seed. Written before something that can still
 * refuse - the ring, the plan, the sponsor, the grant - it leaves a passkey that is on no list, shows nowhere, is never
 * rotated away and still opens the seed. So everything that can refuse comes first, and the envelope is the last
 * thing before the send: the grant (a record with no op admits nothing, and its revoke is bound to it), then the
 * envelope. Neither is written unless the op is ready to go, and the op goes only once both are.
 *
 * Pure: the store passes the writes in, so this runs under node.
 */

/** When the envelope is tried, in ms after the grant (two tries: the op's sponsorship lasts about a minute). */
export const ADDED_ENVELOPE_TRIES_MS = [0, 1_500] as const;

/**
 * The record step's time left (seconds) below which the envelope is not written: the flow stops an op whose record
 * step outlived its sponsorship (`RECORD_STEP_LIMIT_SECS`), and an envelope written just before that stop would be
 * the copy this order exists to avoid.
 */
export const ENVELOPE_RESERVE_SECS = 10;

export const ADD_NOT_SAVED_MESSAGE =
  "Couldn't save the new passkey to your account - try again. You can delete the unused one from that password manager.";

export interface AddedPasskeyRecordIo<G extends { nonce: string }> {
  /** Sign and register the new passkey's device record (`_grantDevice`), given the add's plan block. */
  grant(plannedAt: number): Promise<G>;
  /** Write the new passkey's Safe envelope (`writeSafePortability`, first write). Throws on failure. */
  envelope(): Promise<void>;
  /** Take the record back, bound to this grant's nonce, so a newer record is never touched. */
  revoke(grantNonce: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

/**
 * The grant, then the envelope. Envelope not written (two failures, or no time left): the record is taken back
 * (best-effort) and {@link ADD_NOT_SAVED_MESSAGE} thrown, so the op is never sent. A refused grant throws as it is,
 * with nothing written.
 */
export async function addedPasskeyRecord<G extends { nonce: string }>(
  io: AddedPasskeyRecordIo<G>,
  plannedAt: number,
  secsLeft: () => number,
): Promise<G> {
  const grant = await io.grant(plannedAt);
  const failed = await envelopeInTime(io, secsLeft);
  if (!failed) return grant;
  console.warn("[auth] added passkey's envelope not written:", failed.why);
  await io.revoke(grant.nonce).catch((e) => console.warn("[auth] a record for a passkey never sent stays:", e));
  throw new Error(ADD_NOT_SAVED_MESSAGE);
}

/**
 * The envelope, tried twice inside the time the op is sponsored for; null once it is written, else why not. A recovery
 * code's add has this alone for its record step (`code-door.ts`): a code is no device, so it has no device record.
 */
export async function envelopeInTime(
  io: Pick<AddedPasskeyRecordIo<{ nonce: string }>, "envelope" | "sleep">,
  secsLeft: () => number,
): Promise<{ why: unknown } | null> {
  let why: unknown = "no time left for the envelope";
  for (const waitMs of ADDED_ENVELOPE_TRIES_MS) {
    if (waitMs > 0) await io.sleep(waitMs);
    if (secsLeft() < ENVELOPE_RESERVE_SECS) return { why: "no time left for the envelope" };
    try {
      await io.envelope();
      return null;
    } catch (e) {
      why = e;
    }
  }
  return { why };
}
