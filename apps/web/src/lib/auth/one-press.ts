/**
 * "Upgrade to a passkey" under Safe (5b4b-3 PR 3b; Fable PR 3 design consult Q6): an account that opens only with its
 * email sign-in moves to a passkey in one press. Three operations that already exist, each complete before the next
 * (rule 6.1): the add an email sign-in makes (PR 2), this device switched to the new passkey (the link sign-in's own
 * rule, rule 6.2), and "Turn off email sign-in" from that passkey (PR 3a-2). Stopping after any of them leaves a valid
 * account: [email, passkey] with both sign-ins working, and "Turn off" on the email sign-in's row.
 *
 * WHY ONE MORE ANSWER (rule 6.3). The add may read the passkey's secret from its CREATION answer only, and the known
 * ways a passkey loses an account are creation-versus-use mismatches. Before the email sign-in goes, the new passkey
 * answers once more and must give the same key. It is asked BEFORE the switch, so a passkey that fails it is taken
 * off again by the email sign-in still in place - nothing to switch back - and that same answer is the retire's
 * "the passkey that stays has just given the same key again" (PR 3 rule 4.3).
 *
 * Pure: the store hands the steps in (`auth-store.svelte.ts` `_upgradeToPasskeySafe`), so the order, the checks and
 * the words for every stop run under node.
 */

import { ShownError } from "../shown-error.js";
import { unlocksWhen } from "../attendee/gate/unlock-copy.js";
import type { KeysVerdict } from "../keyring/account-keys.js";

export const ONE_PRESS_NO_PASSKEYS_MESSAGE = "This browser can't make passkeys. Open WoCo in Chrome or Safari to upgrade.";
export const ONE_PRESS_READ_FAILED_MESSAGE = "Couldn't read this account just now - nothing was changed. Try again.";
export const ONE_PRESS_HAS_PASSKEY_MESSAGE =
  "This account already has a passkey. Sign in with it, then turn off email sign-in in Your passkeys.";
export const ONE_PRESS_KEYS_ELSEWHERE_MESSAGE =
  "This account's keys moved to a passkey that is no longer on it, so it can't be upgraded - make a separate organiser account.";
/** A locked account's ops are not paid (owner 12-02), the add's included: the unlock rule, in its one place (#575). */
export const ONE_PRESS_LOCKED_MESSAGE = unlocksWhen("Upgrading to a passkey");

/**
 * Said BEFORE the passkey sheet (Fable 5b4 consult (c)): the add is platform-only and refuses another device's answer
 * only after the credential exists, which would leave a passkey that opens nothing. Built-in passkeys on Windows need
 * a 2026 Windows 11 update.
 */
export const ONE_PRESS_DEVICE_RULE =
  "Your passkey is saved on the phone or computer you're using now, in its password manager - a plug-in security key or another phone by QR code can't be used for this yet. On Windows, update Windows first, or upgrade from your phone.";

/** The one confirm (rule 6.5): both effects, then the recovery note (appended where it is shown). */
export const ONE_PRESS_CONFIRM_LINES = [
  "A passkey is added to this account, and this device signs in with it from now on.",
  "Email sign-in is then turned off, and your account moves to new keys only your passkeys hold.",
] as const;

/** Stopped after the add (no second answer, or the switch did not go through): a valid account, both ways in. */
export const ONE_PRESS_ADDED_MESSAGE =
  "Your passkey is added, and email sign-in is still on. To turn it off, sign in with your passkey and turn it off in Your passkeys.";
/** Past the lock-out step without it: the retire's done box in Your passkeys says what is left. */
export const ONE_PRESS_NOT_OFF_YET_MESSAGE = "Turning off email sign-in hasn't finished yet - Your passkeys shows what's left.";

/** The account here changed mid-press (signed out, or into another account): stopped where it was, said as such. */
export class OnePressStoppedError extends ShownError {
  constructor() {
    super("You signed out, or into another account, before the upgrade finished. Sign in again to see where it stopped.");
    this.name = "OnePressStoppedError";
  }
}

/** Before the retire's own words when it stops: this device is on the passkey by then. */
export const ONE_PRESS_SWITCHED_PREFIX = "This device now signs in with your passkey.";
/**
 * The new passkey gave another key the second time (or none): it could not open the account again, so it is taken off.
 * Its label stays on this device, so the next add excludes it: "Try again" in the same password manager is refused
 * until the old one is deleted there (Fable 3b sign-off N1).
 */
export const ONE_PRESS_MISMATCH_MESSAGE =
  "Your new passkey didn't give the same key twice, so it couldn't be trusted to open your account. It's been taken off again - email sign-in is still on. Delete it from your password manager first, then try again, or use another password manager or device.";
/** The same, when taking it off may not have finished (the server's read or the record lagged): X1's shape. */
export const ONE_PRESS_MISMATCH_STILL_LISTED_MESSAGE =
  "Your new passkey didn't give the same key twice, so it couldn't be trusted to open your account. Email sign-in is still on. It may still be on your account: check Your passkeys and remove it there if it is.";

/**
 * The second answer came back without the secret the account is made from (Fable 3b sign-off N2): proof the passkey
 * cannot open it, so it is handled as a mismatch - taken off again - never as "not checked".
 */
export class OnePressNoSecretError extends Error {
  constructor(readonly cause: unknown) {
    super("the new passkey answered without its secret");
    this.name = "OnePressNoSecretError";
  }
}

/** Who is offered the press (the shape `planUpgrade` gives the card). */
export type OnePressOffer = { kind: "upgrade" } | { kind: "separate-only"; reason: string } | { kind: "unavailable"; reason: string };

/** What the offer is decided from - each read fresh, at the moment it is asked. */
export interface OnePressRead {
  /** This sign-in holds a box key (a passkey): nothing to upgrade. */
  boxKey: boolean;
  /** The account's owners on Base (undeployed: the key that made it); "error" when unread. */
  owners: readonly string[] | "error";
  /** This sign-in's key, and whether it is the key the account was made from. */
  self: string;
  selfMadeIt: boolean;
  /** This sign-in's key verdict (`verifySeedOnlyKeys`): "ok" = no ring, or a generation-0 ring of its seed. */
  seedVerdict: KeysVerdict;
  /** The account is unlocked (gas is paid for its ops); "unknown" when unread. */
  unlocked: boolean | "unknown";
  passkeySupported: boolean;
}

/**
 * Offered only to an account that opens with its email sign-in ALONE, at generation 0 (rule 6.1, T6.6): an email
 * sign-in can add a passkey only there, and with another way in already listed the person signs in with it and turns
 * the email sign-in off from there. A locked account is refused before anything is asked (T6.7): its add is not paid.
 */
export function onePressOffer(r: OnePressRead): OnePressOffer {
  if (r.boxKey) return { kind: "separate-only", reason: ONE_PRESS_HAS_PASSKEY_MESSAGE };
  if (!r.passkeySupported) return { kind: "unavailable", reason: ONE_PRESS_NO_PASSKEYS_MESSAGE };
  if (r.owners === "error" || r.unlocked === "unknown" || r.seedVerdict === "unknown" || r.seedVerdict === "pending") {
    return { kind: "unavailable", reason: ONE_PRESS_READ_FAILED_MESSAGE };
  }
  const self = r.self.toLowerCase();
  const alone = r.owners.length === 1 && r.owners[0]!.toLowerCase() === self && r.selfMadeIt;
  if (!alone) return { kind: "separate-only", reason: ONE_PRESS_HAS_PASSKEY_MESSAGE };
  if (r.seedVerdict !== "ok") return { kind: "separate-only", reason: ONE_PRESS_KEYS_ELSEWHERE_MESSAGE };
  if (!r.unlocked) return { kind: "separate-only", reason: ONE_PRESS_LOCKED_MESSAGE };
  return { kind: "upgrade" };
}

/** Where the press is, for its progress line. */
export type OnePressStep = "confirming" | "creating" | "saving" | "linking" | "checking" | "switching" | "retiring";

/** The progress line for each step (the add's are "Add a passkey"'s own). */
export const ONE_PRESS_STEP_WORDS: Record<OnePressStep, string> = {
  confirming: "Confirm with your email code…",
  creating: "Waiting for your password manager…",
  saving: "Saving it to your account…",
  linking: "Adding it to your account…",
  checking: "Use your new passkey once more, to check it works…",
  switching: "Signing this device in with your passkey…",
  retiring: "Turning off email sign-in…",
};

/**
 * The account is unlocked for paid ops: the server's own rule (`gateUnlocks`, apps/server/src/routes/safe-op.ts) -
 * the gate switched off is not an unlock. Unread = "unknown", never a guess.
 */
export function unlockedByGate(g: { gated: boolean; via?: string } | null): boolean | "unknown" {
  if (!g) return "unknown";
  return g.gated && g.via !== undefined && g.via !== "disabled";
}

/** What the add left: the passkey it made, and whether THIS add's op put it on the list. */
export interface OnePressAdded {
  address: string;
  /** False when no op of this add listed it (it was listed already): never a passkey this press may take back. */
  addedNow: boolean;
}

export interface OnePressIo<A extends OnePressAdded, L extends { address: string }> {
  /** The offer, read fresh before anything is asked (no code, no passkey sheet on a refusal). */
  offer(): Promise<OnePressOffer>;
  /** Step 1: the add from the email sign-in - its email code, the passkey sheet, the record, the op. */
  add(onStep: (s: OnePressStep) => void): Promise<A>;
  /** One more answer from the new passkey (by its credential), as a sign-in gives it. */
  answerAgain(a: A): Promise<L>;
  /** The email sign-in takes the new passkey off again (a plain removal), its record after. Throws when unfinished. */
  takeBack(a: A): Promise<void>;
  /** Step 2: this device signs in with the new passkey's second answer, believed through the chain (`runSafeLinkSignIn`). */
  switchTo(a: A, login: L): Promise<void>;
  /** Step 3: "Turn off email sign-in", from the new passkey. `removed`: the email key is locked out at the safe head. */
  retire(): Promise<{ removed: boolean }>;
  /** The email sign-in's traces on this device, once it is locked out. Best effort. */
  forgetEmail(): Promise<void>;
}

/**
 * The press, in order. Resolves once the email sign-in is locked out and its traces here are gone; otherwise throws
 * the words for where it stopped - each a valid account, said as it is.
 */
export async function runOnePress<A extends OnePressAdded, L extends { address: string }>(
  io: OnePressIo<A, L>,
  onStep: (s: OnePressStep) => void = () => {},
): Promise<void> {
  /** The words for a step that failed: the account changing under the press says only that. */
  const stop = (e: unknown, words: string, what: string): never => {
    if (e instanceof OnePressStoppedError) throw e;
    console.warn(`[one-press] ${what}:`, e);
    throw new ShownError(words);
  };

  const offer = await io.offer();
  if (offer.kind !== "upgrade") throw new ShownError(offer.reason);

  const added = await io.add(onStep);
  // A key the add found listed already was not made by it: nothing below may take it off, and no switch is due.
  if (!added.addedNow) throw new ShownError(ONE_PRESS_ADDED_MESSAGE);

  onStep("checking");
  let again: L | null = null;
  try {
    again = await io.answerAgain(added);
  } catch (e) {
    // No secret at all is a mismatch; anything else (a cancel, no answer) leaves it unchecked, not wrong.
    if (!(e instanceof OnePressNoSecretError)) return stop(e, ONE_PRESS_ADDED_MESSAGE, "the new passkey's second answer did not come");
    console.warn("[one-press] the new passkey answered without its secret:", e.cause);
  }
  if (again === null || again.address.toLowerCase() !== added.address.toLowerCase()) {
    // A door nobody can open twice: off again, from the email sign-in, which stays the way in.
    try {
      await io.takeBack(added);
    } catch (e) {
      return stop(e, ONE_PRESS_MISMATCH_STILL_LISTED_MESSAGE, "the new passkey was not taken off");
    }
    throw new ShownError(ONE_PRESS_MISMATCH_MESSAGE);
  }

  onStep("switching");
  try {
    await io.switchTo(added, again);
  } catch (e) {
    return stop(e, ONE_PRESS_ADDED_MESSAGE, "this device did not switch to the new passkey");
  }

  onStep("retiring");
  let res: { removed: boolean };
  try {
    res = await io.retire();
  } catch (e) {
    // The retire's own words say what happened to the email sign-in (refused, stopped, or still being confirmed).
    const why = e instanceof Error && e.message ? e.message : "Turning off email sign-in didn't finish - do it in Your passkeys.";
    return stop(e, `${ONE_PRESS_SWITCHED_PREFIX} ${why}`, "the retire stopped");
  }
  // Only once the email key is locked out at the safe head (rule 6.2): before that it may still be the way in.
  if (!res.removed) throw new ShownError(`${ONE_PRESS_SWITCHED_PREFIX} ${ONE_PRESS_NOT_OFF_YET_MESSAGE}`);
  await io.forgetEmail().catch((e) => console.warn("[one-press] the email sign-in's traces stay here:", e));
}
