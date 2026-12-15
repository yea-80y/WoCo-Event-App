/**
 * Honest failure for a credential orphaned by recovery (#255).
 *
 * When recovery rotates an account's on-chain owner, every OTHER credential
 * that used to open it is retired by design. The login paths used to treat a
 * retired credential as a brand-new user: clear its stale binding and fall
 * through to the credential's own counterfactual Kernel — silently minting a
 * fresh, empty account under an encouraging login.
 *
 * The discriminator costs nothing: at the moment the stale-binding guard
 * trips, it has just READ a different on-chain owner for the bound Kernel.
 * `recoverAndRekey` writes a binding only AFTER the rotation is confirmed
 * on-chain (its post-condition fails closed), so a bound Kernel that answers
 * with someone else's EOA is proof a later recovery moved the account away —
 * proof of orphaning, never of a new user.
 *
 * So the refusal here fails the login and says why through the one-shot
 * notice channel. Callers must leave the binding and the identity seed in place:
 * the binding is what keeps the counterfactual path unreachable — that path
 * is reserved for credentials that carry no binding at all.
 */

import { AUTH_NOTICE_KEY } from "./auth-notice.js";

/** The two kinds that carry recovery bindings; web3/coinbase never do. */
export type OrphanedCredentialKind = "passkey" | "web3auth";

/**
 * The discriminator, pure: the owner that displaced this credential, or null
 * when nothing was proven. Only an ANSWERED owner that is not this
 * credential's EOA proves orphaning — a `null` read (unreadable chain or
 * undeployed Kernel) is silence, and silence never condemns a signer (#277's
 * rule, applied client-side).
 */
export function provenOrphanOwner(onChainOwner: string | null, eoa: string): string | null {
  return onChainOwner !== null && onChainOwner.toLowerCase() !== eoa.toLowerCase()
    ? onChainOwner
    : null;
}

/**
 * Per-kind because the next step differs: a recovered account's new owner is
 * whatever sign-in the user chose during the recovery ceremony, and for the
 * common passkey→passkey flow naming it beats describing it.
 */
export function orphanedCredentialMessage(kind: OrphanedCredentialKind): string {
  return kind === "passkey"
    ? "This account was recovered on another device. Sign in with your new passkey."
    : "This account was recovered on another device. Sign in with the passkey or email you chose during recovery.";
}

/**
 * For a passkey that its own envelope still names: recovered away, or the account's
 * old main passkey after another device became the main one, before its new grant
 * landed (#746 step 4). Nothing on the device tells those apart, so the words fit both.
 */
export const MOVED_OR_RECOVERED_MESSAGE =
  "This passkey doesn't open this account any more - it may have been removed. Sign in with one of your other passkeys, or with the one you chose when you recovered the account.";

/**
 * For an email or Google sign-in whose account was upgraded to a passkey (#746): the
 * email key is off the account's list, so every session it signs is refused.
 */
export const UPGRADED_TO_PASSKEY_MESSAGE = "This account now opens with your passkey. Sign in with it instead.";

/** The passkey an upgrade on this device was making, before its switch landed (#746). */
export const UPGRADE_UNFINISHED_MESSAGE =
  "Your upgrade to this passkey isn't finished yet. Sign in with email or Google and finish it in the organiser workspace.";

/**
 * Under Safe, a sign-in whose key the account no longer lists (5b4b-3 PR 3 rule 9b): ONE sentence whatever the key was -
 * a passkey removed, the email sign-in turned off. What happened is the same, and neither the chain nor the server can
 * tell them apart either.
 */
// Not "one of its passkeys": after an email sign-in removed the last other passkey, the door left is the email sign-in
// (Fable PR 3a sign-off N1).
export const KEY_OFF_ACCOUNT_MESSAGE = "This sign-in no longer opens this account. Use one of the account's other sign-ins.";

/** Distinguished by `name`, not instanceof, so checks survive chunk boundaries. */
export class OrphanedCredentialError extends Error {
  override readonly name = "OrphanedCredentialError";
  /** Null: a key off a Safe account, said the same for every kind ({@link KEY_OFF_ACCOUNT_MESSAGE}). */
  readonly kind: OrphanedCredentialKind | null;
  /** Evidence for the console, never for the UI. */
  readonly onChainOwner: string;

  constructor(kind: OrphanedCredentialKind | null, onChainOwner: string, message = kind ? orphanedCredentialMessage(kind) : KEY_OFF_ACCOUNT_MESSAGE) {
    super(message);
    this.kind = kind;
    this.onChainOwner = onChainOwner;
  }
}

export function isOrphanedCredentialError(e: unknown): e is OrphanedCredentialError {
  return e instanceof Error && e.name === "OrphanedCredentialError";
}

/** The notice write, isolated so a missing/full sessionStorage can never turn
 *  an explanation into a failure. */
export interface OrphanNoticeSink {
  setItem(key: string, value: string): void;
}

/**
 * Post the one-shot explanation the login modal surfaces — the same channel
 * the envelope-reprobe heal posts through. Best-effort: the notice is an
 * explanation, never a step.
 */
export function postOrphanedCredentialNotice(
  kind: OrphanedCredentialKind,
  sink: OrphanNoticeSink | undefined = globalThis.sessionStorage,
  message = orphanedCredentialMessage(kind),
): void {
  try {
    sink?.setItem(AUTH_NOTICE_KEY, message);
  } catch {
    /* explanation only */
  }
}

/**
 * The refusal: record the evidence, post the explanation, hand back the error
 * the login fails with. Callers throw it; they must NOT clear the binding or
 * the identity seed — durable state is exactly what makes the refusal repeatable.
 */
export function refuseOrphanedCredential(
  kind: OrphanedCredentialKind,
  details: { boundKernel: string; onChainOwner: string },
  sink?: OrphanNoticeSink,
  message?: string,
): OrphanedCredentialError {
  console.warn(
    `[auth] ${kind} credential is orphaned — bound Kernel`,
    details.boundKernel,
    "is owned on-chain by",
    details.onChainOwner,
    "— refusing the login instead of minting a counterfactual account (#255)",
  );
  postOrphanedCredentialNotice(kind, sink ?? globalThis.sessionStorage, message);
  return new OrphanedCredentialError(kind, details.onChainOwner, message);
}
