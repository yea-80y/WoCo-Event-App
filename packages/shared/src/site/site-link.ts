/**
 * A website written into a link, for a person's own AI to design and the person to check:
 *
 *   https://woco.eth.limo/#/creator/sites/new?name=...&colours=...&page=/~Home&block=tall&heading=huge~...
 *
 * Fields are read in the order they stand, like the page itself: a page, its blocks, and what
 * is in them. This is the ONE description of what such a link may say: the builder reads it,
 * and `ai/instructions.ts` writes the text an AI reads from it. Whoever wrote the link is
 * unknown, so a design is rebuilt here from known names and rules and can only hold what the
 * hand builder makes: no code, no HTML, no pictures and no embeds. There is no field for an
 * email address or a place on a map either: where a visitor's message goes is the person's own
 * to type. What cannot be used is left out and reported, never guessed.
 */
import { cleanText, named, partsNotRead } from "../ai/link-text.js";
import { contrast, mix } from "./colour.js";
import type { LayoutButton, LayoutColour, LayoutColumn, LayoutImage, LayoutHeading, LayoutItem, LayoutSection } from "./layout.js";
import { isOutsideStart, OUTSIDE_EVENT_LIMITS, OUTSIDE_EVENTS_MAX, outsideHref } from "./outside-events.js";
import { newPageSlug, pagePath } from "./page-paths.js";
import { safeHref } from "./safe-href.js";
import { FONT_FAMILY_IDS, type FontFamilyId, type NavItem, type OutsideEvent, type Page, type RadiusScale, type SitePalette, type ThemeTokens } from "./types.js";

/** The route a website link opens; its fields follow the `?`. After the `#`, so no server sees them. */
export const SITE_LINK_ROUTE = "/creator/sites/new";

/** Checked before anything is read. A four-page site is under 3,000; other scripts encode to 9 characters a letter. */
export const MAX_SITE_LINK_CHARS = 40_000;

export const SITE_LINK_LIMITS = {
  /** Fields in all, whatever they are: it bounds what one link can make the builder draw. */
  parts: 400,
  /** Words about one block's look. */
  look: 8,
  pages: 10,
  columns: 6,
  name: 60,
  about: 170,
  pageTitle: 40,
  heading: 160,
  text: 2_000,
  photo: 160,
  button: 40,
  address: 500,
  tickerWords: 12,
  tickerWord: 40,
  hours: 14,
  hoursPart: 60,
  title: 90,
} as const;

/** Said once each, about the whole site. */
export const SITE_LINK_LOOK = ["name", "about", "colours", "fonts", "corners", "opening"] as const;
/** In the order they appear on the page. */
export const SITE_LINK_FLOW = [
  "page", "block", "row", "col", "heading", "text", "photo", "button", "ticker", "events", "gallery", "hours", "contact", "listing",
] as const;
type LookField = (typeof SITE_LINK_LOOK)[number];
type FlowField = (typeof SITE_LINK_FLOW)[number];

export const SITE_LINK_COLOURS = ["background", "text", "quiet text", "accent", "lines", "cards"] as const;
export const SITE_LINK_CORNERS = { square: "sm", soft: "md", round: "lg" } as const satisfies Record<string, RadiusScale>;
/** How the site opens: the logo (the name until there is one) parts down the middle. */
export const SITE_LINK_OPENINGS = ["split"] as const;
export const SITE_LINK_BLOCK = {
  background: ["page", "cards", "accent", "inverse"],
  height: ["tall", "screen"],
  width: ["narrow", "wide", "full"],
} as const;
export const SITE_LINK_HEADINGS = ["sm", "md", "lg", "xl", "huge"] as const satisfies readonly LayoutHeading["size"][];
export const SITE_LINK_PHOTOS = ["wide", "square", "tall", "banner", "circle"] as const satisfies readonly LayoutImage["shape"][];

/** Fonts by the name an AI knows them under; two are filed under other ids. */
export const SITE_LINK_FONTS: Readonly<Record<string, FontFamilyId>> = Object.fromEntries(
  FONT_FAMILY_IDS.filter((id) => id !== "system").map((id) => [id === "serif" ? "georgia" : id === "display" ? "playfair-display" : id, id]),
);

export interface PreparedSite {
  theme: ThemeTokens;
  nav: NavItem[];
  /** Without the moment each begins: that is worked out where the design is opened. */
  outsideEvents?: OutsideEvent[];
  pages: Page[];
  /** What the link said that could not be used, in words for the organiser. */
  unread: string[];
}

export type SiteLinkReading = { site: PreparedSite } | { refused: string };

const isLook = (name: string): name is LookField => (SITE_LINK_LOOK as readonly string[]).includes(name);
const isFlow = (name: string): name is FlowField => (SITE_LINK_FLOW as readonly string[]).includes(name);
/** American spelling is what most AIs write. */
const fieldName = (name: string): string => (name === "colors" ? "colours" : name);

const oneOf = <T extends string>(list: readonly T[], word: string): T | undefined => list.find((w) => w === word);
/** "first~the rest": the first part is ours, the rest may hold a `~` of its own. */
function split(raw: string): [string, string] {
  const at = raw.indexOf("~");
  return at < 0 ? [raw, ""] : [raw.slice(0, at), raw.slice(at + 1)];
}

const READABLE = 4.5;
const DARK = "#0b0b09";
const LIGHT = "#ffffff";
const HEX = /^#?([0-9a-f]{6})$/i;
const hexIn = (raw: string | undefined): string | undefined => {
  const m = HEX.exec((raw ?? "").trim());
  return m ? `#${m[1]!.toLowerCase()}` : undefined;
};
/** Dark or light lettering, whichever reads better. Pure black only on the mid tones where nothing softer does. */
function inkOn(behind: string): string {
  const better = (a: string, b: string) => (contrast(b, behind) > contrast(a, behind) ? b : a);
  const soft = better(DARK, LIGHT);
  return contrast(soft, behind) >= READABLE ? soft : better("#000000", LIGHT);
}

type Say = (note: string, weight?: 0 | 1 | 2) => void;

/** Words must read on what is behind them, whatever colours were asked for. */
function readPalette(raw: string | undefined, say: Say): SitePalette {
  const given = raw === undefined ? [] : raw.split("~", SITE_LINK_COLOURS.length).map(hexIn);
  const [bgGiven, textGiven, mutedGiven, accentGiven, borderGiven, cardGiven] = given;
  if (raw !== undefined && SITE_LINK_COLOURS.some((_, i) => !given[i])) say("Some of the colours could not be read, so WoCo picked ones to go with the rest.");
  if (raw !== undefined && raw.split("~", SITE_LINK_COLOURS.length + 1).length > SITE_LINK_COLOURS.length) say(`Only the first ${SITE_LINK_COLOURS.length} colours were read.`);

  const bg = bgGiven ?? (textGiven ? inkOn(textGiven) : LIGHT);
  const text = textGiven && contrast(textGiven, bg) >= READABLE ? textGiven : inkOn(bg);
  let cardBg = cardGiven ?? mix(bg, text, 0.05);
  if (contrast(text, cardBg) < READABLE) cardBg = mix(bg, text, 0.05);
  if (contrast(text, cardBg) < READABLE) cardBg = bg;
  let muted = mutedGiven ?? mix(text, bg, 0.35);
  for (let step = 0; step < 10 && Math.min(contrast(muted, bg), contrast(muted, cardBg)) < READABLE; step++) muted = mix(muted, text, 0.25);
  if (Math.min(contrast(muted, bg), contrast(muted, cardBg)) < READABLE) muted = text;
  // An accent close to the background would hide every button filled with it.
  const accent = accentGiven && contrast(accentGiven, bg) >= 1.5 ? accentGiven : text;
  if ([[textGiven, text], [cardGiven, cardBg], [mutedGiven, muted], [accentGiven, accent]].some(([asked, used]) => asked && asked !== used)) {
    say("Some of the colours were hard to read together, so WoCo adjusted them.");
  }
  return {
    bg, text, muted, accent, cardBg,
    accentHover: mix(accent, contrast(accent, DARK) < 2 ? LIGHT : DARK, 0.15),
    border: borderGiven ?? mix(bg, text, 0.15),
  };
}

function readFont(raw: string, say: Say): FontFamilyId | undefined {
  const name = cleanText(raw, 40).text.toLowerCase().replace(/[ _]+/g, "-");
  if (!name) return undefined;
  const names = Object.keys(SITE_LINK_FONTS);
  // "Archivo Black" and "DM Serif" name a family we have.
  const found = names.find((n) => n === name) ?? names.find((n) => name.startsWith(`${n}-`) || n.startsWith(`${name}-`));
  if (!found) say(`WoCo does not have the font ${named(name)}, so another is used.`);
  return found ? SITE_LINK_FONTS[found] : undefined;
}

/** Reads the part of a website link after its `?`. */
export function readSiteLink(query: string): SiteLinkReading {
  if (query.length > MAX_SITE_LINK_CHARS) {
    return { refused: "This link is too long to read. Ask for fewer pages or shorter text, then open the new link." };
  }
  const L = SITE_LINK_LIMITS;
  const params = new URLSearchParams(query);
  /** What was lost, heaviest first: whole pages, then words, then looks. A long list is cut from its end. */
  const lost: [Set<string>, Set<string>, Set<string>] = [new Set(), new Set(), new Set()];
  const say: Say = (note, weight = 2) => { lost[weight].add(note); };
  const words = (raw: string, max: number, multiline = false): string => {
    const { text, cut } = cleanText(raw, max, multiline);
    if (cut) say(`Too long, so its end has been left off: ${named(`${cleanText(text, 30).text}...`)}`, 1);
    return text;
  };

  const look = new Map<LookField, string>();
  const twice = new Set<string>();
  const flow: [FlowField, string][] = [];
  for (const [written, value] of params) {
    const name = fieldName(written);
    if (isFlow(name)) flow.push([name, value]);
    else if (isLook(name)) look.has(name) ? twice.add(name) : look.set(name, value);
  }

  // Counted, not random: the same link always gives the same design.
  let made = 0;
  const id = () => `p${++made}`;

  const palette = readPalette(look.get("colours"), say);
  const behindOf = (bg: LayoutColour | undefined): string =>
    bg === undefined ? palette.bg : bg === "card" ? palette.cardBg : bg === "accent" ? palette.accent : bg === "text" ? palette.text : bg;

  const pages: Page[] = [];
  /** What the link calls a page -> the address it has. */
  const addressOf = new Map<string, string>();
  const buttons: { item: LayoutButton; to: string }[] = [];
  const listings: OutsideEvent[] = [];
  let page: Page | null = null;
  let pagesFull = false;
  let block: LayoutSection | null = null;
  let column: LayoutColumn | null = null;
  let centred = false;
  let before: FlowField | null = null;

  const pageKey = (raw: string): string => `/${raw.trim().toLowerCase().replace(/^#/, "").replace(/^\/+/, "").replace(/\/$/, "")}`;

  const startPage = (raw: string) => {
    const [first, rest] = raw.includes("~") ? split(raw) : raw.trim().startsWith("/") ? [raw, ""] : ["", raw];
    block = column = null;
    if (pages.length >= L.pages) {
      pagesFull = true;
      page = null;
      say(`Only the first ${L.pages} pages were read.`, 0);
      return;
    }
    const fromAddress = first.replace(/[#/]/g, "").replace(/[-_]+/g, " ").trim();
    const home = pages.length === 0;
    const title = words(rest, L.pageTitle) || words(fromAddress && fromAddress[0]!.toUpperCase() + fromAddress.slice(1), L.pageTitle) || (home ? "Home" : "Page");
    const key = pageKey(first || newPageSlug(title, []));
    const taken = pages.map((p) => p.slug);
    const slug = home ? "/" : pagePath(key) && !taken.includes(key) ? key : newPageSlug(title, taken);
    if (home) addressOf.set("/", "/");
    if (!addressOf.has(key)) addressOf.set(key, slug);
    page = { slug, title, sections: [] };
    pages.push(page);
  };
  const onPage = (): Page | null => {
    if (!page && !pagesFull) startPage("/~Home");
    return page;
  };

  const startBlock = (raw: string) => {
    const on = onPage();
    if (!on) return;
    const fresh: LayoutSection = { id: id(), type: "layout", rows: [] };
    centred = false;
    const wear = (word: string): boolean => {
      const height = oneOf(SITE_LINK_BLOCK.height, word);
      const width = oneOf(SITE_LINK_BLOCK.width, word);
      if (height) fresh.height = height;
      else if (width) fresh.width = width;
      else if (word === "cards") fresh.bg = "card";
      else if (word === "accent") fresh.bg = "accent";
      else if (word === "inverse") fresh.bg = "text";
      else if (hexIn(word)) fresh.bg = hexIn(word) as LayoutColour;
      else if (word === "center" || word === "centre") centred = true;
      else return ["", "page", "normal", "left"].includes(word);
      return true;
    };
    const asked = raw.split("~", L.look + 1);
    if (asked.length > L.look) say(`Only the first ${L.look} words about a block's look were read.`);
    for (const part of asked.slice(0, L.look).map((w) => w.trim().toLowerCase())) {
      // Assistants also write "accent center" for "accent~center"; no look has a space in it.
      const strange = part.split(/\s/).filter((word) => !wear(word));
      if (strange.length > 0) say(`The look ${named(cleanText(strange.join(" "), 30).text)} is not one WoCo has.`);
    }
    on.sections.push(fresh);
    block = fresh;
    column = null;
  };

  const startRow = (widths: number[]) => {
    if (!block) startBlock("");
    if (!block) return;
    const columns = widths.map((width): LayoutColumn => ({ id: id(), width, ...(centred ? { align: "center" as const } : {}), items: [] }));
    block.rows.push({ id: id(), columns });
    column = columns[0]!;
  };
  const nextColumn = () => {
    const columns = block?.rows.at(-1)?.columns;
    if (!columns || !column) return startRow([12]);
    const next = columns[columns.indexOf(column) + 1];
    if (next) column = next;
    else if (columns.length < L.columns) {
      column = { ...column, id: id(), items: [] };
      columns.push(column);
    } else say(`Only ${L.columns} columns fit side by side, so what was in the others is in the last one.`, 1);
  };
  const put = (item: LayoutItem) => {
    if (!column) startRow([12]);
    column?.items.push(item);
  };
  /** A block of its own kind, the whole width of the page. */
  const own = (section: Page["sections"][number]) => {
    onPage()?.sections.push(section);
    block = column = null;
  };

  if (flow.length > L.parts) say(`Only the first ${L.parts} parts of the design were read.`, 0);
  for (const [field, raw] of flow.slice(0, L.parts)) {
    switch (field) {
      case "page": startPage(raw); break;
      case "block": startBlock(raw); break;
      case "row": {
        const widths = raw.split(/[^0-9]+/, 20).filter(Boolean).slice(0, L.columns).map((w) => Math.min(12, Math.max(1, Number(w))));
        startRow(widths.length ? widths : [12]);
        break;
      }
      case "col": nextColumn(); break;
      case "heading": {
        const [first, rest] = split(raw);
        const size = oneOf(SITE_LINK_HEADINGS, first.trim().toLowerCase());
        const text = words(size ? rest : raw, L.heading);
        if (text) put({ id: id(), kind: "heading", text, size: size ?? "lg" });
        break;
      }
      case "text": {
        const text = words(raw, L.text, true);
        if (text) put({ id: id(), kind: "text", text });
        break;
      }
      case "photo": {
        const [first, rest] = split(raw);
        const shape = oneOf(SITE_LINK_PHOTOS, first.trim().toLowerCase());
        put({ id: id(), kind: "image", ref: "", alt: words(shape ? rest : raw, L.photo), shape: shape ?? "wide" });
        break;
      }
      case "button": {
        const [label, to] = split(raw);
        const text = words(label, L.button);
        if (!text) {
          if (to.trim()) say(`A button to ${named(cleanText(to, 30).text)} had no words on it, so it was left out.`, 1);
          break;
        }
        const item: LayoutButton = { id: id(), kind: "button", label: text, href: "" };
        // The second of two buttons is the quieter one.
        if ((column as LayoutColumn | null)?.items.at(-1)?.kind === "button") item.look = "outline";
        put(item);
        buttons.push({ item, to });
        break;
      }
      case "ticker": {
        const list = raw.split("~", L.tickerWords + 1).map((w) => words(w, L.tickerWord)).filter(Boolean);
        if (list.length > L.tickerWords) say(`Only the first ${L.tickerWords} moving words were read.`, 1);
        if (list.length) put({ id: id(), kind: "ticker", words: list.slice(0, L.tickerWords) });
        break;
      }
      case "events": {
        const title = words(raw, L.title);
        own({ id: id(), type: "eventsGrid", mode: "upcoming", ...(title ? { title } : {}) });
        break;
      }
      case "gallery": {
        const title = words(raw, L.title);
        own({ id: id(), type: "gallery", images: [], ...(title ? { title } : {}) });
        break;
      }
      // Of the whole site, not of the place it stands: every events list shows them.
      case "listing": {
        const [first, when, ...rest] = raw.split("~") as [string, ...string[]];
        const starts = when?.trim().replace(/^(.{16}):\d\d$/, "$1");
        // The place may be left out. The address runs to the end: a `~` can be part of one.
        const from = rest.slice(0, 2).findIndex((w) => /^\s*https?:/i.test(w));
        const place = from === 1 ? rest[0] : "";
        const title = words(first, OUTSIDE_EVENT_LIMITS.title);
        const to = from < 0 ? "" : rest.slice(from).join("~").trim();
        // With a blank or a second address in it, something else of the event was written into it.
        const href = /\s|~https?:/i.test(to) ? undefined : outsideHref(to)?.href;
        if (!title || !starts || !isOutsideStart(starts) || !href) {
          say(`The event ${named(cleanText(first, 30).text)} sold on another site had no name, date or https address WoCo could use, so it was left out.`, 1);
        } else if (listings.some((e) => e.title === title && e.starts === starts && e.href === href)) {
          // Assistants write the whole list again under each page that shows it.
        } else if (listings.length >= OUTSIDE_EVENTS_MAX) {
          say(`Only the first ${OUTSIDE_EVENTS_MAX} events sold on other sites were read.`, 1);
        } else {
          const at = words(place ?? "", OUTSIDE_EVENT_LIMITS.place);
          listings.push({ title, starts, ...(at ? { place: at } : {}), href });
        }
        break;
      }
      case "contact": {
        const title = words(raw, L.title);
        own({ id: id(), type: "contactForm", emailTo: "", ...(title ? { title } : {}) });
        break;
      }
      case "hours": {
        const [day, hours] = split(raw).map((w) => words(w, L.hoursPart)) as [string, string];
        if (!day && !hours) break;
        const last = onPage()?.sections.at(-1);
        if (before !== "hours" || last?.type !== "openingHours") own({ id: id(), type: "openingHours", rows: [{ day, hours }] });
        else if (last.rows.length < L.hours) last.rows.push({ day, hours });
        else say(`Only the first ${L.hours} lines of opening hours were read.`, 1);
        break;
      }
    }
    before = field;
  }

  for (const p of pages) {
    for (const s of p.sections) {
      if (s.type !== "layout") continue;
      s.rows = s.rows.map((r) => ({ ...r, columns: r.columns.filter((c) => c.items.length > 0) })).filter((r) => r.columns.length > 0);
      dress(s, behindOf(s.bg), palette);
    }
    p.sections = p.sections.filter((s) => s.type !== "layout" || s.rows.length > 0);
    if (p.sections.length === 0 && p.slug !== "/") say(`The page ${named(p.title)} had nothing on it, so it was left out.`, 1);
  }
  const kept = pages.filter((p) => p.sections.length > 0 || p.slug === "/");
  if (kept.every((p) => p.sections.length === 0)) return { refused: "There is no website design in this link." };

  /** In-site first: "/contact", "#/contact" and "contact" are all the page the link made. */
  const addressFor = (raw: string): string => {
    const to = raw.trim();
    if (!to || to.length > L.address) return "";
    const here = addressOf.get(pageKey(to));
    if (here) return kept.some((p) => p.slug === here) ? `#${here}` : "";
    if (/^[#/]/.test(to)) return "";
    // "example.com" means the website.
    const found = safeHref(to) ?? (/^[\w-]+(\.[\w-]+)+([/?]|$)/.test(to) ? safeHref(`https://${to}`) : null);
    // Written out in full an address can be many times longer than it was given.
    return found && found.length <= L.address ? found : "";
  };
  for (const { item, to } of buttons) {
    item.href = addressFor(to);
    if (!item.href) say(`The button ${named(item.label)} pointed at a page or address that could not be used.`, 1);
  }

  if (listings.length > 0 && !kept.some((p) => p.sections.some((s) => s.type === "eventsGrid"))) {
    say("The link had events sold on other sites, and no page shows a list of events.", 0);
  }

  const [headings, reading] = split(look.get("fonts") ?? "").map((f) => readFont(f, say));
  const fontFamily = reading ?? "inter";
  const corners = (look.get("corners") ?? "").trim().toLowerCase();
  const radius = Object.hasOwn(SITE_LINK_CORNERS, corners) ? SITE_LINK_CORNERS[corners as keyof typeof SITE_LINK_CORNERS] : null;
  if (corners && !radius) say(`WoCo does not have the corners ${named(cleanText(corners, 30).text)}, so they are soft.`);
  const opening = (look.get("opening") ?? "").trim().toLowerCase();
  const splits = opening === SITE_LINK_OPENINGS[0];
  if (opening && !splits && opening !== "none") say(`WoCo does not have the opening ${named(cleanText(opening, 30).text)}, so the site opens without one.`);
  const siteDescription = words(look.get("about") ?? "", L.about);
  const other = partsNotRead(params, (k) => isLook(fieldName(k)) || isFlow(k));
  if (other) say(other, 1);
  if (twice.size > 0) say(`Given more than once, so only the first was used: ${[...twice].join(", ")}.`, 1);
  const brandName = words(look.get("name") ?? "", L.name);
  const unread = lost.flatMap((notes) => [...notes]);

  return {
    site: {
      theme: {
        brandName,
        ...(siteDescription ? { siteDescription } : {}),
        palette,
        fontFamily,
        ...(headings && headings !== fontFamily ? { headingFont: headings } : {}),
        radius: radius ?? "md",
        // The opening is drawn only with the logo in the middle of the menu.
        ...(splits ? { navStyle: "center-logo" as const, introAnimation: true } : { navStyle: "topbar" as const }),
      },
      nav: kept.map((p) => ({ label: p.title, pageSlug: p.slug })),
      pages: kept,
      ...(listings.length > 0 ? { outsideEvents: listings } : {}),
      unread: unread.length > 12 ? [...unread.slice(0, 12), "Some smaller things could not be used either."] : unread,
    },
  };
}

/** Lettering and buttons that show up on the block's own background; words level with a photo beside them. */
function dress(block: LayoutSection, behind: string, palette: SitePalette): void {
  const ink: LayoutColour | undefined =
    contrast(palette.text, behind) >= READABLE ? undefined
    : contrast(palette.bg, behind) >= READABLE ? "bg"
    : (inkOn(behind) as LayoutColour);
  const accentShows = contrast(palette.accent, behind) >= 1.5;
  for (const { columns } of block.rows) {
    const besidePhoto = columns.length > 1 && columns.some((c) => c.items.some((i) => i.kind === "image"));
    for (const column of columns) {
      if (besidePhoto) column.valign = "middle";
      for (const item of column.items) {
        if (item.kind === "heading" || item.kind === "text") {
          if (ink) item.colour = ink;
        } else if (item.kind === "ticker") {
          if (ink) item.colour = ink;
          if (!accentShows) item.accent = ink ?? "text";
        } else if (item.kind === "button" && (item.look === "outline" || !accentShows)) {
          item.colour = ink ?? "text";
        }
      }
    }
  }
}
