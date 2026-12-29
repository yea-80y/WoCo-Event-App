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

/** The one event of a site with this code. Two that share it are never told apart by guessing. */
export function eventWithCode(code: string, eventIds: Iterable<string>): string | null {
  const ids = [...new Set(eventIds)].filter((id) => eventCode(id) === code);
  return ids.length === 1 ? ids[0]! : null;
}
