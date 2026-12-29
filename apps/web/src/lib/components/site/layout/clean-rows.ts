import { FONT_FAMILY_IDS, LAYOUT_COLOURS, layoutId, safeHref, type LayoutRow } from "@woco/shared";

/**
 * Rebuilds rows sent by the preview from the fields the block format names; anything else is
 * dropped. The preview's origin is the gateway, which serves everyone's sites, so what arrives
 * from it is a request and not a trusted design. Photos: only ones the design already holds
 * (new ones come through the builder's own upload).
 */
type Check = (v: unknown) => unknown; // undefined = drop the field
type Fields = Record<string, Check>;

const words = (max: number): Check => (v) => (typeof v === "string" ? v.slice(0, max) : undefined);
const one = (...of: readonly unknown[]): Check => (v) => (of.includes(v) ? v : undefined);
const number = (min: number, max: number): Check => (v) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined);
const yes: Check = (v) => (v === true ? true : undefined);
const colour: Check = (v) => (typeof v === "string" && ((LAYOUT_COLOURS as readonly string[]).includes(v) || /^#[0-9a-f]{6}$/i.test(v)) ? v : undefined);
const link: Check = (v) => {
  if (typeof v !== "string") return undefined;
  const typed = v.trim().slice(0, 2000);
  if (safeHref(typed)) return typed;
  return /^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(typed) ? `https://${typed}` : ""; // "example.com" means the website
};
const font = one(...FONT_FAMILY_IDS);
const tilt = number(-8, 8);
const size = one("sm", "md", "lg");

const list = (v: unknown, max: number): Record<string, unknown>[] =>
  Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === "object") : [];

export function cleanRows(raw: unknown, holds: (ref: string) => boolean): LayoutRow[] {
  const photo: Check = (v) => (typeof v === "string" && (v === "" || holds(v)) ? v : undefined);
  /** Per kind: what it may carry, and what it cannot be drawn without. */
  const kinds: Record<string, { may: Fields; must: Record<string, unknown> }> = {
    heading: { may: { text: words(2000), size: one("sm", "md", "lg", "xl", "huge"), font, weight: one("light", "normal", "bold", "black"), colour, upper: yes, outline: yes, tight: yes, tilt }, must: { text: "", size: "lg" } },
    text: { may: { text: words(20_000), size, font, colour, upper: yes }, must: { text: "" } },
    image: { may: { ref: photo, alt: words(160), shape: one("natural", "square", "wide", "tall", "banner", "circle"), corners: one("square", "rounded"), tilt }, must: { ref: "", alt: "", shape: "natural" } },
    button: { may: { label: words(200), href: link, look: one("solid", "outline", "underline"), shape: one("square", "rounded", "pill"), size, shadow: one("none", "soft", "hard"), font, colour, upper: yes, wide: yes, tilt }, must: { label: "", href: "" } },
    line: { may: { colour, thick: number(1, 20) }, must: {} },
    ticker: { may: { words: (v) => (Array.isArray(v) ? v.filter((w) => typeof w === "string").slice(0, 40).map((w: string) => w.slice(0, 200)) : undefined), between: one("arrow", "dot", "star", "slash", "none"), size: one("md", "lg", "xl"), font, colour, accent: colour, upper: yes }, must: { words: [] } },
    space: { may: { size }, must: { size: "md" } },
  };
  const gap = one("none", "sm", "md", "lg");
  const column: Fields = { width: number(1, 12), align: one("left", "center", "right"), valign: one("top", "middle", "bottom"), bg: colour, bgImageRef: photo, pad: gap, border: yes, corners: one("square", "rounded") };

  const seen = new Set<string>(); // edits find a part by its id, so no two may share one
  const id = (v: unknown): string => {
    const mine = typeof v === "string" && /^[\w-]{1,64}$/.test(v) && !seen.has(v) ? v : layoutId();
    seen.add(mine);
    return mine;
  };
  const pick = (from: Record<string, unknown>, may: Fields): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, check] of Object.entries(may)) {
      const value = Object.hasOwn(from, key) ? check(from[key]) : undefined;
      if (value !== undefined) out[key] = value;
    }
    return out;
  };
  return list(raw, 60).map((row) => ({
    id: id(row.id), ...pick(row, { gap }),
    columns: list(row.columns, 12).map((col) => ({
      id: id(col.id), width: 6, ...pick(col, column),
      items: list(col.items, 100).filter((i) => typeof i.kind === "string" && Object.hasOwn(kinds, i.kind)).map((i) => {
        const { may, must } = kinds[i.kind as string];
        return { id: id(i.id), kind: i.kind, ...must, ...pick(i, may) };
      }),
    })),
  })) as LayoutRow[];
}
