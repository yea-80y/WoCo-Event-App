/**
 * Past a link's sign-in under Safe (Fable 5b4b-2 design consult, Q2): the order, and when the link is "finished".
 * Pure over its io, so the store's wiring is the only thing left to read.
 *
 * WHY NOT UNDO. A passkey whose envelope could not be written is already an owner that holds the seed: taking it
 * off is a full rotation, the person keeps a passkey that does nothing, and a removal then a retry in the same tab is
 * the G12 path. So the device stays signed in and the link is NOT called done: the passkey works here only (no
 * envelope = no sign-in anywhere else, or here again after a sign-out) until the envelope exists.
 *
 * ORDER (Q2 rule 1). The pin; then a session and the envelope as ONE unit, tried at 0 s, 2 s and 6 s - a session the
 * server refused (its read of the list is still behind the add) is tried again; a sign-out meanwhile (the server's
 * DEVICE_REMOVED) ends it and nothing more is written; then the record and the label, whatever the envelope did.
 * Not finished = marked, so every
 * passkey unlock with a session, every session mint and the Try-again button finish it later (rule 4).
 */

export const LINK_ENVELOPE_TRIES_MS = [0, 2_000, 6_000] as const;

export type SafeEnvelopeOutcome = "done" | "refused" | "later";

export interface SafeLinkSettleIo {
  /** This device is still signed in as the linked passkey on the linked account. */
  here(): boolean;
  pin(): Promise<void>;
  /** A session for the signed-in passkey; false when the server refused it or it could not be made. */
  session(): Promise<boolean>;
  /** The envelope back-fill: "done" = one names this account and seed (written now, or already). */
  envelope(): Promise<SafeEnvelopeOutcome>;
  mark(): void;
  record(): Promise<void>;
  label(): Promise<void>;
  sleep(ms: number): Promise<void>;
}

/** True when the link is finished (the envelope exists); false = signed in here only, marked. */
export async function settleSafeLink(io: SafeLinkSettleIo): Promise<boolean> {
  await io.pin().catch((e) => console.warn("[auth] linked passkey not pinned here (non-fatal):", e));
  let finished = false;
  for (const waitMs of LINK_ENVELOPE_TRIES_MS) {
    if (waitMs) await io.sleep(waitMs);
    if (!io.here()) break;
    if (!(await io.session().catch(() => false))) continue;
    const r = await io.envelope().catch(() => "later" as const);
    if (r === "done") {
      finished = true;
      break;
    }
    // Another account or seed is there: never overwritten, and no try can change that.
    if (r === "refused") break;
  }
  // Signed out meanwhile (DEVICE_REMOVED): nothing more is written for an account this device is no longer on.
  if (!io.here()) return false;
  if (!finished) io.mark();
  await io.record().catch((e) => console.warn("[auth] linked passkey's record not written (non-fatal):", e));
  await io.label().catch((e) => console.warn("[auth] linked passkey's label not kept (non-fatal):", e));
  return finished;
}
