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

/**
 * Said to a passkey sign-in while a removal is owed (5b4b-3 PR 3 rule 3.3 iii, owner decision O1 12-15): a passkey
 * was taken off but still holds the account's keys until another passkey moves them, so nothing is sealed to them.
 */
export const ORGANISER_OWED_MESSAGE =
  "A passkey was taken off your account and still holds its keys. Press \"Finish removing\" in Your passkeys - organiser actions wait until you do.";

/** The words for a refused organiser screen: a passkey sign-in is told what is missing, any other is offered one. */
export function organiserRefusal(passkeySignIn: boolean, owed = false): string {
  if (!passkeySignIn) return ORGANISER_PASSKEY_MESSAGE;
  return owed ? ORGANISER_OWED_MESSAGE : ORGANISER_DOORS_MESSAGE;
}

/**
 * Guard G (5b4b-3 PR 3): this sign-in may not remove itself as the last key that opens the account's private data -
 * what is left could neither open it nor add a passkey.
 */
export const LAST_OPENER_SELF_MESSAGE =
  "This is the only passkey that can open your account's private data. Add another passkey first, then remove this one.";

/** This sign-in is removing itself and what would stay could not be read: nothing is known, so nothing is done. */
export const OPENERS_UNREAD_MESSAGE = "Couldn't check what else opens your account - nothing was changed. Try again.";

/** The account's last recovery code only leaves by being replaced (two doors PR 3) - unless the person never made it. */
export const LAST_CODE_MESSAGE =
  "This is your account's only recovery code. To change it, use Replace in Your passkeys, signed in with a passkey: it makes a new code first, then takes this one off.";

/** Under it: the way out for a code someone else put there. Always offered: that it is a code is only its own claim. */
export const LAST_CODE_NOT_MINE_LINE = "Didn't add it yourself? Remove it now.";

/** Guard G's warning: removing ANOTHER key that is the last one opening the data (a stolen phone) stays allowed. */
export const LAST_OPENER_WARNING =
  "It's the last passkey that can open your account's private data: once it's removed, your account can't open that data again.";

/** The confirm for removing the passkey this device signs in with, under Safe (owner decision O1, 12-15). */
export const OWN_REMOVAL_PAUSE_LINE =
  "Your other passkey will ask you to finish this the next time you open WoCo. Until you do, organiser actions - publishing, the door pass, your audience, saving receipts - wait.";

/**
 * The "Finish removing" box (5b4b-3 PR 3 rule 3.3), by who can press it. Never the data claim: what the removed
 * passkey already opened, it keeps (Fable 12-07, Words) - the move stops what comes next.
 */
export const OWED_BOX_TITLE = "Finish removing a passkey";
export const OWED_BOX_BODY =
  "A passkey was taken off your account but still holds its keys: until your account moves to new keys, it could open what's sealed to them and change your profile. Organiser actions wait until then.";
export const OWED_FINISH_ELSEWHERE = "Sign in with one of your other passkeys to finish.";
export const OWED_FINISH_ADD_FIRST = "Add a passkey, then finish removing from it.";
/** No key left on the account holds its keys (after Guard G's last-opener warning): nothing can run the move. */
export const OWED_FINISH_NONE = "No sign-in left on your account holds its keys, so this can't be finished.";
/** The done box once the owed move ran. */
export const OWED_FINISHED_LINE = "Your account has new keys - nothing new is sealed to the passkey you removed, and it can't change your account.";

/** "Turn off email sign-in" done (5b4b-3 PR 3 rule 4.4): said as what happened, never "Passkey removed". */
export const EMAIL_OFF_TITLE = "Email sign-in is off.";
export const EMAIL_OFF_DONE_LINE = "Your email code no longer signs you in or changes your account - only your passkeys do.";
/** Its lock-out not whole yet ("Try again" offered below). */
export const EMAIL_OFF_PARTLY_TITLE = "Email sign-in isn't fully off yet.";
/** Its box when it stopped before the account moved to new keys: nothing changed, the email sign-in still works. */
export const EMAIL_OFF_UNFINISHED_TITLE = "Turning off email sign-in didn't finish.";
export const EMAIL_OFF_UNFINISHED_BODY = "Email sign-in still works until it does - nothing else changed.";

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
