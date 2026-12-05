/**
 * An error whose message is written for the person: a screen may show it as it is. Anything
 * else that reaches a screen (an RPC's refusal, a failed fetch, a decoder's complaint) is
 * shown as the screen's own fallback, never as its raw text.
 */
export class ShownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShownError";
  }
}

/** What a screen shows for `e`: its message when thrown as `ShownError` and not empty, else `fallback`. */
export function shownMessage(e: unknown, fallback: string): string {
  return e instanceof ShownError && e.message ? e.message : fallback;
}
