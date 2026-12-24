/**
 * The paid sales this process is fulfilling right now. Stripe has its 200 by then, so nothing
 * runs one again if the process stops: a restart waits for them (`waitForFulfilments`) and
 * takes no new one while it does (`stopTakingSales`). A sale marked unfinished and NOT in here
 * is one nobody is finishing (unfinished-sales.ts).
 */

const running = new Map<string, Promise<unknown>>();
let stopping = false;

/** Call in the same step that consumed the session, before any await. Never rejects. */
export function trackFulfilment(sessionId: string, work: Promise<unknown>): void {
  const p: Promise<unknown> = work.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    if (running.get(sessionId) === p) running.delete(sessionId);
  });
  running.set(sessionId, p);
}

export const isBeingFulfilled = (sessionId: string): boolean => running.has(sessionId);

export function stopTakingSales(): void {
  stopping = true;
}
export const takingSales = (): boolean => !stopping;

/** Resolves when none is left, or at the bound. Returns how many were still running. */
export async function waitForFulfilments(boundMs: number): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"bound">((r) => (timer = setTimeout(() => r("bound"), boundMs)));
  while (running.size > 0) {
    if ((await Promise.race([Promise.all(running.values()), bound])) === "bound") break;
  }
  clearTimeout(timer);
  return running.size;
}

export function __resetForTests(): void {
  running.clear();
  stopping = false;
}
