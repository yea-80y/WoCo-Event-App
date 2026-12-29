import type { LayoutColumn, LayoutItem, LayoutRow, LayoutSection } from "@woco/shared";

const HEX = /^#[0-9a-f]{6}$/i;
const VARS: Record<string, string> = {
  bg: "var(--bg)", text: "var(--text)", muted: "var(--muted)", accent: "var(--accent)", card: "var(--card-bg)", border: "var(--border)",
};
/** A site's types do not hold at runtime, so a colour is checked where it is drawn. */
export const css = (c: string | undefined, or = ""): string =>
  c === undefined ? or : Object.hasOwn(VARS, c) ? VARS[c] : HEX.test(c) ? c : or;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** Dark or light lettering for a button of this colour. */
export const inkOn = (fill: string): string =>
  HEX.test(fill) ? (contrast(fill, "#0b0b09") >= contrast(fill, "#ffffff") ? "#0b0b09" : "#ffffff") : "var(--accent-ink)";

export function* itemsOf(s: LayoutSection): Generator<{ item: LayoutItem; column: LayoutColumn; row: LayoutRow }> {
  for (const row of s.rows) for (const column of row.columns) for (const item of column.items) yield { item, column, row };
}
