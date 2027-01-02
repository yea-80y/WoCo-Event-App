/**
 * When the organiser's pages are looked at (refresh-run.ts): once for each account that opens the
 * organiser app, a moment after every change of an event, and when a tab is come back to. One run
 * at a time; a change during one is looked at in it, or after it.
 */
import type { RefreshIO, RefreshStatus, Tries } from "./refresh-run.js";

/** Several changes in a row are one publish. */
export const SETTLE_MS = 3_000;
/** A tab come back to is looked at again, but not each time. */
export const LOOK_AGAIN_MS = 10 * 60_000;

export interface WhenIO {
  /** The account signed in, or null. */
  account(): string | null;
  /** One run over an account's pages (refresh-live.ts). */
  run(account: string, io: Pick<RefreshIO, "say" | "wait">, tried: Tries): Promise<void>;
  /** Null: nothing true left to say. */
  show(status: RefreshStatus | null): void;
  /** `then` after `ms`; the answer calls it off. */
  timer(ms: number, then: () => void): () => void;
  clock(): number;
}

type Tell = (outcome: RefreshStatus | null) => void;

export function refreshWhen(io: WhenIO) {
  let asked = false;
  let settle = true;
  let running = false;
  let lookedAt = -Infinity;
  let wake = () => {};
  let tried: { account: string; pages: Tries } | null = null;
  /** Said to be under way, and not how it ended. */
  let open = false;
  /** Whoever waits for a look that has not begun, and for the one that has. */
  let next: Tell[] = [];
  let looking: Tell[] = [];

  /** Until the time is up, or somebody asks (true). */
  const wait = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const over = (woken: boolean) => {
        callOff();
        wake = () => {};
        resolve(woken);
      };
      const callOff = io.timer(ms, () => over(false));
      wake = () => over(true);
    });

  /** What was asked for up to here is in what follows. */
  const begin = () => {
    asked = false;
    settle = true;
    looking.push(...next);
    next = [];
  };
  const end = (outcome: RefreshStatus | null) => {
    const tell = looking;
    looking = [];
    for (const t of tell) t(outcome);
  };

  const say = (status: RefreshStatus) => {
    open = status.kind === "looking" || status.kind === "updating";
    if (status.kind === "looking") {
      begin();
      lookedAt = io.clock();
    }
    io.show(status);
    if (!open) end(status);
  };

  async function runs(): Promise<void> {
    running = true;
    while (asked) {
      while (settle && (await wait(SETTLE_MS)));
      begin();
      const account = io.account();
      if (account) {
        if (tried?.account !== account) tried = { account, pages: new Map() };
        // Asked again while it was busy: that is looked at now, not after the wait.
        const rest = (ms: number) => (asked ? Promise.resolve(true) : wait(ms));
        await io.run(account, { say, wait: rest }, tried.pages).catch((e: unknown) => console.warn("[pages] not looked at:", e));
      }
      // Stopped half way.
      if (open) io.show(null);
      open = false;
      end(null);
    }
    running = false;
  }

  const soon = (): void => {
    asked = true;
    wake();
    if (!running) void runs();
  };
  const now = (): Promise<RefreshStatus | null> =>
    new Promise((tell) => {
      settle = false;
      next.push(tell);
      soon();
    });

  return {
    soon,
    /** At once, and how that look ends: null when it was stopped (signed out). */
    now,
    /** The organiser's button: what was given up is tried again. */
    again: (): Promise<RefreshStatus | null> => {
      tried?.pages.clear();
      return now();
    },
    cameBack: (): void => {
      if (io.clock() - lookedAt >= LOOK_AGAIN_MS) soon();
    },
  };
}
