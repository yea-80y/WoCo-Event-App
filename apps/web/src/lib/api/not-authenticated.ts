/**
 * What `client.ts` throws when no session could be made (the person dismissed the prompt, or no key
 * is on the device): a refusal of the caller's own, never a network failure. A class, so a caller
 * tells it apart by type rather than by its words (5b2 Fable delta). The message is the one older
 * callers still match on (`payouts-model`, `holding`); keep it.
 *
 * Its own module: `client.ts` imports the auth store, and a caller that only needs the type must
 * not pull that in.
 */
export class NotAuthenticatedError extends Error {
  constructor() {
    super("Not authenticated");
    this.name = "NotAuthenticatedError";
  }
}
