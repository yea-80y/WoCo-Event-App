/**
 * A finished website handed from one person to another, photos included:
 *
 *   https://woco.eth.limo/#/creator/sites/sent/<secret>
 *
 * The design and each photo are sealed in the sender's browser under keys made from the secret,
 * which stands after the `#` and so reaches no server. Ours keeps the sealed pieces for a while
 * and can neither read them nor tell what they are.
 *
 * Whoever sent it is unknown to the one who opens it, so the design is rebuilt here from known
 * fields and rules, each time, and can only hold what the builder makes. What belongs to the
 * sender's account does not travel: the site's id, its name on WoCo, its WoCo events and its shop.
 * Nor do the ways to reach the sender (`contact`, `socials`, the address a contact form writes to):
 * the builder has no place to change the first two, and the last is the new owner's own to type.
 */
import { cleanText } from "../ai/link-text.js";
import { LAYOUT_COLOURS, type LayoutColour, type LayoutColumn, type LayoutItem, type LayoutRow, type LayoutSection } from "./layout.js";
import { isOutsideStart, OUTSIDE_EVENT_LIMITS, OUTSIDE_EVENTS_MAX, outsideHref } from "./outside-events.js";
import { pagePath, SITE_PAGES_MAX } from "./page-paths.js";
import { safeHref } from "./safe-href.js";
import { FONT_FAMILY_IDS, type GalleryImage, type NavItem, type OpeningHoursRow, type OutsideEvent, type Page, type Section, type Site, type SitePalette, type TemplateId, type ThemeTokens } from "./types.js";

export const SENT_SITE_ROUTE = "/creator/sites/sent";
/** How long a link works. The privacy policy states this period. */
export const SENT_SITE_DAYS = 30;

export const SENT_SITE_LIMITS = {
  photos: 80,
  /** One photo, as the server takes site photos. */
  photoBytes: 4 * 1024 * 1024,
  /** All the sealed pieces of one website. */
  bytes: 40 * 1024 * 1024,
  /** The design as text. */
  designChars: 1_000_000,
} as const;

/** The secret in the link, and the id its pieces are kept under. Hex: a chat app never cuts it short. */
export const SENT_SITE_SECRET_RE = /^[0-9a-f]{64}$/;
export const SENT_SITE_ID_RE = /^[0-9a-f]{32}$/;
/** Piece 0 is the design, sent last; the photos are 1 and up. */
export const isSentPiece = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= SENT_SITE_LIMITS.photos;
/** A 12-byte nonce before it and a 16-byte tag after. */
export const SEALED_EXTRA_BYTES = 28;

/** What stands for photo `n` in a design on its way. */
export const sentPhoto = (n: number): string => `photo:${n}`;

export type SentDesign = Pick<Site, "templateId" | "theme" | "nav" | "pages" | "outsideEvents">;
export interface SentSite {
  design: SentDesign;
  photos: number;
  /** Something in it could not be used and was left out. */
  partial: boolean;
}

type Read<T> = (v: unknown) => T | undefined;
type Fields<T> = { [K in keyof T]-?: Read<Exclude<T[K], undefined>> };
type Optional<T> = { [K in keyof T as undefined extends T[K] ? K : never]: T[K] };
type Required_<T> = Omit<T, keyof Optional<T>>;

const TEMPLATES: readonly TemplateId[] = ["pub-venue-v1", "nightlife-v1", "clean-modern-v1"];
const ALIGN = { spacing: ["compact", "default", "spacious"], corners: ["square", "rounded"], size: ["sm", "md", "lg"] } as const;
const LINK_MAX = 2_000;

/** Null when it is not a website at all. */
export function readSentSite(raw: unknown): SentSite | null {
  let partial = false;
  const lose = (): undefined => { partial = true; return undefined; };

  const words = (max: number, multiline = false): Read<string> => (v) => {
    if (typeof v !== "string") return undefined;
    const { text, cut } = cleanText(v.slice(0, max * 4), max, multiline);
    if (cut || v.length > max * 4) partial = true;
    return text;
  };
  const oneOf = <T extends string>(list: readonly T[]): Read<T> => (v) => list.find((x) => x === v);
  const number = (min: number, max: number): Read<number> => (v) => (typeof v === "number" && v >= min && v <= max ? v : undefined);
  const yes: Read<boolean> = (v) => (typeof v === "boolean" ? v : undefined);
  const always = <T>(value: T): Read<T> => () => value;
  /** The entries that can be used, in order. */
  const list = <T>(read: Read<T>, max: number): Read<T[]> => (v) => {
    if (!Array.isArray(v)) return undefined;
    if (v.length > max) partial = true;
    return v.slice(0, max).flatMap((x) => read(x) ?? lose() ?? []);
  };
  function build<T>(need: Fields<Required_<T>>, may: Fields<Optional<T>>): Read<T> {
    return (v) => {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
      const from = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, read] of Object.entries(need) as [string, Read<unknown>][]) {
        const value = read(from[k]);
        if (value === undefined) return undefined;
        out[k] = value;
      }
      for (const [k, read] of Object.entries(may) as [string, Read<unknown>][]) {
        if (from[k] === undefined || from[k] === null) continue;
        const value = read(from[k]);
        if (value === undefined) partial = true;
        else out[k] = value;
      }
      return out as T;
    };
  }

  // Made here: two parts under one id break the builder, and an edit finds a part by it.
  let made = 0;
  const id: Read<string> = () => `p${++made}`;

  const top = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
  const photos = top && typeof top.photos === "number" && Number.isInteger(top.photos) && top.photos >= 0 && top.photos <= SENT_SITE_LIMITS.photos ? top.photos : null;
  if (!top || top.v !== 1 || photos === null) return null;

  const photo: Read<string> = (v) => {
    const n = typeof v === "string" ? /^photo:([1-9]\d?)$/.exec(v) : null;
    return n && Number(n[1]) <= photos ? sentPhoto(Number(n[1])) : undefined;
  };
  /** A box may wait for its photo. One whose photo cannot be used waits for another. */
  const photoBox: Read<string> = (v) => photo(v) ?? (v === "" ? "" : (lose() ?? ""));
  const address: Read<string> = (v) => {
    if (v === "") return "";
    const href = typeof v === "string" && v.length <= LINK_MAX ? safeHref(v) : null;
    // https://a-name-they-know@another-site is written to be misread.
    return href && href.length <= LINK_MAX && !/^https?:\/\/[^/?#]*@/.test(href) ? href : (lose() ?? "");
  };
  const colour: Read<string> = (v) => {
    if (typeof v !== "string" || v.length > 60) return undefined;
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(v);
    if (short) return `#${short.slice(1).map((c) => c + c).join("")}`;
    return /^#[0-9a-f]{6}$/i.test(v) || /^(?:rgb|hsl)a?\([\d.,%/ ]+\)$/.test(v) ? v : undefined;
  };
  const partColour: Read<LayoutColour> = (v) =>
    LAYOUT_COLOURS.find((c) => c === v) ?? (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? (v as LayoutColour) : undefined);

  const font = oneOf(FONT_FAMILY_IDS);
  const tilt = number(-8, 8);
  const title = words(200);

  const ITEMS: { [K in LayoutItem["kind"]]: Read<Extract<LayoutItem, { kind: K }>> } = {
    heading: build({ id, kind: always("heading"), text: words(1_000), size: oneOf(["sm", "md", "lg", "xl", "huge"]) }, {
      font, weight: oneOf(["light", "normal", "bold", "black"]), colour: partColour, upper: yes, outline: yes, tight: yes, tilt,
    }),
    text: build({ id, kind: always("text"), text: words(20_000, true) }, { size: oneOf(ALIGN.size), font, colour: partColour, upper: yes }),
    image: build({ id, kind: always("image"), ref: photoBox, alt: words(300), shape: oneOf(["natural", "square", "wide", "tall", "banner", "circle"]) }, {
      corners: oneOf(ALIGN.corners), tilt,
    }),
    button: build({ id, kind: always("button"), label: words(200), href: address }, {
      look: oneOf(["solid", "outline", "underline"]), shape: oneOf(["square", "rounded", "pill"]), size: oneOf(ALIGN.size),
      shadow: oneOf(["none", "soft", "hard"]), font, colour: partColour, upper: yes, wide: yes, tilt,
    }),
    line: build({ id, kind: always("line") }, { colour: partColour, thick: number(0, 40) }),
    ticker: build({ id, kind: always("ticker"), words: list(words(200), 60) }, {
      between: oneOf(["arrow", "dot", "star", "slash", "none"]), size: oneOf(["md", "lg", "xl"]), font, colour: partColour, accent: partColour, upper: yes,
    }),
    space: build({ id, kind: always("space"), size: oneOf(ALIGN.size) }, {}),
  };
  const item: Read<LayoutItem> = (v) => {
    const kind = (v as { kind?: unknown } | null)?.kind;
    return typeof kind === "string" && Object.hasOwn(ITEMS, kind) ? ITEMS[kind as LayoutItem["kind"]](v) : undefined;
  };
  const gap = oneOf(["none", "sm", "md", "lg"]);
  const column = build<LayoutColumn>({ id, width: number(1, 12), items: list(item, 100) }, {
    align: oneOf(["left", "center", "right"]), valign: oneOf(["top", "middle", "bottom"]), bg: partColour, bgImageRef: photo,
    pad: gap, border: yes, corners: oneOf(ALIGN.corners),
  });
  const row = build<LayoutRow>({ id, columns: list(column, 12) }, { gap });
  const spacing = oneOf(ALIGN.spacing);

  // No `productGrid`: a shop belongs to the sender's account.
  const SECTIONS: { [K in Exclude<Section["type"], "productGrid">]: Read<Extract<Section, { type: K }>> } = {
    hero: build({ id, type: always("hero"), heading: words(1_000) }, { spacing, subheading: words(2_000, true), ctaLabel: words(200), ctaHref: address, bgImageRef: photo as Read<never> }),
    richText: build({ id, type: always("richText"), markdown: words(50_000, true) }, { spacing }),
    gallery: build({ id, type: always("gallery"), images: list(build<GalleryImage>({ ref: photo as Read<never>, alt: words(300) }, {}), 200) }, { spacing, title }),
    image: build({ id, type: always("image"), ref: photoBox as Read<never>, alt: words(300), layout: oneOf(["full", "contained"]) }, { spacing, caption: words(1_000) }),
    eventsGrid: build({ id, type: always("eventsGrid"), mode: oneOf(["upcoming", "all", "featured"]) }, { spacing, title, max: number(1, 1_000), sortMode: oneOf(["date", "manual"]) }),
    featuredEvent: build({ id, type: always("featuredEvent"), eventId: always("") }, { spacing, title }),
    openingHours: build({ id, type: always("openingHours"), rows: list(build<OpeningHoursRow>({ day: words(200), hours: words(200) }, {}), 60) }, { spacing, title }),
    map: build({ id, type: always("map"), lat: number(-90, 90), lng: number(-180, 180) }, { spacing, title, zoom: number(1, 20), label: words(500) }),
    contactForm: build({ id, type: always("contactForm"), emailTo: always("") }, { spacing, title }),
    embed: build({ id, type: always("embed"), html: words(5_000, true) }, { spacing, title }),
    layout: build<LayoutSection>({ id, type: always("layout"), rows: list(row, 100) }, {
      spacing, bg: partColour, bgImageRef: photo, shade: number(0, 100), width: oneOf(["narrow", "normal", "wide", "full"]), height: oneOf(["auto", "tall", "screen"]),
    }),
  };
  const section: Read<Section> = (v) => {
    const type = (v as { type?: unknown } | null)?.type;
    return typeof type === "string" && Object.hasOwn(SECTIONS, type) ? SECTIONS[type as keyof typeof SECTIONS](v) : undefined;
  };

  const slugs = new Set<string>();
  const slug: Read<string> = (v) => {
    if (typeof v !== "string" || !v.startsWith("/") || (pagePath(v) === null && !/^\/[\w~.%-]{1,120}$/.test(v)) || slugs.has(v)) return undefined;
    slugs.add(v);
    return v;
  };
  const page = build<Page>({ slug, title: words(200), sections: list(section, 100) }, { metaDescription: words(500) });
  const logoSize = oneOf(["sm", "md", "lg", "xl"]);
  const theme = build<ThemeTokens>({
    brandName: words(200),
    palette: build<SitePalette>({ bg: colour, text: colour, muted: colour, accent: colour, accentHover: colour, border: colour, cardBg: colour }, {}),
    fontFamily: font,
    radius: oneOf(ALIGN.size),
  }, {
    logoSwarmRef: photo as Read<never>, siteDescription: words(500), headingFont: font,
    navStyle: oneOf(["topbar", "center-logo", "overlay-drawer"]), introAnimation: yes, logoSize, introLogoSize: logoSize,
  })(top.theme);
  const pages = list(page, SITE_PAGES_MAX)(top.pages);
  if (!theme || !pages || !pages.some((p) => p.slug === "/")) return null;

  const outside = list(build<OutsideEvent>({
    title: words(OUTSIDE_EVENT_LIMITS.title),
    starts: (v) => (isOutsideStart(v) ? v : undefined),
    href: (v) => outsideHref(v)?.href,
  }, {
    place: words(OUTSIDE_EVENT_LIMITS.place),
    imageRef: photo,
    // Only puts the lists in order, and is checked again wherever it is read.
    at: (v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT[\d:.]{12}Z$/.test(v) ? v : undefined),
  }), OUTSIDE_EVENTS_MAX)(top.outsideEvents ?? []) ?? [];

  const nav = (list(build<NavItem>({ label: words(200), pageSlug: words(200) }, {}), 200)(top.nav) ?? []).filter((n) => slugs.has(n.pageSlug) || !!lose());

  return {
    design: {
      templateId: oneOf(TEMPLATES)(top.templateId) ?? "clean-modern-v1",
      theme, nav, pages,
      ...(outside.length > 0 ? { outsideEvents: outside } : {}),
    },
    photos,
    partial,
  };
}
