/**
 * What an event page draws: the live event, or until that arrives the copy the page was
 * published with (`site/event-page-details.ts`). Display only. A ticket is chosen, held and
 * paid for on the live event alone, so nothing here carries what a purchase needs.
 */
import { eventInFile, headlinePrice, headlinePriceLine, type EventFeed, type EventPageLedger, type EventPageShown } from "@woco/shared";
import { eventFile, pageUrl } from "./site-links.js";

export interface ShownSeries {
  seriesId: string;
  name: string;
  description?: string;
  wave?: string;
  saleStart?: string;
  saleEnd?: string;
  totalSupply: number;
  seated: boolean;
  /** Null: nobody can pay for it. */
  price: { label: string; feeLabel: string | null } | null;
}

export interface ShownEvent {
  title: string;
  tagline?: string;
  description?: string;
  imageHash?: string;
  gatewayUrl?: string;
  startDate: string;
  endDate?: string;
  location?: string;
  cancelled: boolean;
  /** Cheapest to dearest, in words; null when nothing has a price. */
  price: string | null;
  series: ShownSeries[];
}

/** The copy this page was published with, or null: not an event page, one from before, or another event. */
export function publishedEvent(eventId: string): EventPageShown | null {
  if (typeof window === "undefined") return null;
  const config = window.SITE_CONFIG;
  if (config?.eventPage) return config.eventId === eventId ? config.eventPage : null;
  const data = document.getElementById("woco-event-data");
  return data && eventInFile(data.outerHTML, eventId);
}

/** The copy in the event's own file, for a visitor who came to it from another page of the site. */
export async function publishedEventFile(eventId: string): Promise<EventPageShown | null> {
  const file = eventFile(eventId);
  if (file === null) return null;
  try {
    const resp = await fetch(pageUrl(file), { signal: AbortSignal.timeout(15_000) });
    return resp.ok ? eventInFile(await resp.text(), eventId) : null;
  } catch {
    return null;
  }
}

export function shownFromPage(p: EventPageShown): ShownEvent {
  return {
    title: p.title,
    tagline: p.tagline,
    description: p.description,
    imageHash: p.imageHash,
    gatewayUrl: p.storedOn,
    startDate: p.startDate,
    endDate: p.endDate,
    location: p.location,
    cancelled: p.cancelled === true,
    price: p.price ?? null,
    series: p.series.map((s) => ({
      seriesId: s.seriesId,
      name: s.name,
      description: s.description,
      wave: s.wave,
      saleStart: s.saleStart,
      saleEnd: s.saleEnd,
      totalSupply: s.supply,
      seated: s.seated === true,
      price: s.price ? { label: s.price, feeLabel: s.fee ?? null } : null,
    })),
  };
}

export function shownFromFeed(ev: EventFeed): ShownEvent {
  return {
    title: ev.title,
    tagline: ev.tagline,
    description: ev.description,
    imageHash: ev.imageHash,
    gatewayUrl: ev.gatewayUrl,
    startDate: ev.startDate,
    endDate: ev.endDate,
    location: ev.location,
    cancelled: !!ev.cancelledAt,
    price: headlinePriceLine(ev.series),
    series: ev.series.map((s) => {
      const price = headlinePrice(s.payment);
      return {
        seriesId: s.seriesId,
        name: s.name,
        description: s.description,
        wave: s.wave,
        saleStart: s.saleStart,
        saleEnd: s.saleEnd,
        totalSupply: s.totalSupply,
        seated: !!s.seating,
        price: price && { label: price.label, feeLabel: price.feeLabel },
      };
    }),
  };
}

/** Where each ticket type's sold count can be read on chain. Only a published page knows. */
export function publishedLedgers(p: EventPageShown | null): { seriesId: string; ledger: EventPageLedger }[] {
  return (p?.series ?? []).flatMap((s) => (s.ledger ? [{ seriesId: s.seriesId, ledger: s.ledger }] : []));
}
