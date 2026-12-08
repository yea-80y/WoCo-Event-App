/**
 * Organising needs a passkey account (#746 step 5, owner decision 10-01).
 *
 * An organiser's attendee details are sealed to a key that comes from the
 * account's seed, and only a passkey roots that seed outside every email and
 * wallet key. The server refuses a wallet account at Stripe onboarding
 * (`routes/stripe.ts`) - it cannot tell a passkey smart account from an email
 * one, so this is the check for those: the organiser workspace opens only when
 * every way into the account is a passkey holding its keys (`auth.doors`, 5b4b-3:
 * what the account holds, never how this person signed in). Dependency-free; it
 * runs in the eager shell.
 */

export const ORGANISER_PASSKEY_MESSAGE =
  "Organising uses a passkey account. Create one to host events - this account keeps your tickets.";

/** Every passkey is lost = no way back in: said where an existing account gives up its email (UpgradeToPasskey). */
export const PASSKEY_ONLY_RECOVERY_NOTE = "If every passkey is lost, the account can't be recovered.";

/**
 * The same fact, said once while an organiser CREATES their account (the sign-in
 * sheet's passkey scene), never to a returning organiser signing in. "Once you're
 * set up": adding a passkey or a device waits for an unlock - Stripe, a ticket or
 * a confirmed invite (server `routes/device-grants.ts`) - so not "once you're in".
 */
export const ORGANISER_NEW_PASSKEY_NOTE =
  "There's no password to reset - your passkey is how you get in. Once you're set up, add a backup passkey or a second device so a lost phone never locks you out.";

/**
 * Said to a passkey sign-in on an account where another way in does not hold the account's keys yet (5b4b-3): a
 * passkey that never opened WoCo since it was linked, or an email sign-in still on (reachable from PR 2). Names
 * neither: Your passkeys says which, on its row ("needs your account's keys", or the email sign-in's line).
 */
export const ORGANISER_DOORS_MESSAGE =
  "Hosting needs every way into your account to hold its keys. Your passkeys shows which one doesn't yet.";

/** The doors' answer could not be read (5b4b-3): said as that, never as "not ready". Any sign-in may see it. */
export const DOORS_UNREAD_MESSAGE = "Couldn't check your account's sign-ins right now - try again in a moment.";

/** The words for a refused organiser screen: a passkey sign-in is told what is missing, any other is offered one. */
export function organiserRefusal(passkeySignIn: boolean): string {
  return passkeySignIn ? ORGANISER_DOORS_MESSAGE : ORGANISER_PASSKEY_MESSAGE;
}

/**
 * Whether the organiser workspace opens: by what the account holds (`auth.doors`, 5b4b-3 - every way into it holds
 * its keys), never by how the person signed in (owner rule (a)). "checking" opens it: on screen a wait is never a
 * refusal, and every organiser action seals only after `auth.confirmDoors()` says yes.
 */
export function canOrganise(doors: "yes" | "no" | "checking"): boolean {
  return doors !== "no";
}

/**
 * Whether a sign-in is an ORGANISER's, and so offers a passkey only. Decided by
 * where it was asked from, never by forking the modal: an explicit organiser
 * context ("invite" from Start hosting, "creator" from the organiser portal), or
 * a request with no context made anywhere in the organiser portal - every
 * organiser screen's own Sign in button. An explicit attendee or ticket context
 * keeps email, wherever it was asked from.
 */
export function isOrganiserSignIn(
  context: string | null | undefined,
  surface: string | null | undefined,
): boolean {
  if (context === "invite" || context === "creator") return true;
  return context == null && surface === "creator";
}
