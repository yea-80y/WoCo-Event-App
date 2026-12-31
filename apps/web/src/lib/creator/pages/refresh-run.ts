/**
 * Publishes again the organiser's pages whose files no longer say what their events say: the words a
 * search engine or a link preview reads. Visitors are shown the live event all along.
 *
 * The server says which pages those are, and is asked again after each round: a page that went out
 * is only done once the server has seen it there, and an event may have changed once more. The
 * rules; when they run is in refresh-when.ts, what they run on in refresh-live.ts.
 */
import type { PageBehind, PagesBehind } from "@woco/shared";

/** A page did not go out: the server's code when it refused, nothing for a fault. */
export interface Refusal {
  code?: string;
}
/** Null: stored. "busy": being published elsewhere. "locked": no key open on this device to sign it with. */
export type Published = null | "busy" | "locked" | Refusal;

/** What was tried for one page to say what its events say now. Another change of them is a page not tried yet. */
export interface Tried {
  wants: string;
  tries: number;
  last?: Published;
  /** Until a wait is over it is not tried again. */
  resting?: boolean;
}
/** By page id. Kept between runs, so a page that is refused is not published at every change of another. */
export type Tries = Map<string, Tried>;

export type StuckPage = PageBehind & { why?: Refusal };
/**
 * `looking`: asking which pages are behind. `later`: could not be told, or not finished; looked at again by itself.
 * `nothing`: no published page is behind. `behind`: these need their organiser.
 */
export type RefreshStatus =
  | { kind: "looking" | "later" | "nothing" }
  | { kind: "updating" | "updated"; pages: PageBehind[] }
  | { kind: "behind"; pages: StuckPage[] };

export interface RefreshIO {
  /** Null: could not be asked just now. "stop": nothing here may ask any more (signed out, refused). */
  ask(): Promise<PagesBehind | null | "stop">;
  publish(page: PageBehind): Promise<Published>;
  say(status: RefreshStatus): void;
  /** True: cut short by a new change, or by the button. */
  wait(ms: number): Promise<boolean>;
}

/** After this many a page is left as it is until its events change, or its organiser presses the button. */
const TRIES = 2;
/** And after this many in a row whatever its events are said to say: an answer that differs at every ask must not publish for ever. */
const MOST = 6;
/** Between rounds that left something for later. */
export const REFRESH_WAITS_MS = [15_000, 60_000, 300_000];

export async function refreshPages(io: RefreshIO, tried: Tries): Promise<void> {
  const of = (page: PageBehind): Tried => {
    let t = tried.get(page.id);
    if (t?.wants !== page.wants) tried.set(page.id, (t = { wants: page.wants, tries: 0 }));
    return t;
  };
  /** A key may have been opened since, by whatever the organiser did meanwhile. */
  const lookAtLockedAgain = () => { for (const t of tried.values()) if (t.last === "locked") delete t.last; };
  /** How often each page was sent, since the last change that somebody made. */
  const sent = new Map<string, number>();
  const mayTry = (page: PageBehind) => {
    const t = of(page);
    return t.tries < TRIES && t.last !== "locked" && (sent.get(page.id) ?? 0) < MOST;
  };

  for (const t of tried.values()) delete t.resting;
  lookAtLockedAgain();
  /** Gone out, and not said yet. */
  const out = new Map<string, PageBehind>();
  let behind: PageBehind[] = [];

  const roundEnd = (known: boolean, last: boolean): RefreshStatus => {
    const stuck: StuckPage[] = [];
    for (const page of behind) {
      const { last: res } = of(page);
      if (res === "locked" || (res === "busy" && last)) stuck.push(page);
      else if (res && res !== "busy") stuck.push({ ...page, why: res });
      // Stored and still not seen there: storage's doing, and nothing its organiser could press would help.
      else if (last && out.has(page.id)) console.warn(`[pages] ${page.kind} ${page.id} went out and does not show`);
    }
    if (stuck.length > 0) return { kind: "behind", pages: stuck };
    const updated = [...out.values()].filter((p) => !behind.some((b) => b.id === p.id));
    for (const p of updated) out.delete(p.id);
    if (updated.length > 0) return { kind: "updated", pages: updated };
    return { kind: known && behind.length === 0 ? "nothing" : "later" };
  };

  for (let waits = 0; ; ) {
    io.say({ kind: "looking" });
    const now = await io.ask();
    if (now === "stop") return;
    if (now) behind = now.pages;

    const due = now ? behind.filter((p) => mayTry(p) && !of(p).resting) : [];
    for (const page of due) {
      io.say({ kind: "updating", pages: due });
      const res = await io.publish(page);
      const t = of(page);
      t.last = res;
      if (res === "locked") continue;
      t.resting = true;
      if (res === "busy") continue;
      t.tries++;
      sent.set(page.id, (sent.get(page.id) ?? 0) + 1);
      if (res === null) out.set(page.id, page);
    }
    if (due.length > 0) continue;

    const known = now !== null && !now.unsure;
    const later = !known || behind.some(mayTry);
    const last = !later || waits === REFRESH_WAITS_MS.length;
    io.say(roundEnd(known, last));
    if (last) return;
    const woken = await io.wait(REFRESH_WAITS_MS[waits]!);
    waits = woken ? 0 : waits + 1;
    if (woken) {
      sent.clear();
      lookAtLockedAgain();
    } else for (const t of tried.values()) delete t.resting;
  }
}
