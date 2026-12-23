/**
 * A buyer's corrected address (server: lib/ticket-hold/contact.ts) laid over the order it
 * corrects, so everything made from an opened order - the list, the CSV, messages to
 * attendees, the door list - uses the address the buyer really has.
 */

/** Shown and exported in place of a corrected address that is not here: not opened by this device, or not sealed yet. */
export const ADDRESS_UNREADABLE = "Corrected address - can't be shown right now";

/**
 * `opened` with its `claimerEmail` corrected. When `contact` did not open, no address at all:
 * the one in the order is known to be the wrong one.
 */
export function withCorrectedAddress<T>(opened: T, contact: unknown): T {
  if (!opened || typeof opened !== "object") return opened;
  const c = contact as { v?: unknown; email?: unknown } | null | undefined;
  if (c?.v === 1 && typeof c.email === "string" && c.email) return { ...opened, claimerEmail: c.email };
  const { claimerEmail: _wrong, ...rest } = opened as T & { claimerEmail?: unknown };
  return { ...rest, addressUnreadable: true } as T;
}
