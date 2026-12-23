/**
 * A buyer's corrected address (server: lib/ticket-hold/contact.ts) laid over the order it
 * corrects, so everything made from an opened order - the list, the CSV, messages to
 * attendees, the door list - uses the address the buyer really has.
 */

/** `opened` with its `claimerEmail` corrected; as it was when `contact` is not a corrected address. */
export function withCorrectedAddress<T>(opened: T, contact: unknown): T {
  const c = contact as { v?: unknown; email?: unknown } | null | undefined;
  if (!opened || typeof opened !== "object" || c?.v !== 1 || typeof c.email !== "string" || !c.email) return opened;
  return { ...opened, claimerEmail: c.email };
}
