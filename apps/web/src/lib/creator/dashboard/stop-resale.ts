/**
 * What the Door tab says about resale. A door phone with no signal can only work alone once no ticket can change hands any
 * more, so an organiser whose venue has none may need resale to stop sooner than it would by itself.
 */
import { doorListFinalAt, readResaleSetting, type EventFeed } from "@woco/shared";
import { clockTime } from "../../scanner/admission.js";

export const NO_SIGNAL = "No signal at the venue? Stop resale before you go, while you still have a connection.";
export const STOP_WARNING =
  "This can't be undone. Nobody will be able to put up or buy a resold ticket for this event again, even if you move the date. Anyone already paying for one still gets it.";

/** `stopped` as the server says it (`CheckinStatus.resaleStopped`). */
export function doorResale(stopped: boolean | null, event: Pick<EventFeed, "startDate" | "endDate" | "resale">, now: number): { text: string; canStop: boolean } {
  if (stopped === null) return { text: "We can't check resale for this event right now. Try again shortly.", canStop: false };
  if (stopped) return { text: "Resale has stopped for this event. Open the scanner with a connection once to get the final ticket list. After that, one scanner works with no signal.", canStop: false };
  const from = doorListFinalAt(event);
  if (now >= from) return { text: "The final ticket list is ready. Open the scanner with a connection once to get it. After that, one scanner works with no signal.", canStop: false };
  const when = Number.isNaN(from) ? null : clockTime(new Date(from).toISOString(), now);
  if (!readResaleSetting(event.resale)) return { text: `Resale is off for this event.${when ? ` One scanner works with no signal from ${when}.` : ""}`, canStop: true };
  return { text: `${when ? `Resale is set to stop by itself (${when}). ` : ""}Until it stops, every scanner needs signal, because a ticket could have a new holder.`, canStop: true };
}
