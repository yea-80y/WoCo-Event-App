/**
 * The flexible block: rows of columns holding parts (words, photos, buttons), arranged by hand
 * on the page itself. A part's `kind` is the point of growth: a new kind is one variant here,
 * one branch in LayoutSection.svelte, one entry in the edit layer's table.
 *
 * Every value is a choice from a list, a number or a checked colour, never code. The types do
 * not hold at runtime, so whatever draws a site checks colours, links and references again.
 */
import type { FontFamilyId, Site } from "./types.js";

export const LAYOUT_COLOURS = ["bg", "text", "muted", "accent", "card", "border"] as const;
/** A site colour by name (it follows the palette), or a 6-digit hex. */
export type LayoutColour = (typeof LAYOUT_COLOURS)[number] | `#${string}`;

interface Part { id: string }
export interface LayoutHeading extends Part {
  kind: "heading";
  text: string;
  size: "sm" | "md" | "lg" | "xl" | "huge";
  /** Only where it differs from the site's heading font. */
  font?: FontFamilyId;
  weight?: "light" | "normal" | "bold" | "black";
  colour?: LayoutColour;
  upper?: boolean;
  outline?: boolean;
  tight?: boolean;
  /** Degrees, -8 to 8. */
  tilt?: number;
}
export interface LayoutText extends Part {
  kind: "text";
  /** Markdown. */
  text: string;
  size?: "sm" | "md" | "lg";
  font?: FontFamilyId;
  colour?: LayoutColour;
  upper?: boolean;
}
export interface LayoutImage extends Part {
  kind: "image";
  /** Swarm reference; empty = a box that asks for a photo in the builder, nothing on the site. */
  ref: string;
  alt: string;
  shape: "natural" | "square" | "wide" | "tall" | "banner" | "circle";
  corners?: "square" | "rounded";
  tilt?: number;
}
export interface LayoutButton extends Part {
  kind: "button";
  label: string;
  href: string;
  look?: "solid" | "outline" | "underline";
  shape?: "square" | "rounded" | "pill";
  size?: "sm" | "md" | "lg";
  shadow?: "none" | "soft" | "hard";
  font?: FontFamilyId;
  colour?: LayoutColour;
  upper?: boolean;
  wide?: boolean;
  tilt?: number;
}
export interface LayoutLine extends Part { kind: "line"; colour?: LayoutColour; thick?: number }
/** A strip of big words sliding past. */
export interface LayoutTicker extends Part {
  kind: "ticker";
  words: string[];
  between?: "arrow" | "dot" | "star" | "slash" | "none";
  size?: "md" | "lg" | "xl";
  font?: FontFamilyId;
  colour?: LayoutColour;
  accent?: LayoutColour;
  upper?: boolean;
}
export interface LayoutSpace extends Part { kind: "space"; size: "sm" | "md" | "lg" }

export type LayoutItem = LayoutHeading | LayoutText | LayoutImage | LayoutButton | LayoutLine | LayoutTicker | LayoutSpace;

export interface LayoutColumn {
  id: string;
  /** Share of the row, 1 to 12. Columns stack on phones. */
  width: number;
  align?: "left" | "center" | "right";
  valign?: "top" | "middle" | "bottom";
  bg?: LayoutColour;
  bgImageRef?: string;
  pad?: "none" | "sm" | "md" | "lg";
  border?: boolean;
  corners?: "square" | "rounded";
  items: LayoutItem[];
}
export interface LayoutRow { id: string; gap?: "none" | "sm" | "md" | "lg"; columns: LayoutColumn[] }

export interface LayoutSection {
  id: string;
  type: "layout";
  spacing?: "compact" | "default" | "spacious";
  rows: LayoutRow[];
  bg?: LayoutColour;
  bgImageRef?: string;
  /** Darkens the background photo, percent. */
  shade?: number;
  width?: "narrow" | "normal" | "wide" | "full";
  height?: "auto" | "tall" | "screen";
}

const layoutId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => x.toString(16).padStart(2, "0")).join("");
export { layoutId };

/** A copy with every id new: drags and edits find a part by its id, so no two may share one. */
export function copyLayout(section: LayoutSection, id: string): LayoutSection {
  const s = JSON.parse(JSON.stringify(section)) as LayoutSection;
  s.id = id;
  for (const row of s.rows) {
    row.id = layoutId();
    for (const col of row.columns) {
      col.id = layoutId();
      for (const item of col.items) item.id = layoutId();
    }
  }
  return s;
}

/**
 * Calls `visit` with every image reference a site holds; a returned string replaces it. The ONE
 * list of where a site keeps its images: a place missing here is a photo that is never uploaded
 * at Publish, or that the gateway will not serve.
 */
export function eachSiteImage(site: Site, visit: (ref: string) => string | void): void {
  const swap = <K extends string>(o: { [k in K]?: string }, k: K) => {
    const ref = o[k];
    if (!ref) return;
    const put = visit(ref);
    // Written only when replaced: a caller that only looks must not write to the site.
    if (put !== undefined) o[k] = put as (typeof o)[K];
  };
  swap(site.theme, "logoSwarmRef");
  for (const e of Array.isArray(site.outsideEvents) ? site.outsideEvents : []) if (e) swap(e, "imageRef");
  for (const page of site.pages ?? []) {
    for (const s of page.sections ?? []) {
      if (s.type === "hero") swap(s, "bgImageRef");
      else if (s.type === "image") swap(s, "ref");
      else if (s.type === "gallery") for (const img of s.images ?? []) swap(img, "ref");
      else if (s.type === "layout") {
        swap(s, "bgImageRef");
        for (const row of s.rows ?? []) for (const col of row.columns ?? []) {
          swap(col, "bgImageRef");
          for (const item of col.items ?? []) if (item.kind === "image") swap(item, "ref");
        }
      }
    }
  }
}
