/**
 * An event's address inside a website: `/events/summer-party-1a2b3c4d`. The last part, the first
 * eight characters of the event's id, is what opens the event. The words before it are for people
 * and search engines and decide nothing, so renaming an event changes no address. Two events of one
 * site that share a code (about 1 in 4 billion for any two) are opened by neither address; if one
 * then leaves the site, the code opens the other.
 */

/** The code of an event id, or null when the id is not one of ours (a UUID). */
export const eventCode = (eventId: string): string | null =>
  /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(eventId)?.[1] ?? null;

/** The code an address names; `path` is below the site's root, with no slash at either end. */
export const eventCodeAt = (path: string): string | null => /^events\/(?:[a-z0-9-]{1,100}-)?([0-9a-f]{8})$/.exec(path)?.[1] ?? null;

/**
 * The words of each event's address, by event id ("" = its code alone). They are chosen when the
 * event is first on the published site and kept from then on, so renaming it moves nothing.
 */
export type EventNames = Readonly<Record<string, string>>;

const WORDS_MAX = 60;

/** A title as the words of an address: "Café: Été!" is `cafe-ete`; "" when none of it can be. */
export const addressWords = (title: string): string =>
  title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").slice(0, WORDS_MAX).replace(/^-|-$/g, "");

/**
 * The file each named event is stored as below the site's root, by event id. Without one: words
 * that are no such words, and every event whose code another named event has too.
 */
export function eventAddresses(names: EventNames | undefined): ReadonlyMap<string, string> {
  const ids = names && typeof names === "object" ? Object.keys(names) : [];
  const sharing = new Map<string, number>();
  for (const id of ids) sharing.set(id.slice(0, 8), (sharing.get(id.slice(0, 8)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const id of ids) {
    const code = eventCode(id);
    const words: unknown = names![id];
    if (!code || sharing.get(code) !== 1 || typeof words !== "string") continue;
    if (words.length > WORDS_MAX || !/^(?:[a-z0-9]+(?:-[a-z0-9]+)*)?$/.test(words)) continue;
    out.set(id, `events/${words ? `${words}-` : ""}${code}`);
  }
  return out;
}
export const eventPath = (names: EventNames | undefined, eventId: string): string | null => eventAddresses(names).get(eventId) ?? null;

/** The one event of a site with this code. Two that share it are never told apart by guessing. */
export function eventWithCode(code: string, eventIds: Iterable<string>): string | null {
  const ids = [...new Set(eventIds)].filter((id) => eventCode(id) === code);
  return ids.length === 1 ? ids[0]! : null;
}
