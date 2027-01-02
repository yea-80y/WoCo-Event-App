/**
 * What the organiser app knows of its published pages being behind their events (refresh-when.ts,
 * refresh-run.ts), for the screens that say so. Small, and loaded with the organiser app;
 * everything that publishes is loaded when it is needed.
 */
import { onPagesChanged } from "../../api/pages-changed.js";
import { auth } from "../../auth/auth-store.svelte.js";
import type { RefreshStatus, StuckPage } from "./refresh-run.js";
import { refreshWhen } from "./refresh-when.js";

class PageRefresh {
  /** The latest, for a line under what was just saved (PagesLine). */
  status = $state.raw<RefreshStatus | null>(null);
  /** The pages that need their organiser, until the next look has ended. */
  stuck = $state.raw<StuckPage[]>([]);
  /** Its organiser pressed the button, and it is not done yet. */
  slow = $state(false);
  #pressed = false;

  /** Screens that say themselves how it goes: the notice leaves it to them. */
  #lines = $state(0);
  #closed = $state("");
  readonly #said = $derived(this.stuck.map((p) => `${p.id} ${p.wants}`).join());
  /** What the notice is about: none while a screen says it, nor once it was put off. */
  readonly notice = $derived(this.#lines === 0 && this.#said !== this.#closed ? this.stuck : []);

  readonly #when = refreshWhen({
    account: () => auth.parent?.toLowerCase() ?? null,
    run: async (account, io, tried) => (await import("./refresh-live.js")).refreshPagesOf(account, io, tried),
    show: (status) => {
      // A look nobody asked for with a change of theirs is no news until it has ended.
      if (status?.kind === "looking") return;
      if (status?.kind === "later") this.slow = this.#pressed;
      else if (status?.kind !== "updating") {
        this.stuck = status?.kind === "behind" ? status.pages : [];
        this.slow = this.#pressed = false;
      }
      // "Updated" stands until the next change: a later look with nothing to do does not take it back.
      const news = status?.kind === "behind" || status?.kind === "updating" || status?.kind === "updated";
      if (news || this.status?.kind !== "updated") this.status = status;
    },
    timer: (ms, then) => {
      const id = setTimeout(then, ms);
      return () => clearTimeout(id);
    },
    clock: Date.now,
  });

  /** After a change. */
  soon = (): void => {
    this.status = { kind: "looking" };
    this.#when.soon();
  };
  now = (): Promise<RefreshStatus | null> => {
    this.status = { kind: "looking" };
    return this.#when.now();
  };
  again = (): Promise<RefreshStatus | null> => {
    this.#pressed = true;
    return this.#when.again();
  };
  cameBack = this.#when.cameBack;

  /** For as long as a screen says it. */
  line = (): (() => void) => {
    this.#lines++;
    return () => { this.#lines--; };
  };
  putOff = (): void => { this.#closed = this.#said; };
  /** Another account. */
  forget = (): void => {
    this.status = null;
    this.stuck = [];
    this.slow = this.#pressed = false;
    this.#closed = "";
  };
}

export const pageRefresh = new PageRefresh();
onPagesChanged(pageRefresh.soon);
