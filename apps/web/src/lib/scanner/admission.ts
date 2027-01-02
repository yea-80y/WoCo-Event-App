/**
 * Whether the door lets a genuine, unrefunded ticket in (#641). Kept apart from
 * the store (runes + IndexedDB) so each rule is testable in node:
 * `apps/web/test/scanner-admission.test.ts`.
 *
 * - "single": this device is the only door on the pass, so its own set is the
 *   whole truth and it admits with no signal - except a ticket that could have a
 *   new holder by now (`askFor`), which is the server's to decide, as below.
 * - "several": only the server knows what the other scanners admitted, so only
 *   a confirmed server admission lets anyone in. Offline is "couldn't confirm".
 * - A dead pass admits nothing in either mode: it was revoked or moved to
 *   another phone, and admitting on would make this a second, uncoordinated door.
 */
import { letInUnder, type CheckinPack, type CheckinRecord, type DoorMode, type TicketRef } from "@woco/shared";
import type { ClaimAnswer } from "./claim.js";

export type Admission =
  | { kind: "admitted" }
  | { kind: "already-in"; record: CheckinRecord }
  | { kind: "cant-confirm"; message: string };

export interface AdmitInput {
  /** Null: this phone decides. Else the server does, and with no connection staff are told this. */
  ask: { offline: string } | null;
  passDead: string | null;
  online: boolean;
  claimInFlight: boolean;
  /** What this device already knows about the ticket (its own admission, or a synced one). */
  known: CheckinRecord | undefined;
  /** Whether `known` is this phone's own claim, and its answer never came: staff saw "couldn't confirm". True once. */
  unanswered: (known: CheckinRecord) => Promise<boolean>;
  /** Consume the local nullifier; the existing record if already in. */
  markLocally: () => Promise<CheckinRecord | null>;
  claimAtServer: () => Promise<ClaimAnswer>;
}

export const OFFLINE_MESSAGE = "No connection - check-in is paused so nobody gets in twice";
export const IN_FLIGHT_MESSAGE = "Still checking the last ticket - scan again";
export const LAST_LIST_MESSAGE = "No connection - connect this phone once to get the final ticket list";
export const WAS_FOR_SALE_MESSAGE = "No connection - this ticket was up for resale, so WoCo has to confirm who holds it now";
export const NOT_THEIRS_MESSAGE = "This ticket may have a new holder - scan its code instead";
export const EVENT_CHANGED_MESSAGE = "This tab changed event during the scan - scan again";

/** A pack that names no mode (built before #641) is "several": the mode that cannot admit twice. */
export function doorModeOf(pack: Pick<CheckinPack, "doorMode"> | null | undefined): DoorMode {
  return pack?.doorMode === "single" ? "single" : "several";
}

/** When, in the words staff read: the time, and the day when it is not today. */
export function clockTime(iso: string, now: number): string {
  const at = new Date(iso), time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
}

/** How far a "single" phone is from working with no signal. "always": none of the event's tickets can be resold. */
export type ListState = { kind: "always" } | { kind: "final" } | { kind: "until"; from: string } | { kind: "due" } | { kind: "unknown" };
export function listStateOf(pack: Pick<CheckinPack, "askFor" | "finalFrom">, now: number): ListState {
  if (pack.askFor === undefined) return { kind: "always" };
  if (Array.isArray(pack.askFor)) return { kind: "final" };
  if (!pack.finalFrom) return { kind: "unknown" };
  return now < Date.parse(pack.finalFrom) ? { kind: "until", from: pack.finalFrom } : { kind: "due" };
}

/**
 * Whether the server decides on this ticket. By the list the ticket was checked against, never a newer
 * one: that one may no longer name a ticket whose old code it has just replaced.
 */
export function mustAsk(pack: Pick<CheckinPack, "doorMode" | "askFor" | "finalFrom">, t: TicketRef, now: number): AdmitInput["ask"] {
  if (doorModeOf(pack) === "several") return { offline: OFFLINE_MESSAGE };
  if (Array.isArray(pack.askFor)) return pack.askFor.some((x) => x.seriesId === t.seriesId && x.edition === t.edition) ? { offline: WAS_FOR_SALE_MESSAGE } : null;
  const state = listStateOf(pack, now);
  if (state.kind === "always") return null;
  return {
    offline: state.kind === "due" ? LAST_LIST_MESSAGE
      : state.kind === "until" ? `No connection - WoCo has to confirm each ticket until the final list is ready, from ${clockTime(state.from, now)}`
      : "No connection - WoCo has to confirm each ticket for now",
  };
}

export async function admit(i: AdmitInput): Promise<Admission> {
  if (i.passDead) return { kind: "cant-confirm", message: i.passDead };
  if (i.known) return (await i.unanswered(i.known)) ? { kind: "admitted" } : { kind: "already-in", record: i.known };

  if (!i.ask) {
    const existing = await i.markLocally();
    return existing ? { kind: "already-in", record: existing } : { kind: "admitted" };
  }

  // Two claims in flight for one ticket could carry different claimIds, and the
  // second would read this device's own admission as "already in".
  if (i.claimInFlight) return { kind: "cant-confirm", message: IN_FLIGHT_MESSAGE };
  if (!i.online) return { kind: "cant-confirm", message: i.ask.offline };

  const answer = await i.claimAtServer();
  if (answer.kind === "admitted") return { kind: "admitted" };
  if (answer.kind === "already-in") return { kind: "already-in", record: answer.record };
  return { kind: "cant-confirm", message: answer.message };
}

/** In-memory key of one record: the ticket (`db.ticketKey`), and the code it was let in under. */
export function heldKey(r: Pick<CheckinRecord, "seriesId" | "edition" | "owner">): string {
  return `${r.seriesId} ${r.edition}${r.owner ? ` ${r.owner}` : ""}`;
}

/** The record that says this ticket is in, under the code `owner` holds; under any code when that is not known. */
export function letInAs(checkins: Map<string, CheckinRecord>, seriesId: string, edition: number, owner: string | undefined): CheckinRecord | undefined {
  const plain = checkins.get(heldKey({ seriesId, edition }));
  if (plain && letInUnder(plain, owner)) return plain;
  if (owner) return checkins.get(heldKey({ seriesId, edition, owner: owner.toLowerCase() }));
  for (const r of checkins.values()) if (r.seriesId === seriesId && r.edition === edition) return r;
  return undefined;
}

/** How many tickets are in: one let in under two codes is one. */
export const ticketsIn = (checkins: Map<string, CheckinRecord>): number =>
  new Set([...checkins.values()].map((r) => heldKey({ seriesId: r.seriesId, edition: r.edition }))).size;

/**
 * The in-memory check-in set after a confirmed server answer, or null when this
 * tab moved to another pass while the claim was in flight (a pass link opened in
 * the tab): the answer belongs to the pass it was asked under, is stored under
 * that pass's event, and must never appear in another event's set.
 */
export function withConfirmed(
  checkins: Map<string, CheckinRecord>,
  key: string,
  record: CheckinRecord,
  askedUnder: string,
  current: string | undefined,
): Map<string, CheckinRecord> | null {
  if (askedUnder !== current) return null;
  const next = new Map(checkins);
  next.set(key, record);
  return next;
}
