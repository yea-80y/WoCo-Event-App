/**
 * Publishes again the organiser's pages whose files no longer say what their events say: the words a
 * search engine or a link preview reads. Visitors are shown the live event all along.
 *
 * The server says which pages those are, and is asked again after each round: an event may have
 * changed once more meanwhile. The rules; the wiring is in refresh-live.ts.
 */
import type { PagesBehind } from "@woco/shared";

export interface PageRef {
  kind: "site" | "event";
  id: string;
  /** The WoCo name an event's page is published with. */
  label?: string;
}

export interface RefreshStatus {
  kind: "updating" | "done" | "behind";
  pages: PageRef[];
  /** Behind: why, when there is something to say. */
  error?: string;
}

/** Null: published. "busy": it is being published elsewhere. */
export type Published = null | "busy" | { error?: string };

export interface RefreshIO {
  /** Null: could not be asked just now. "stop": nothing here may ask any more (signed out, refused). */
  ask(): Promise<PagesBehind | null | "stop">;
  publish(page: PageRef): Promise<Published>;
  say(status: RefreshStatus): void;
  /** True: cut short by a new change, or by the button. */
  wait(ms: number): Promise<boolean>;
}

/** After this many a page is left to its organiser's button. */
const TRIES = 2;
/** Between rounds that left something for later. */
export const REFRESH_WAITS_MS = [15_000, 60_000, 300_000];

const pagesOf = ({ sites, events }: PagesBehind) =>
  new Map<string, PageRef>([
    ...sites.map((id): [string, PageRef] => [id, { kind: "site", id }]),
    ...events.map(({ eventId: id, label }): [string, PageRef] => [id, { kind: "event", id, ...(label ? { label } : {}) }]),
  ]);

export async function refreshPages(io: RefreshIO): Promise<void> {
  const tries = new Map<string, number>();
  const updated = new Map<string, PageRef>();
  let left = new Map<string, PageRef>();
  let error: string | undefined;
  const report = () => {
    if (left.size > 0) return io.say({ kind: "behind", pages: [...left.values()], ...(error ? { error } : {}) });
    if (updated.size > 0) io.say({ kind: "done", pages: [...updated.values()] });
    updated.clear();
  };

  for (let waits = 0; ; ) {
    const now = await io.ask();
    if (now === "stop") return;
    if (now) left = pagesOf(now);
    const due = now ? [...left.values()].filter((p) => (tries.get(p.id) ?? 0) < TRIES) : [];
    let later = !now || now.unsure;
    let failed = false;
    for (const page of due) {
      io.say({ kind: "updating", pages: due });
      const res = await io.publish(page);
      if (res === "busy") {
        later = true;
        continue;
      }
      const tried = (tries.get(page.id) ?? 0) + 1;
      tries.set(page.id, tried);
      if (res === null) {
        left.delete(page.id);
        updated.set(page.id, page);
      } else {
        error = res.error;
        failed = true;
        if (tried < TRIES) later = true;
      }
    }
    const last = later && waits === REFRESH_WAITS_MS.length;
    if (due.length === 0 || failed || last) report();
    if (last || (!later && due.length === 0)) return;
    if (later && (await io.wait(REFRESH_WAITS_MS[waits++]!))) {
      tries.clear();
      waits = 0;
    }
  }
}
