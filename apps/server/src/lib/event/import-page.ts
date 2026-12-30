/**
 * An event read out of another site's page (Skiddle, Fatsoma, Eventbrite, ...): its
 * share tags and its schema.org Event. The page is whatever a stranger's server sent,
 * so nothing here trusts a type, and reading it is linear (`lib/html/scan.ts`).
 */
import { asciiLower, readOpenTag } from "../html/scan.js";

export type ImportTier = { name: string; price?: string; currency?: string; saleStart?: string; saleEnd?: string; status?: string };

export type ImportPreview = {
  name: string; tagline: string; description: string; imageUrl: string;
  startDate: string; endDate: string; location: string;
  price: string | null; currency: string; tiers: ImportTier[];
  organiser: string; sourceUrl: string;
};

type Json = Record<string, unknown>;

// Schema.org Event subtypes — Eventbrite uses "Festival", music sites use
// "MusicEvent", etc. Match anything inheriting from Event.
const EVENT_TYPES = new Set([
  "Event", "BusinessEvent", "ChildrensEvent", "ComedyEvent", "DanceEvent",
  "DeliveryEvent", "EducationEvent", "EventSeries", "ExhibitionEvent",
  "Festival", "FoodEvent", "Hackathon", "LiteraryEvent", "MusicEvent",
  "PublicationEvent", "SaleEvent", "ScreeningEvent", "SocialEvent",
  "SportsEvent", "TheaterEvent", "VisualArtsEvent",
]);

/** Far more than any event sells; without it a page of empty offers comes back several times its own size. */
const TIERS_MAX = 100;

/** Elements whose content is text, not markup: a tag written inside one is not a tag. */
const TEXT_ELEMENTS = new Set(["script", "style", "title", "textarea"]);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

// One pass: replacing "&amp;" first would decode "&amp;lt;" twice.
function decodeHtmlEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g, (whole, dec?: string, hex?: string, named?: string) => {
    if (named) return ENTITIES[named]!;
    const code = dec ? parseInt(dec, 10) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);

interface PageTags {
  /** `name` or `property` in lower case -> the first non-empty content. */
  metas: Map<string, string>;
  title: string;
  ldJson: string[];
}

function readTags(html: string): PageTags {
  const lower = asciiLower(html);
  const tags: PageTags = { metas: new Map(), title: "", ldJson: [] };
  let i = 0;
  while ((i = html.indexOf("<", i)) !== -1) {
    if (html.startsWith("<!--", i)) {
      const close = html.indexOf("-->", i + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    const tag = readOpenTag(html, i);
    if (tag === "unterminated") break;
    if (!tag) { i++; continue; }
    i = tag.end;

    if (tag.name === "meta") {
      const content = decodeHtmlEntities((tag.attrs.get("content") ?? "").trim());
      if (!content) continue;
      for (const key of [tag.attrs.get("property"), tag.attrs.get("name")]) {
        const k = key?.trim().toLowerCase();
        if (k && !tags.metas.has(k)) tags.metas.set(k, content);
      }
    } else if (TEXT_ELEMENTS.has(tag.name)) {
      const close = lower.indexOf(`</${tag.name}`, i);
      if (close === -1) break;
      if (tag.name === "title") tags.title ||= decodeHtmlEntities(html.slice(i, close).trim());
      if (tag.name === "script" && tag.attrs.get("type")?.trim().toLowerCase() === "application/ld+json") {
        tags.ldJson.push(html.slice(i, close));
      }
      i = close + 2;
    }
  }
  return tags;
}

function isEventType(t: unknown): boolean {
  if (typeof t === "string") return EVENT_TYPES.has(t);
  if (Array.isArray(t)) return t.some((x) => typeof x === "string" && EVENT_TYPES.has(x));
  return false;
}

function findSchemaEvent(blocks: readonly string[]): Json | null {
  for (const block of blocks) {
    let raw: unknown;
    try { raw = JSON.parse(block); } catch { continue; } // malformed JSON-LD
    const graph = obj(raw)?.["@graph"];
    const candidates: unknown[] = Array.isArray(raw) ? raw : Array.isArray(graph) ? graph : [raw];
    for (const candidate of candidates) {
      const node = obj(candidate);
      if (node && isEventType(node["@type"])) return node;
    }
  }
  return null;
}

// Return datetime-local format when a time is present, else date-only.
// Avoid `new Date(...).toISOString()` because it shifts to UTC and can roll the date back/forward.
function toLocalIso(val: unknown): string {
  const s = str(val).trim();
  // Date-only: YYYY-MM-DD
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (dateOnly) return dateOnly[1]!;
  // ISO with time (with or without zone): keep the wall-clock components.
  const withTime = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(s);
  return withTime ? `${withTime[1]}T${withTime[2]}` : "";
}

function parseOffer(raw: unknown): ImportTier | null {
  const o = obj(raw);
  if (!o) return null;
  const t: ImportTier = { name: (str(o.name) || str(o.description) || str(o.category) || "Ticket").slice(0, 200) };
  // Single Offer: `price`. AggregateOffer (Eventbrite): `lowPrice`/`highPrice`.
  const rawPrice = o.price ?? o.lowPrice;
  if (typeof rawPrice === "string" || typeof rawPrice === "number") {
    const p = String(rawPrice).slice(0, 40);
    if (p && !isNaN(parseFloat(p))) t.price = p;
  }
  if (typeof o.priceCurrency === "string") t.currency = o.priceCurrency.slice(0, 10);
  const start = toLocalIso(o.availabilityStarts ?? o.validFrom);
  const end   = toLocalIso(o.availabilityEnds   ?? o.validThrough);
  if (start) t.saleStart = start;
  if (end)   t.saleEnd   = end;
  // schema.org enums: InStock, SoldOut, PreOrder, etc. Normalise to short tags.
  const a = str(o.availability).toLowerCase();
  if (a.includes("soldout"))  t.status = "soldout";
  else if (a.includes("preorder")) t.status = "preorder";
  else if (a.includes("instock"))  t.status = "available";
  return t;
}

function readLocation(raw: unknown): string {
  if (typeof raw === "string") return raw;
  const loc = obj(raw);
  const address = obj(loc?.address);
  return [loc?.name, address?.streetAddress, address?.addressLocality].map(str).filter(Boolean).join(", ");
}

export function readEventPage(html: string, sourceUrl: string): ImportPreview {
  const { metas, title, ldJson } = readTags(html);
  const schema = findSchemaEvent(ldJson);
  const meta = (key: string) => metas.get(key) ?? "";

  const name = meta("og:title") || meta("twitter:title") || str(schema?.name) || title;

  // Split tagline (short subtitle) from description (long body).
  // og:description is typically a one-line teaser; schema.description is the full body.
  // If only one source is present, fall through so we don't lose information.
  const ogDescription = meta("og:description") || meta("twitter:description") || meta("description");
  const schemaDescription = str(schema?.description);
  const both = ogDescription && schemaDescription && ogDescription.trim() !== schemaDescription.trim();

  const image = meta("og:image") || meta("twitter:image") || str(schema?.image) || str(obj(schema?.image)?.url);

  // Skiddle / Eventbrite expose multiple tiers as `offers: Offer[]`.
  // We pass the full list through so the client can render a series-per-tier.
  const offers = schema?.offers ? (Array.isArray(schema.offers) ? schema.offers : [schema.offers]) : [];
  const tiers = offers.slice(0, TIERS_MAX).map(parseOffer).filter((t): t is ImportTier => t !== null);

  return {
    name:        name.slice(0, 200),
    tagline:     (both ? ogDescription : "").slice(0, 200),
    description: (schemaDescription || ogDescription).slice(0, 2000),
    imageUrl:    image.slice(0, 500),
    startDate:   toLocalIso(schema?.startDate),
    endDate:     toLocalIso(schema?.endDate),
    location:    readLocation(schema?.location).slice(0, 300),
    // Legacy single-price fields (kept for callers that read them)
    price:       tiers.find((t) => t.price)?.price ?? null,
    currency:    tiers.find((t) => t.currency)?.currency ?? "",
    tiers,
    organiser:   (str(schema?.organizer) || str(obj(schema?.organizer)?.name)).slice(0, 200),
    sourceUrl,
  };
}
