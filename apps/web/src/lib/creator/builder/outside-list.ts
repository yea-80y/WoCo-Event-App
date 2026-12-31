/** Edits to a site's list of events sold elsewhere, each giving a new list. */
import { outsideHref, outsideStartsAt, type OutsideEvent } from "@woco/shared";

/** With the start changed, the moment it begins is worked out again on this device. */
export const changeOutside = (events: readonly OutsideEvent[], i: number, change: Partial<OutsideEvent>): OutsideEvent[] =>
  events.map((e, at) => {
    if (at !== i) return e;
    const next = { ...e, ...change };
    return "starts" in change ? { ...next, at: outsideStartsAt(next.starts) ?? undefined } : next;
  });

/**
 * A date box is empty while a day that does not exist is being typed (31 February, on the way to
 * March), so an empty one is no change: taking it would lose the time as well.
 */
export const dayTyped = (e: OutsideEvent, day: string): Partial<OutsideEvent> | null =>
  day ? { starts: e.starts.length > 10 ? `${day}T${e.starts.slice(11)}` : day } : null;
export const timeTyped = (e: OutsideEvent, time: string): Partial<OutsideEvent> =>
  ({ starts: time ? `${e.starts.slice(0, 10)}T${time}` : e.starts.slice(0, 10) });

/** Kept as this browser reads it: other engines write some addresses another way, and a page must come out the same on all. */
export const addressTyped = (typed: string): Partial<OutsideEvent> => ({ href: outsideHref(typed)?.href ?? typed.trim() });

/** Puts a picture on the event it was picked for, which may have moved while it was made ready. */
export function putPicture(events: readonly OutsideEvent[], i: number, href: string, imageRef: string): OutsideEvent[] {
  const at = events[i]?.href === href ? i : events.findIndex((e) => e.href === href);
  return at < 0 ? [...events] : changeOutside(events, at, { imageRef });
}

/** The same for one of many brought over together, told by all it is: a weekly night's dates share an address. Null when it is no longer there to put it on. */
export function putFoundPicture(events: readonly OutsideEvent[], found: Pick<OutsideEvent, "title" | "starts" | "href">, imageRef: string): OutsideEvent[] | null {
  const at = events.findIndex((e) => !e.imageRef && e.title === found.title && e.starts === found.starts && e.href === found.href);
  return at < 0 ? null : changeOutside(events, at, { imageRef });
}

/** Its words, with a space either side of each: one name is then within another by whole words only. */
const words = (s: string): string => ` ${s.normalize("NFKD").replace(/\p{M}|['’]/gu, "").toLowerCase().split(/[^\p{L}\p{Nd}]/u).filter(Boolean).join(" ")} `;
/** It is on the website as a WoCo event too: the same day on this device, and one name within the other. */
export function alsoOnWoco(e: Pick<OutsideEvent, "title" | "starts">, own: readonly { title: string; startDate: string }[]): boolean {
  const name = words(e.title);
  return name.trim().length > 0 && own.some((o) => {
    const at = new Date(o.startDate), theirs = words(o.title);
    if (Number.isNaN(at.getTime()) || !theirs.trim()) return false;
    const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
    return day === e.starts.slice(0, 10) && (theirs.includes(name) || name.includes(theirs));
  });
}

/** A weekly night has one page and many dates: the same event again, with its date to choose. Null when the address is new. */
export function anotherDate(events: readonly OutsideEvent[], href: string): OutsideEvent | null {
  const first = events.find((e) => outsideHref(e.href)?.href === href);
  return first ? { ...first, starts: "", at: undefined } : null;
}
