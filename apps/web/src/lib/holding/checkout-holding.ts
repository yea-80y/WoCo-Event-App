/**
 * What a SIGNED-IN buyer's checkout sends so the sale's receipts can be signed
 * (spec-receipt-note 5.1, slice 3c PR 3): a fresh order secret `r` made here, its public
 * values, and `r` sealed to the account's CURRENT order key. `r` never leaves the
 * browser in the clear and is zeroed once sealed; the account collects it later
 * (`collect.ts`) with the keys only it holds.
 *
 * Asks NOTHING (owner, 2026-11-25): no prompt, no sign-in. Nothing is sent for an email
 * or Google account (its keys come from a signature: `order-seal-key.ts`), with no
 * confirmed account key to hand - a passkey account signed in before this build and not
 * unlocked since, a key ring that moved, an anchor that cannot be read - or while this
 * device holds a half-done upgrade to a passkey (Fable 3c PR 2: the secret would be sealed
 * to a seed about to be wiped). The sale then goes on: the ticket to the account, and the
 * receipt in the ticket email, as a guest's (fulfilment's own fallback, spec 5.3).
 * Bounded, so Pay never waits on it for long. Never throws.
 */
import { FEATURES } from "@woco/shared";
import type { HoldingRequestV1 } from "@woco/shared/holding/request";

/** Past this the checkout goes on without receipts rather than keep the buyer waiting. */
export const CHECKOUT_HOLDING_BOUND_MS = 4_000;

export interface CheckoutHoldingDeps {
  /** The account's current order public key, found without asking anyone, or null. */
  sealKey(): Promise<Uint8Array | null>;
  /** A half-done upgrade to a passkey on this device: never seal to the account now. */
  paused(): boolean;
  boundMs?: number;
}

/** The request for an order of `quantity` tickets, or null (the sale then has none). */
export async function checkoutHoldingRequest(quantity: number, deps: CheckoutHoldingDeps): Promise<HoldingRequestV1 | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.boundMs ?? CHECKOUT_HOLDING_BOUND_MS);
  });
  try {
    return await Promise.race([build(quantity, deps), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function build(quantity: number, deps: CheckoutHoldingDeps): Promise<HoldingRequestV1 | null> {
  try {
    if (deps.paused()) return null;
    const key = await deps.sealKey();
    if (!key || deps.paused()) return null;
    const [{ newHoldingSecret, holdingPublicValues }, { sealBox, holdingSecretSealContext }, { parseHoldingRequest }, { bytesToHex }] =
      await Promise.all([
        import("@woco/shared/holding/derive"),
        import("@woco/shared/crypto/sealed-box"),
        import("@woco/shared/holding/request"),
        import("@noble/hashes/utils.js"),
      ]);
    const r = newHoldingSecret();
    try {
      const pv = holdingPublicValues(r, quantity);
      const sealedR = await sealBox(key, r, holdingSecretSealContext(pv.pickupId));
      // The server's own parser: what it would refuse is never sent.
      return parseHoldingRequest(
        {
          v: 1,
          holders: pv.holders,
          answerKeys: pv.answerKeys,
          nkCommit: pv.nkCommit,
          pickupId: pv.pickupId,
          pickupSigner: pv.pickupSigner,
          pickupPub: bytesToHex(pv.pickupPub),
          sealedR,
        },
        quantity,
      );
    } finally {
      r.fill(0);
    }
  } catch (e) {
    console.warn("[receipts] this sale goes on without a receipt:", e);
    return null;
  }
}

/** The live wiring: the signed-in account, receipts switched on. Null otherwise; never throws (Pay awaits it). */
export async function liveCheckoutHolding(quantity: number): Promise<HoldingRequestV1 | null> {
  if (!FEATURES.holdingReceiptsAllowed) return null;
  try {
    const [{ auth }, { receiptSavesPaused }] = await Promise.all([import("../auth/auth-store.svelte.js"), import("./upgrade-pause.js")]);
    if (!auth.isAuthenticated) return null;
    const parent = auth.parent?.toLowerCase();
    if (!parent) return null;
    return await checkoutHoldingRequest(quantity, {
      sealKey: () => auth.orderSealKey(),
      // Also "paused" when another account is signed in by now: never seal to the wrong one.
      paused: () => auth.parent?.toLowerCase() !== parent || receiptSavesPaused(parent, auth.kind),
    });
  } catch (e) {
    console.warn("[receipts] this sale goes on without a receipt:", e);
    return null;
  }
}
