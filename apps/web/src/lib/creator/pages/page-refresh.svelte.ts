/**
 * When the organiser's pages are looked at for having to be published again (refresh-run.ts): once
 * for each account that opens the organiser app, and a moment after every change of an event. One run
 * at a time; a change during one is looked at after it. Small, and loaded with the organiser app;
 * everything that publishes is loaded when it is needed.
 */
import { onPagesChanged } from "../../api/pages-changed.js";
import { auth } from "../../auth/auth-store.svelte.js";
import type { RefreshStatus } from "./refresh-run.js";

/** Several changes in a row are one publish. */
const SETTLE_MS = 3_000;
/** "Up to date" says so, then goes. */
const DONE_MS = 6_000;

class PageRefresh {
  /** For the status line. Null: nothing to say. */
  status = $state.raw<RefreshStatus | null>(null);

  #asked = false;
  #running = false;
  #wake = () => {};

  soon = (): void => {
    this.#asked = true;
    this.#wake();
    if (this.#running) return;
    this.#running = true;
    void this.#run().finally(() => { this.#running = false; });
  };

  /** The organiser's button, once what it needs is open. */
  retry = (): void => {
    if (this.status) this.status = { kind: "updating", pages: this.status.pages };
    this.soon();
  };

  /** Until the time is up, or something changes (true). */
  #wait = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const over = (woken: boolean) => {
        clearTimeout(timer);
        this.#wake = () => {};
        resolve(woken);
      };
      const timer = setTimeout(over, ms, false);
      this.#wake = () => over(true);
    });

  #say = (status: RefreshStatus): void => {
    this.status = status;
    if (status.kind === "done") setTimeout(() => { if (this.status === status) this.status = null; }, DONE_MS);
  };

  async #run(): Promise<void> {
    while (this.#asked) {
      while (this.#asked) {
        this.#asked = false;
        await this.#wait(SETTLE_MS);
      }
      const parent = auth.parent?.toLowerCase();
      if (parent) {
        await import("./refresh-live.js")
          .then((m) => m.refreshPagesOf(parent, { say: this.#say, wait: this.#wait }))
          .catch((e: unknown) => console.warn("[pages] not looked at:", e));
      }
      // Stopped half way: there is nothing true left to say.
      if (this.status?.kind === "updating") this.status = null;
    }
  }
}

export const pageRefresh = new PageRefresh();
onPagesChanged(pageRefresh.soon);
