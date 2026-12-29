import type { FontFamilyId } from "@woco/shared";

/**
 * The fonts a site may use. All open licence (fonts/LICENCES.txt), shipped with the site's own
 * files and never fetched from a third party. A browser downloads only the ones a page uses.
 */
const files = import.meta.glob("./fonts/*.woff2", { eager: true, query: "?url", import: "default" }) as Record<string, string>;

interface Font { label: string; mood: string; stack: string; file?: string; weights?: string; bold?: string }
const own = (label: string, mood: string, file: string, fallback: string, weights: string, bold?: string): Font => ({
  label, mood, stack: `'WoCo ${label}', ${fallback}`, file, weights, bold,
});
const SANS = "system-ui, sans-serif";
const SERIF = "Georgia, serif";

export const FONTS = {
  system: { label: "System", mood: "plain, fast", stack: "system-ui, -apple-system, sans-serif" } as Font,
  serif: { label: "Georgia", mood: "classic reading", stack: "Georgia, 'Times New Roman', serif" } as Font,
  display: own("Playfair Display", "elegant high contrast serif", "playfair-display", SERIF, "400 900"),
  inter: own("Inter", "neutral modern", "inter", SANS, "100 900"),
  "work-sans": own("Work Sans", "friendly plain", "work-sans", SANS, "100 900"),
  outfit: own("Outfit", "round, clean", "outfit", SANS, "100 900"),
  "space-grotesk": own("Space Grotesk", "technical, quirky", "space-grotesk", SANS, "300 700"),
  archivo: own("Archivo", "sturdy, editorial", "archivo", SANS, "100 900"),
  syne: own("Syne", "arty, gallery", "syne", SANS, "400 800"),
  unbounded: own("Unbounded", "wide, futuristic", "unbounded", SANS, "200 900"),
  oswald: own("Oswald", "tall poster", "oswald", SANS, "200 700"),
  "barlow-condensed": own("Barlow Condensed", "sports, signage", "barlow-condensed", SANS, "400", "barlow-condensed-700"),
  "bebas-neue": own("Bebas Neue", "all-caps poster", "bebas-neue", SANS, "400"),
  anton: own("Anton", "heavy poster", "anton", SANS, "400"),
  bungee: own("Bungee", "neon sign, rave", "bungee", SANS, "400"),
  "space-mono": own("Space Mono", "typewriter, flyer", "space-mono", "monospace", "400", "space-mono-700"),
  "abril-fatface": own("Abril Fatface", "fat magazine serif", "abril-fatface", SERIF, "400"),
  "dm-serif-display": own("DM Serif Display", "warm magazine serif", "dm-serif-display", SERIF, "400"),
  fraunces: own("Fraunces", "soft, vintage serif", "fraunces", SERIF, "100 900"),
  "cormorant-garamond": own("Cormorant Garamond", "refined, light serif", "cormorant-garamond", SERIF, "300 700"),
  lora: own("Lora", "bookish serif", "lora", SERIF, "400 700"),
  caveat: own("Caveat", "handwritten", "caveat", "cursive", "400 700"),
} satisfies Record<FontFamilyId, Font>;


/** The CSS stack for a font named in a site; anything unknown draws as the system font. */
export const fontStack = (id: string | undefined): string =>
  (Object.hasOwn(FONTS, id ?? "") ? FONTS[id as FontFamilyId] : FONTS.system).stack;

/** Declares the fonts on this page, once. */
export function addFontFaces(): void {
  if (document.getElementById("woco-fonts")) return;
  const face = (label: string, file: string, weight: string) =>
    `@font-face{font-family:'WoCo ${label}';src:url("${files[`./fonts/${file}.woff2`]}") format('woff2');font-weight:${weight};font-display:swap}`;
  const css = Object.values(FONTS as Record<FontFamilyId, Font>).flatMap((f) =>
    f.file ? [face(f.label, f.file, f.weights!), ...(f.bold ? [face(f.label, f.bold, "700")] : [])] : []);
  document.head.append(Object.assign(document.createElement("style"), { id: "woco-fonts", textContent: css.join("\n") }));
}
