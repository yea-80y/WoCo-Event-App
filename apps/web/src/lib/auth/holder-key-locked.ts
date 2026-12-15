/**
 * A holder signature asked for silently, with no owner key in memory to make it: the
 * confirm that came before has lapsed (a reload, the window closing). Starting a passkey
 * sheet instead would be one nobody tapped for, so the caller asks with a button. Its own
 * module so the background pointer can tell it apart without loading the auth store.
 */
import { ShownError } from "../shown-error.js";

export class HolderKeyLockedError extends Error {
  constructor() {
    super("Confirm it's you to finish this - nothing was signed.");
    this.name = "HolderKeyLockedError";
  }
}

/**
 * A holder signature this account will not give, whenever it is asked: a statement outside the two it signs,
 * an account that needs more than one approver, a key that is not the account's. Asking again cannot change
 * it, so the background pointer stops at once. Its message is written for the person.
 */
export class HolderSigningDeclinedError extends ShownError {
  constructor(message: string) {
    super(message);
    this.name = "HolderSigningDeclinedError";
  }
}
