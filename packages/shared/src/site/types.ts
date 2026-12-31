import type { Hex64, Hex0x } from "../types.js";
import type { EventPageShown } from "./event-page-details.js";
import type { LayoutSection } from "./layout.js";

// ---------------------------------------------------------------------------
// Site schema — shared between builder UI, server, and deployed site runtime
// ---------------------------------------------------------------------------
//
// A `Site` describes a multi-page website built from templates. The builder UI
// is a typed form over this schema; the deployed site is a Vite bundle of
// Svelte components that read this JSON at runtime. Adding a new template =
// new `templateId` preset (defaults for theme + pages). Adding a new section
// kind = new variant in the `Section` discriminated union.
//
// Persistence:
//   woco/site/config/{siteId}     → Site JSON (this type)
//   woco/site/{siteId}/events     → SiteEventsIndex (event ordering)

/** Bump when making breaking changes to the schema; renderer branches on it. */
export const SITE_SCHEMA_VERSION = 1 as const;
export type SiteSchemaVersion = typeof SITE_SCHEMA_VERSION;

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

/** Registered template presets. Each preset seeds default theme/pages/nav. */
export type TemplateId = "pub-venue-v1" | "nightlife-v1" | "clean-modern-v1";

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

/**
 * Fonts a site may use, by name. Their files and stacks are the web app's
 * (`lib/components/site/layout/fonts.ts`); a visitor downloads only those a page uses.
 */
export const FONT_FAMILY_IDS = [
  "system", "serif", "display", "inter", "work-sans", "outfit", "space-grotesk", "archivo", "syne",
  "unbounded", "oswald", "barlow-condensed", "bebas-neue", "anton", "bungee", "space-mono",
  "abril-fatface", "dm-serif-display", "fraunces", "cormorant-garamond", "lora", "caveat",
] as const;
export type FontFamilyId = (typeof FONT_FAMILY_IDS)[number];

/** Logo size scale — controls height in the site nav bar and intro animation. */
export type LogoSize = "sm" | "md" | "lg" | "xl";

/**
 * Navigation layout style for the deployed site.
 * - topbar: logo left, links right, hamburger on mobile (classic)
 * - center-logo: logo centered, hamburger opens a full-screen overlay menu; supports logo-split intro animation
 * - overlay-drawer: hamburger-only header on all screen sizes, opens a full-screen menu
 */
export type NavStyleId = "topbar" | "center-logo" | "overlay-drawer";

/** Border-radius scale used across cards/buttons. */
export type RadiusScale = "sm" | "md" | "lg";

/** Color palette. All values are CSS color strings (hex, rgb, hsl). */
export interface SitePalette {
  bg: string;
  text: string;
  muted: string;
  accent: string;
  accentHover: string;
  border: string;
  cardBg: string;
}

export interface ThemeTokens {
  brandName: string;
  /** Swarm reference for uploaded logo image. Site fetches from gateway at runtime. */
  logoSwarmRef?: Hex64;
  /** Short site description for SEO meta tags and social sharing cards (120–160 chars). */
  siteDescription?: string;
  palette: SitePalette;
  fontFamily: FontFamilyId;
  /** Headings, where they differ from `fontFamily`. */
  headingFont?: FontFamilyId;
  radius: RadiusScale;
  /** Navigation layout. Defaults to "topbar" if absent (backwards compatible). */
  navStyle?: NavStyleId;
  /**
   * Logo-split curtain intro animation. Only applies when navStyle === "center-logo".
   * Defaults to true for nightlife-v1, false otherwise.
   */
  introAnimation?: boolean;
  /**
   * Logo height in the site nav bar. Defaults to "md" if absent.
   */
  logoSize?: LogoSize;
  /**
   * Logo height in the intro curtain animation (center-logo nav only).
   * Independent from logoSize so the animation logo can be much larger.
   * Defaults to "lg" if absent.
   */
  introLogoSize?: LogoSize;
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

export interface NavItem {
  label: string;
  /** Page slug to link to (must match a `Page.slug` in the same site). */
  pageSlug: string;
}

// ---------------------------------------------------------------------------
// Sections — discriminated union keyed on `type`
// ---------------------------------------------------------------------------

/** Source for an `eventsGrid` section. */
export type EventsGridMode = "upcoming" | "all" | "featured";

export interface OpeningHoursRow {
  /** Day label, e.g. "Mon", "Mon–Fri", "Bank Holidays". Free-form. */
  day: string;
  /** Hours label, e.g. "12:00 – 23:00", "Closed". Free-form. */
  hours: string;
}

export interface GalleryImage {
  ref: Hex64;
  alt: string;
}

/** Vertical breathing room above a section. Creator-controlled. */
export type SectionSpacing = 'compact' | 'default' | 'spacious';

interface SectionBase {
  /** Stable id (ulid) — survives reorders, used as Svelte `{#each}` key. */
  id: string;
  /**
   * Vertical spacing scale for this section. Controls padding-top/bottom via
   * CSS variables injected by SectionRenderer. Defaults to 'default'.
   */
  spacing?: SectionSpacing;
}

export interface HeroSection extends SectionBase {
  type: "hero";
  heading: string;
  subheading?: string;
  ctaLabel?: string;
  /** Internal page slug (`#/whats-on`) or external URL. */
  ctaHref?: string;
  bgImageRef?: Hex64;
}

export interface RichTextSection extends SectionBase {
  type: "richText";
  /** Markdown source. Rendered with a small markdown lib at runtime. */
  markdown: string;
}

export interface GallerySection extends SectionBase {
  type: "gallery";
  /** Optional heading shown above the grid. */
  title?: string;
  images: GalleryImage[];
}

export interface EventsGridSection extends SectionBase {
  type: "eventsGrid";
  /** Optional heading shown above the grid, e.g. "What's On" or "Upcoming Events". */
  title?: string;
  mode: EventsGridMode;
  /** Cap on cards rendered. Omit for unlimited. */
  max?: number;
  /** "date" (default) sorts by startDate ASC; "manual" preserves index order. */
  sortMode?: "date" | "manual";
}

export interface FeaturedEventSection extends SectionBase {
  type: "featuredEvent";
  /** Optional heading shown above the featured card. */
  title?: string;
  /** Event id from this site's `SiteEventsIndex`. */
  eventId: string;
}

export interface OpeningHoursSection extends SectionBase {
  type: "openingHours";
  /** Section heading. Defaults to "Opening Hours" if omitted. */
  title?: string;
  rows: OpeningHoursRow[];
}

export interface MapSection extends SectionBase {
  type: "map";
  /** Optional section heading above the map, e.g. "Find Us". */
  title?: string;
  lat: number;
  lng: number;
  /** Default zoom (1–20). */
  zoom?: number;
  /** Pin label / venue name shown on the map and as address text. */
  label?: string;
}

export interface ContactFormSection extends SectionBase {
  type: "contactForm";
  /** Section heading. Defaults to "Send us a message" if omitted. */
  title?: string;
  /**
   * Where submissions are delivered: one plain address. The server forwards only while the site's owner is a
   * Stripe-verified organiser, and never confirms that the address's holder asked for the mail (a follow-up).
   */
  emailTo: string;
}

export interface EmbedSection extends SectionBase {
  type: "embed";
  /** Optional heading shown above the embed. */
  title?: string;
  /**
   * A share link, or a pasted embed snippet to pull one out of. NOT rendered:
   * the runtime extracts a URL, checks it against an exact-host provider
   * allowlist and rebuilds the embed itself (#212). Anything that does not
   * resolve renders nothing. Field name kept for compatibility with sites
   * published before the allowlist.
   */
  html: string;
}

export interface ProductGridSection extends SectionBase {
  type: "productGrid";
  /** Optional heading shown above the grid. */
  title?: string;
  /** Shop id whose product catalog to render. */
  shopId: string;
  /** Cap on cards rendered. Omit for unlimited. */
  max?: number;
  /** Filter to a specific category id; omit = all active products. */
  categoryId?: string;
}

export interface ImageSection extends SectionBase {
  type: "image";
  /** Swarm bytes ref (64-char hex). Empty string = no image yet. */
  ref: Hex64 | "";
  alt: string;
  caption?: string;
  /** full = edge-to-edge within section; contained = centred with max-width. */
  layout: "full" | "contained";
}

export type Section =
  | HeroSection
  | RichTextSection
  | GallerySection
  | ImageSection
  | EventsGridSection
  | FeaturedEventSection
  | OpeningHoursSection
  | MapSection
  | ContactFormSection
  | EmbedSection
  | ProductGridSection
  | LayoutSection;

export type SectionType = Section["type"];

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

export interface Page {
  /** Path under the site root. Home is "/". Must be unique within a Site. */
  slug: string;
  /** <title> tag + nav label fallback. */
  title: string;
  /** Optional <meta name="description"> for this page. */
  metaDescription?: string;
  sections: Section[];
}

// ---------------------------------------------------------------------------
// Site (top-level)
// ---------------------------------------------------------------------------

export interface SiteContact {
  email?: string;
  phone?: string;
  /** Free-form postal address (multi-line ok). */
  address?: string;
  lat?: number;
  lng?: number;
  /** External map link (Google Maps, Apple Maps). */
  mapUrl?: string;
}

export interface SiteSocials {
  twitter?: string;
  instagram?: string;
  facebook?: string;
  tiktok?: string;
  youtube?: string;
}

/** An event the site lists that is sold somewhere else. Read only through `outside-events.ts`. */
export interface OutsideEvent {
  title: string;
  /** The time at the venue: `YYYY-MM-DDTHH:MM`, or the day alone. */
  starts: string;
  /** That moment as an instant, from the organiser's device: it only puts the lists in order. */
  at?: string;
  place?: string;
  /** Where a visitor goes for it, `https:` only. */
  href: string;
  imageRef?: string;
  featured?: boolean;
}

export interface Site {
  /** ULID. Permanent — used in feed topics. */
  siteId: string;
  /** Owner wallet address (lowercase). Authoritative for who can edit. */
  ownerAddress: string;
  templateId: TemplateId;
  schemaVersion: SiteSchemaVersion;
  theme: ThemeTokens;
  /** Top-level nav. Order = render order. */
  nav: NavItem[];
  /** All pages in the site. The page with slug "/" is home. */
  pages: Page[];
  contact: SiteContact;
  socials: SiteSocials;
  /**
   * Feed topic for this site's events index. Derived as
   * `woco/site/{siteId}/events` but stored explicitly so the deployed bundle
   * doesn't need to know the derivation rule.
   */
  eventsIndexTopic: string;
  /** Shown in the site's lists beside its WoCo events. */
  outsideEvents?: OutsideEvent[];
  /** Unix ms. */
  createdAt: number;
  /** Unix ms. Bumped on every publish. */
  updatedAt: number;
  /**
   * The sub-ENS label claimed for this site (e.g. "punkpub" for punkpub.woco.eth).
   * Set when the organiser claims via SubENSPicker; deploy route uses it to auto-update
   * the on-chain contenthash after each Swarm upload.
   */
  subEnsLabel?: string;
  /**
   * The events with an address of their own on this site, and the words in each (`event-paths.ts`).
   * Set when the site is published; an event keeps its words for good.
   */
  eventNames?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Site events index
// ---------------------------------------------------------------------------

/** Per-event entry in a site's events index. Ordering is render order. */
export interface SiteEventEntry {
  eventId: string;
  /**
   * Optional flag — `featuredEvent` and `eventsGrid mode: "featured"` use this.
   * Default false.
   */
  featured?: boolean;
  /** Unix ms — when this event was added to the site. */
  addedAt: number;
  /**
   * Phase B discovery carrier (CLIENT_FEED_SIGNER_HANDOVER.md). The event's
   * content-feed-signer address, STAMPED SERVER-SIDE from its own trusted
   * `getEvent` read when the event is added to the site — never a client hint.
   * The SiteEventsIndex is a server-written, owner-gated feed, so this is a
   * trusted carrier: it lets the site keep reading a CLIENT-OWNED event's SOC
   * even after the global directory carrier disappears (e.g. the organiser
   * unlists it). Absent for legacy platform-signed events.
   */
  creatorFeedSigner?: Hex0x;
}

export interface SiteEventsIndex {
  siteId: string;
  schemaVersion: SiteSchemaVersion;
  events: SiteEventEntry[];
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Client-owned site config (Phase B for sites)
// ---------------------------------------------------------------------------

/**
 * Pointer envelope written to the platform config feed when a site's config is
 * CLIENT-OWNED: the full `Site` (including pages — the SOC writer auto-pages)
 * lives in a SOC at `siteConfigTopic(siteId)` owned by `siteFeedSigner`, and the
 * platform feed holds only this pointer. The pointer is server-written and
 * owner-gated, so `ownerAddress`/`siteFeedSigner` are TRUSTED carriers (same
 * role as `SiteEventEntry.creatorFeedSigner`); the `ownerAddress` inside the
 * client-signed Site is overridden by the pointer's on every read. A pointer
 * can only reference `siteConfigTopic(THIS siteId)`, and writing it requires
 * owning the siteId, so it cannot be aimed at another user's config SOC.
 */
export interface SitePointer {
  /** Discriminator — distinguishes a pointer from a legacy full-`Site` payload. */
  _woco_site_ptr: 1;
  /** Authenticated site owner (lowercased) — authoritative for ownership gates. */
  ownerAddress: string;
  /** Content-feed-signer address that owns the site config SOC. */
  siteFeedSigner: Hex0x;
  /** Unix ms of the pointer write. */
  updatedAt: number;
}

/** True if a decoded config-feed payload is a client-owned-site pointer. */
export function isSitePointer(o: unknown): o is SitePointer {
  return (
    !!o && typeof o === "object" &&
    (o as Record<string, unknown>)._woco_site_ptr === 1 &&
    typeof (o as Record<string, unknown>).ownerAddress === "string" &&
    typeof (o as Record<string, unknown>).siteFeedSigner === "string"
  );
}

// ---------------------------------------------------------------------------
// Creator site directory — per-owner index stored on Swarm
// ---------------------------------------------------------------------------

/** Compact entry stored in the creator's site directory feed. */
export interface SiteDirectoryEntry {
  siteId: string;
  brandName: string;
  logoSwarmRef?: string;
  accentColor: string;
  feedHash?: string;
  deployedUrl?: string;
  /** Unix ms — first publish time. Absent on local-only draft cards (My Sites). */
  publishedAt?: number;
  /** Unix ms — last builder-side update (My Sites card freshness). */
  updatedAt?: number;
  /**
   * Discovery hint: the signer address owning this site's client-owned config
   * SOC. Server-stamped from the authenticated publish; the `SitePointer` on the
   * config feed stays the authoritative resolver input. Absent for legacy
   * platform-written sites.
   */
  siteFeedSigner?: Hex0x;
  /** Taken down by WoCo. Set on the answer to its owner, never stored. */
  removed?: true;
  /**
   * The site runtime release the last deploy LINKED (#1032), set by a
   * browser-built deploy and cleared by a server build (a full copy). The
   * builder offers an update when it is behind the latest release.
   */
  runtimeVersion?: number;
}

/** On-feed envelope, page 0 of a paged directory (server `swarm/paged-feed.ts`). */
export interface SiteDirectory {
  v: 1;
  entries: SiteDirectoryEntry[];
  updatedAt: string;
  /** 1 when `overflow` is set, else 0. Before #950: the count of overflow feeds. */
  pages?: number;
  /** The immutable blob holding the entries after page 0's (#950). */
  overflow?: Hex64;
}

// ---------------------------------------------------------------------------
// Runtime config (injected into deployed bundle)
// ---------------------------------------------------------------------------

/**
 * Shape injected as `window.SITE_CONFIG` in the deployed site bundle.
 * Multi-page bundles include `site`; legacy single-event bundles include `eventId`.
 */
export interface SiteRuntimeConfig {
  /** Full multi-page site config — present in Phase 1+ bundles. */
  site?: Site;
  /** Legacy single-event id — present in v1 single-event bundles. */
  eventId?: string;
  /** Phase B discovery carrier: the event's content-feed signer address. Baked in
   *  at deploy time so the page reads GET /api/events/:id?signer=… and the server
   *  resolves the client-signed SOC directly — required for unlisted (skipAutoList)
   *  events, which aren't in the global directory. Absent for legacy/platform feeds. */
  eventSigner?: string;
  /** Bee gateway URL for fetching feeds + image refs at runtime. */
  gatewayUrl: string;
  /** API base URL for contactForm POSTs and event reads. */
  apiUrl?: string;
  /** Builder preview only — event entries injected from builder state so events
   *  grid renders without requiring the feed to be published first. */
  previewEvents?: SiteEventEntry[];
  /** URL of the WoCo app used for ticket purchasing links (e.g. https://woco.eth.limo).
   *  Injected at deploy time; defaults to https://woco.eth.limo if absent. */
  wocoAppUrl?: string;
  /** Gateway for event images (uploaded to WoCo Bee at creation time, independent of
   *  where the site itself is hosted). Always https://gateway.woco-net.com when set.
   *  Falls back to gatewayUrl when absent (WoCo-hosted sites). */
  contentGatewayUrl?: string;
  /** A single-event page's own copy of its event, as it was at publish (event-page-details.ts). */
  eventPage?: EventPageShown;
}

declare global {
  interface Window {
    SITE_CONFIG?: SiteRuntimeConfig;
  }
}
