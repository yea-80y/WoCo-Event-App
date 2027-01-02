/** An event whose day the page leaves open, once the organiser has said which it is. */
import type { PageEvent, UnsettledEvent } from "./events-on-page.js";

/** The days it could be that have not passed. */
export const daysToCome = (e: Pick<UnsettledEvent, "days">, today: string): string[] => e.days.filter((d) => d >= today);

export function settled({ days: _days, time, order: _order, ...event }: UnsettledEvent, day: string): PageEvent {
  return { ...event, starts: time ? `${day}T${time}` : day };
}
