import { copyLayout, eachSiteImage, layoutId, type LayoutRow, type LayoutSection, type Section, type Site } from "@woco/shared";
import { cleanRows } from "./clean-rows.js";

/**
 * What the preview may ask of the builder. The builder owns the design: the preview draws what
 * it is sent, asks for a change here, and draws the answer. Nothing is changed in two places.
 */
export type SiteEdit =
  /** The rows of one or more flexible blocks: a part dragged from one to another changes both. */
  | { op: "rows"; rows: Record<string, LayoutRow[]> }
  | { op: "order"; slug: string; ids: string[] }
  | { op: "add"; after: string }
  | { op: "copy"; id: string }
  | { op: "delete"; id: string }
  /** Show a section's settings; `show` also closes a preview that covers them. */
  | { op: "open"; id: string; show?: boolean }
  | { op: "photo"; item: string; file: File }
  | { op: "undo" }
  | { op: "redo" };

/** What "Your own layout" starts as: something to move, not an empty box. */
export const starterLayout = (id: string): LayoutSection => ({
  id, type: "layout",
  rows: [{ id: layoutId(), columns: [
    { id: layoutId(), width: 7, items: [{ id: layoutId(), kind: "image", ref: "", alt: "", shape: "wide" }] },
    { id: layoutId(), width: 5, valign: "middle", items: [
      { id: layoutId(), kind: "heading", text: "Your heading", size: "lg" },
      { id: layoutId(), kind: "text", text: "Double-click to write. Drag to move." },
      { id: layoutId(), kind: "button", label: "Read more", href: "#/" },
    ] },
  ] }],
});

export function copySection(section: Section, id: string): Section {
  return section.type === "layout" ? copyLayout(section, id) : { ...(JSON.parse(JSON.stringify(section)) as Section), id };
}

export function findPart(site: Site, itemId: string) {
  for (const page of site.pages) for (const s of page.sections) {
    if (s.type !== "layout") continue;
    for (const row of s.rows) for (const col of row.columns) for (const item of col.items) if (item.id === itemId) return item;
  }
  return null;
}

/** Takes a part out of the page, and the column, row or section it leaves with nothing in it: an empty one would show as a gap. */
export function leaveOut(site: Site, itemId: string): void {
  for (const page of site.pages) for (const s of page.sections) {
    if (s.type !== "layout") continue;
    const row = s.rows.find((r) => r.columns.some((c) => c.items.some((i) => i.id === itemId)));
    const col = row?.columns.find((c) => c.items.some((i) => i.id === itemId));
    if (!row || !col) continue;
    col.items = col.items.filter((i) => i.id !== itemId);
    if (col.items.length > 0 || col.bg || col.bgImageRef) return;
    row.columns = row.columns.filter((c) => c !== col);
    if (row.columns.length > 0) return;
    s.rows = s.rows.filter((r) => r !== row);
    if (s.rows.length === 0 && !s.bgImageRef) page.sections = page.sections.filter((x) => x !== s);
    return;
  }
}

/** Makes the change in `site`; returns the id of a section it added. A section that has gone is left alone. */
export function applySiteEdit(site: Site, edit: SiteEdit, newId: () => string): string | null {
  if (edit.op === "rows") {
    if (!edit.rows || typeof edit.rows !== "object") return null;
    const held = new Set<string>();
    eachSiteImage(site, (ref) => { held.add(ref); });
    for (const page of site.pages) for (const s of page.sections) {
      if (s.type === "layout" && Object.hasOwn(edit.rows, s.id) && Array.isArray(edit.rows[s.id])) s.rows = cleanRows(edit.rows[s.id], (ref) => held.has(ref));
    }
    return null;
  }
  if (edit.op === "order") {
    const page = site.pages.find((p) => p.slug === edit.slug);
    if (!page || !Array.isArray(edit.ids)) return null;
    const at = (id: string) => { const i = edit.ids.indexOf(id); return i < 0 ? edit.ids.length : i; };
    page.sections = [...page.sections].sort((a, b) => at(a.id) - at(b.id));
    return null;
  }
  if (edit.op !== "add" && edit.op !== "copy" && edit.op !== "delete") return null;
  const id = edit.op === "add" ? edit.after : edit.id;
  for (const page of site.pages) {
    const i = page.sections.findIndex((s) => s.id === id);
    if (i < 0) continue;
    if (edit.op === "delete") { page.sections.splice(i, 1); return null; }
    const made = edit.op === "add" ? starterLayout(newId()) : copySection(page.sections[i], newId());
    page.sections.splice(i + 1, 0, made);
    return made.id;
  }
  return null;
}
