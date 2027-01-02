/**
 * The events a page carries as data, for search engines or for its own code. Found by what they
 * hold - a name and a coming start - whatever the website calls them.
 */
import { decodeHtmlEntities } from "@woco/shared/html/entities";
import { EVENTS_READ_MAX, machineDate, type FoundEvent, type Off } from "./page-cards.js";

type Json = Record<string, unknown>;
const NODES_MAX = 400_000;
const DAY = 86_400_000;

const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string => (typeof v === "string" ? decodeHtmlEntities(v.slice(0, max * 4)).replace(/<[^<>]{0,300}>/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

const STARTS = /start|begin|date|when/i;
const NOT_STARTS = /end|finish|publi|creat|modif|updat|added|sale|expir|formatted|until|deadline|valid|birth|upload|door|announc|booking|availab|releas|post|previous|original/i;
const PICTURE = /image|picture|photo|poster|thumbnail|artwork|banner/i;
const LINK = /url|link|href|website|external|ticket|registration|offer|booking/i;
/** An address under one of these is where it is sold. Under any other name it may be a sound clip, an artist's page, a promoter's. */
const SELLS = /offer|ticket|booking|registration|external|purchase|buy/i;

/** Seconds, milliseconds or written out; only a moment that is still to come, and not a lifetime away. */
function startOf(v: unknown, zone: string | undefined, now: number): { day: string; time?: string } | null {
  if (typeof v !== "number" && typeof v !== "string") return null;
  const at = typeof v === "number" ? (v > 1e11 ? v : v * 1000) : Date.parse(v.trim().slice(0, 10));
  if (!(at > now - 400 * DAY && at < now + 1100 * DAY)) return null;
  return machineDate(typeof v === "number" ? new Date(at).toISOString() : v, zone);
}

const nameOf = (o: Json): unknown => o.title ?? o.name ?? o.headline ?? o.eventName;

/** The first answer in `o`, itself before what it holds: a start is often one or two levels down. What has a name of its own answers for itself. */
function seek<T>(o: Json, find: (key: string, value: unknown) => T | null, depth: number): T | null {
  for (const [k, v] of Object.entries(o)) { const hit = find(k, v); if (hit !== null) return hit; }
  if (depth > 0) for (const v of Object.values(o)) if (isJson(v) && typeof nameOf(v) !== "string") { const hit = seek(v, find, depth - 1); if (hit !== null) return hit; }
  return null;
}

function linksOf(o: Json): Pick<FoundEvent, "own" | "sellers" | "links"> {
  const own: string[] = [], sellers: string[] = [], links: string[] = [];
  const add = (out: string[], v: string) => { if (out.length < 12 && !out.includes(v) && /^https?:\/\/|^\/[^/]/i.test(v) && v.length < 2_000 && !/\.(?:jpe?g|png|gif|webp|avif|svg|css|js)(?:$|\?)/i.test(v)) out.push(v); };
  const walk = (v: unknown, key: string, sold: boolean, depth: number) => {
    if (typeof v === "string") { if (LINK.test(key) && !PICTURE.test(key) && !/@id|sameas/i.test(key)) add(sold ? sellers : links, v); return; }
    if (depth === 0 || v === null || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) if (!/location|venue|organi[sz]er|performer|artist|address/i.test(k)) walk(x, Array.isArray(v) ? key : k, sold || SELLS.test(k), depth - 1);
  };
  // Its own page is its own "url", not one further in.
  for (const k of ["url", "link", "href", "permalink"]) if (typeof o[k] === "string") add(own, o[k]);
  walk(o, "", false, 5);
  return { own, sellers, links };
}

function offIn(o: Json): Off | undefined {
  for (const [k, v] of Object.entries(o)) {
    if (v === true && /cancell?ed$/i.test(k)) return "cancelled";
    if (typeof v === "string" && /status/i.test(k)) {
      if (/cancell?ed/i.test(v.slice(0, 100))) return "cancelled";
      if (/postponed/i.test(v.slice(0, 100))) return "postponed";
    }
  }
  return undefined;
}

function pictureIn(v: unknown, depth: number): string {
  if (typeof v === "string") return /^(?:https?:)?\/\/|^\/[^/]/i.test(v) ? v.slice(0, 2_000) : "";
  if (Array.isArray(v)) return depth > 0 ? pictureIn(v[0], depth - 1) : "";
  if (!isJson(v)) return "";
  for (const k of ["url", "src", "contentUrl", "original", "large"]) { const s = pictureIn(v[k], 0); if (s) return s; }
  return "";
}

function eventIn(o: Json, now: number): FoundEvent | null {
  const title = text(nameOf(o), 200);
  if (title.length < 2) return null;
  const type = [o["@type"]].flat().filter((t) => typeof t === "string").join(" ");
  if (type && !/event|festival/i.test(type)) return null;
  const zone = seek(o, (k, v) => (/time_?zone/i.test(k) && typeof v === "string" && /^[A-Za-z_]+\/[A-Za-z_/+-]{2,40}$/.test(v) ? v : null), 3) ?? undefined;
  const starts = seek(o, (k, v) => (STARTS.test(k) && !NOT_STARTS.test(k) ? startOf(v, zone, now) : null), 2);
  if (!starts) return null;
  const off = offIn(o);
  const picture = seek(o, (k, v) => (PICTURE.test(k) ? pictureIn(v, 2) || null : null), 0);
  const where = o.location ?? o.venue ?? o.place;
  const place = text(isJson(where) ? where.name ?? where.title : where, 160);
  return {
    title,
    starts: starts.time ? `${starts.day}T${starts.time}` : starts.day,
    ...linksOf(o),
    ...(picture ? { picture: decodeHtmlEntities(picture) } : {}),
    ...(place ? { place } : {}),
    ...(off ? { off } : {}),
    ...(/festival/i.test(type) || "subEvent" in o ? { holds: true } : {}),
  };
}

/** From the page's own `application/json` and `application/ld+json` blocks, each as written. */
export function eventsInData(blocks: readonly string[], now: number): FoundEvent[] {
  const out: FoundEvent[] = [];
  let nodes = 0;
  const walk = (v: unknown, depth: number): void => {
    if (typeof v !== "object" || v === null || depth > 40 || nodes++ > NODES_MAX || out.length >= EVENTS_READ_MAX) return;
    const event = isJson(v) ? eventIn(v, now) : null;
    if (event) { out.push(event); return; }
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
  };
  for (const block of blocks) {
    try { walk(JSON.parse(block), 0); } catch { /* not data after all */ }
  }
  return out;
}
