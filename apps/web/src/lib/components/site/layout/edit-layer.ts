import "./edit-layer.css";
import { LAYOUT_COLOURS, layoutId, type LayoutColumn, type LayoutItem, type LayoutRow, type LayoutSection } from "@woco/shared";
import { itemsOf } from "./draw.js";
import { FONTS } from "./fonts.js";
import type { SiteEdit } from "./site-edit.js";

/**
 * Hand editing on the page itself, inside the builder's live preview: drag parts and whole
 * sections, drag a column's edge, type over words, drop photos in. The builder owns the design:
 * every change is sent to it (`SiteEdit`) and drawn when the new design comes back.
 */
type Config = { site: { pages: { slug: string; sections: { id: string; type: string }[] }[] } };
const config = () => (window as unknown as { SITE_CONFIG?: Config }).SITE_CONFIG;
// The page's settings are live Svelte objects, which structuredClone refuses.
const copyOf = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const el = (tag: string, cls: string, html = "") => Object.assign(document.createElement(tag), { className: cls, innerHTML: html });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const byData = (name: string, id: string) => document.querySelector<HTMLElement>(`[data-${name}="${CSS.escape(id)}"]`);

export function startEditLayer(send: (edit: SiteEdit) => void): { redrawn: () => void; view: (v: { scale?: number; page?: string }) => void; say: (text: string) => void } {
  const ui = el("div", "wle");
  const outline = el("div", "wle-outline");
  const line = el("div", "wle-line");
  const bar = el("div", "wle-bar");
  bar.setAttribute("role", "toolbar");
  const picker = Object.assign(document.createElement("input"), { type: "file", accept: "image/jpeg,image/png,image/webp", hidden: true });
  const edges = el("div", "wle-edges");
  const tab = el("div", "wle-tab");
  tab.setAttribute("role", "toolbar");
  const note = el("div", "wle-note");
  note.setAttribute("role", "status");
  ui.append(outline, line, edges, tab, bar, note, picker);
  document.body.append(ui);

  let selected = "";
  let typing: HTMLTextAreaElement | null = null;
  let over = ""; // the section whose tab shows
  let k = 1; // the builder may draw this page smaller: controls are drawn larger by as much

  function sectionOf(partId: string): LayoutSection | null {
    for (const p of config()?.site.pages ?? []) {
      for (const s of p.sections) {
        if (s.type !== "layout") continue;
        const l = s as unknown as LayoutSection;
        if (l.id === partId || l.rows.some((r) => r.id === partId || r.columns.some((c) => c.id === partId || c.items.some((i) => i.id === partId)))) return l;
      }
    }
    return null;
  }
  const place = (s: LayoutSection, itemId: string) => [...itemsOf(s)].find((x) => x.item.id === itemId) ?? null;

  /** Asks the builder to change the block a part is in (and, in `also`, a second one). */
  function change(partId: string, fn: (s: LayoutSection) => void, also?: { id: string; fn: (s: LayoutSection) => void }): void {
    const rows: Record<string, LayoutRow[]> = {};
    for (const [id, f] of [[partId, fn], ...(also ? [[also.id, also.fn]] : [])] as [string, typeof fn][]) {
      const before = sectionOf(id);
      if (!before) return;
      const next = copyOf(before);
      f(next);
      if (JSON.stringify(next.rows) !== JSON.stringify(before.rows)) rows[before.id] = next.rows;
    }
    if (Object.keys(rows).length) send({ op: "rows", rows });
  }
  const edit = (id: string, set: Record<string, unknown>) =>
    change(id, (s) => {
      const p = place(s, id);
      if (!p) return;
      const item = p.item as unknown as Record<string, unknown>;
      for (const [k, v] of Object.entries(set)) if (v === undefined) delete item[k]; else item[k] = v;
    });

  // ── Selection and its toolbar ─────────────────────────────────────────────
  function select(id: string): void {
    selected = id;
    build();
    refresh();
    // The controls cover the lower part of a phone: bring what they change above them.
    const node = id && sheet() ? byData("item", id) : null;
    if (node) {
      const box = node.getBoundingClientRect();
      const room = innerHeight - bar.offsetHeight;
      if (box.top < 56 || box.bottom > room - 12) scrollBy({ top: box.top - Math.max(56, (room - box.height) / 2), behavior: "smooth" });
    }
  }
  const options = (list: readonly (readonly [string, string])[], now: string) =>
    list.map(([v, t]) => `<option value="${v}"${v === now ? " selected" : ""}>${esc(t)}</option>`).join("");
  const pick = (key: string, name: string, list: readonly (readonly [string, string])[], now: string) =>
    `<label><span>${name}</span><select data-set="${key}">${options(list, now)}</select></label>`;
  const flip = (key: string, name: string, on?: boolean) => `<button type="button" data-flip="${key}" aria-pressed="${!!on}">${name}</button>`;
  const colours = (now?: string) =>
    `<span class="wle-dots" role="group" aria-label="Colour">${LAYOUT_COLOURS.filter((t) => t !== "border").map((t) =>
      `<button type="button" data-colour="${t}" title="${{ bg: "Background", text: "Text", muted: "Muted", accent: "Accent", card: "Card" }[t as "bg"]}" aria-pressed="${now === t}" style="background:var(--${t === "card" ? "card-bg" : t})"></button>`).join("")}<input type="color" data-hex aria-label="Any colour" value="${/^#[0-9a-f]{6}$/i.test(now ?? "") ? now : "#888888"}"></span>`;
  const fonts = [["", "Site font"], ...Object.entries(FONTS).map(([k, f]) => [k, f.label] as const)] as [string, string][];

  let built = "";
  let full = false; // More is open
  function build(): void {
    const s = selected ? sectionOf(selected) : null;
    const p = s && place(s, selected);
    if (!p) { built = ""; bar.innerHTML = ""; return; }
    // Rebuilt only when what it shows has changed: a rebuild would close a list being chosen from.
    const now = JSON.stringify([full, p.item, { ...p.column, items: 0 }]);
    if (now === built) return;
    built = now;
    const focus = bar.contains(document.activeElement) ? Object.entries((document.activeElement as HTMLElement).dataset)[0] : undefined;
    const i = p.item;
    const words = i.kind === "heading" || i.kind === "text" || i.kind === "button";
    // The few controls used most; the rest wait behind More, so the bar covers little of the page.
    const main: string[] = words ? ['<button type="button" data-do="type">Edit words</button>'] : [];
    const more: string[] = [];
    const size = (now: string, big = false) => pick("size", "Size", [["sm", "Small"], ["md", "Medium"], ["lg", "Large"], ...(big ? [["xl", "Extra large"], ["huge", "Huge"]] as [string, string][] : [])], now);
    if (i.kind === "heading") {
      main.push(size(i.size, true), pick("font", "Font", fonts, i.font ?? ""), colours(i.colour));
      more.push(pick("weight", "Weight", [["light", "Light"], ["normal", "Normal"], ["bold", "Bold"], ["black", "Heavy"]], i.weight ?? "bold"), flip("upper", "AA", i.upper), flip("outline", "Hollow", i.outline), flip("tight", "Tight", i.tight));
    } else if (i.kind === "text") {
      main.push(size(i.size ?? "md"), pick("font", "Font", fonts, i.font ?? ""), colours(i.colour));
      more.push(flip("upper", "AA", i.upper));
    } else if (i.kind === "image") {
      main.push(
        `<button type="button" data-do="photo">${i.ref ? "Change photo" : "Add photo"}</button>`,
        pick("shape", "Shape", [["natural", "As it is"], ["square", "Square"], ["wide", "Wide"], ["tall", "Tall"], ["banner", "Banner"], ["circle", "Circle"]], i.shape),
      );
      more.push(
        pick("corners", "Corners", [["square", "Square"], ["rounded", "Rounded"]], i.corners ?? "square"),
        `<label class="wle-link"><span>What it shows (read aloud, and by search engines)</span><input type="text" maxlength="160" data-alt value="${esc(i.alt)}"></label>`,
      );
    } else if (i.kind === "button") {
      main.push(
        `<label class="wle-link"><span>Link</span><input type="text" data-link value="${esc(i.href)}" placeholder="#/page or https://"></label>`,
        pick("look", "Style", [["solid", "Filled"], ["outline", "Outline"], ["underline", "Underlined"]], i.look ?? "solid"), colours(i.colour ?? "accent"),
      );
      more.push(
        pick("shape", "Shape", [["", "Site default"], ["square", "Square"], ["rounded", "Rounded"], ["pill", "Pill"]], i.shape ?? ""), size(i.size ?? "md"),
        pick("shadow", "Shadow", [["none", "None"], ["soft", "Soft"], ["hard", "Hard"]], i.shadow ?? "none"), pick("font", "Font", fonts, i.font ?? ""),
        flip("upper", "AA", i.upper), flip("wide", "Full width", i.wide),
      );
    } else if (i.kind === "ticker") {
      main.push(`<label class="wle-link"><span>Words, separated by commas</span><input type="text" data-words value="${esc(i.words.join(", "))}"></label>`, pick("font", "Font", fonts, i.font ?? ""), colours(i.colour));
      more.push(
        pick("size", "Size", [["md", "Medium"], ["lg", "Large"], ["xl", "Extra large"]], i.size ?? "lg"),
        pick("between", "Between", [["arrow", "Arrow"], ["dot", "Dot"], ["star", "Star"], ["slash", "Slash"], ["none", "Nothing"]], i.between ?? "arrow"), flip("upper", "AA", i.upper),
      );
    } else if (i.kind === "line") {
      main.push(colours(i.colour), pick("thick", "Thickness", [["1", "Fine"], ["3", "Medium"], ["8", "Thick"]], String(i.thick ?? 1)));
    } else main.push(size(i.size));
    if (i.kind === "heading" || i.kind === "image" || i.kind === "button") {
      more.push(`<label><span>Tilt</span><input type="range" min="-8" max="8" step="1" data-tilt value="${Number(i.tilt) || 0}"></label>`);
    }
    more.push(
      pick("@align", "Column", [["left", "Left"], ["center", "Centre"], ["right", "Right"]], p.column.align ?? "left"),
      pick("@valign", "Height in row", [["", "Top"], ["middle", "Middle"], ["bottom", "Bottom"]], p.column.valign ?? ""),
      pick("@bg", "Column colour", [["", "None"], ["card", "Card"], ["accent", "Accent"], ["text", "Text"], ["bg", "Background"]], p.column.bg ?? ""),
      '<button type="button" data-do="up" aria-label="Move up">↑</button><button type="button" data-do="down" aria-label="Move down">↓</button>',
      '<button type="button" data-do="prev" aria-label="Move to the column before">←</button><button type="button" data-do="next" aria-label="Move to the next column">→</button>',
      '<button type="button" data-do="copy">Duplicate</button>',
    );
    bar.innerHTML = `<div class="wle-row">${main.join("")}
      <label><span>Add below</span><select data-new><option value="">+</option><option value="heading">Heading</option><option value="text">Text</option><option value="image">Photo</option><option value="button">Button</option><option value="ticker">Moving words</option><option value="line">Line</option><option value="space">Space</option></select></label>
      <button type="button" data-do="more" aria-expanded="${full}">${full ? "Less" : "More"}</button><button type="button" data-do="undo">Undo</button>
      <button type="button" data-do="delete">Delete</button><button type="button" data-do="close" aria-label="Done">✕</button></div>${full ? `<div class="wle-row">${more.join("")}</div>` : ""}`;
    if (focus) bar.querySelector<HTMLElement>(`[data-${focus[0]}="${CSS.escape(focus[1] ?? "")}"]`)?.focus();
  }

  const fresh = (kind: string): LayoutItem => {
    const id = layoutId();
    if (kind === "heading") return { id, kind, text: "New heading", size: "lg" };
    if (kind === "image") return { id, kind, ref: "", alt: "", shape: "wide" };
    if (kind === "button") return { id, kind, label: "Read more", href: "#/" };
    if (kind === "ticker") return { id, kind, words: ["Your words", "Go here"], size: "lg", upper: true };
    if (kind === "line") return { id, kind };
    if (kind === "space") return { id, kind, size: "md" };
    return { id, kind: "text", text: "Write something here." };
  };
  function add(kind: string, columnId: string, index: number): string {
    const item = fresh(kind);
    change(columnId, (s) => { for (const r of s.rows) for (const c of r.columns) if (c.id === columnId) c.items.splice(index, 0, item); });
    select(item.id);
    return item.id;
  }
  function remove(id: string): void {
    change(id, (s) => { const p = place(s, id); if (p) p.column.items = p.column.items.filter((i) => i.id !== id); });
    select("");
  }
  const undo = () => send({ op: "undo" });
  /** Moves a part to a column (in any flexible block on the page) at an index counted without the part itself. */
  function move(id: string, columnId: string, index: number): void {
    const from = sectionOf(id);
    const to = sectionOf(columnId);
    if (!from || !to) return;
    const item = copyOf(place(from, id)!.item);
    const drop = (s: LayoutSection) => { const p = place(s, id); if (p) p.column.items = p.column.items.filter((i) => i.id !== id); };
    const put = (s: LayoutSection) => { for (const r of s.rows) for (const c of r.columns) if (c.id === columnId) c.items.splice(index, 0, item); };
    if (from.id === to.id) change(id, (s) => { drop(s); put(s); });
    else change(id, drop, { id: columnId, fn: put });
  }
  function step(what: string): void {
    const s = sectionOf(selected);
    const p = s && place(s, selected);
    if (!s || !p) return;
    const at = p.column.items.findIndex((i) => i.id === selected);
    const all = s.rows.flatMap((r) => r.columns);
    const col = all.indexOf(p.column);
    if (what === "up" && at > 0) move(selected, p.column.id, at - 1);
    if (what === "down" && at < p.column.items.length - 1) move(selected, p.column.id, at + 1);
    if (what === "prev" && col > 0) move(selected, all[col - 1].id, all[col - 1].items.length);
    if (what === "next" && col < all.length - 1) move(selected, all[col + 1].id, 0);
  }

  bar.addEventListener("click", (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    const s = sectionOf(selected);
    const p = s && place(s, selected);
    if (!p) return;
    const { flip: key, colour, do: act } = b.dataset;
    if (key) edit(selected, { [key]: (p.item as unknown as Record<string, unknown>)[key] ? undefined : true });
    else if (colour) edit(selected, { colour });
    else if (act === "more") { full = !full; build(); refresh(); }
    else if (act === "type") return type(selected);
    else if (act === "photo") return picker.click();
    else if (act === "delete") return remove(selected);
    else if (act === "undo") return undo();
    else if (act === "close") return select("");
    else if (act === "copy") {
      const copy = { ...copyOf(p.item), id: layoutId() } as LayoutItem;
      change(selected, (x) => { const q = place(x, selected)!; q.column.items.splice(q.column.items.findIndex((i) => i.id === selected) + 1, 0, copy); });
    } else if (act) step(act);
  });
  bar.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement;
    const key = t.dataset.set;
    if ("new" in t.dataset) {
      const p = place(sectionOf(selected)!, selected);
      if (p && t.value) add(t.value, p.column.id, p.column.items.findIndex((i) => i.id === selected) + 1);
    } else if (key?.startsWith("@")) {
      change(selected, (s) => {
        const col = place(s, selected)?.column as Record<string, unknown> | undefined;
        if (col) { if (t.value) col[key.slice(1)] = t.value; else delete col[key.slice(1)]; }
      });
    }
    else if (key) edit(selected, { [key]: t.value === "" ? undefined : key === "thick" ? Number(t.value) : t.value });
    else if ("hex" in t.dataset) edit(selected, { colour: t.value });
    else if ("alt" in t.dataset) edit(selected, { alt: t.value.trim() });
    else if ("link" in t.dataset) edit(selected, { href: t.value.trim() });
    else if ("words" in t.dataset) {
      const words = t.value.split(",").map((w) => w.trim().slice(0, 40)).filter(Boolean).slice(0, 12);
      if (words.length) edit(selected, { words });
    } else if ("tilt" in t.dataset) edit(selected, { tilt: Number(t.value) || undefined });
  });

  // ── Typing over words ─────────────────────────────────────────────────────
  function type(id: string): void {
    const node = byData("item", id);
    const s = sectionOf(id);
    const item = s && place(s, id)?.item;
    if (!node || !item || !(item.kind === "heading" || item.kind === "text" || item.kind === "button")) return;
    const key = item.kind === "button" ? "label" : "text";
    const look = getComputedStyle(node);
    const box = Object.assign(document.createElement("textarea"), { className: "wle-type", value: item.kind === "button" ? item.label : item.text });
    box.setAttribute("aria-label", "Edit words");
    for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "textAlign", "textTransform", "color"] as const) box.style[p] = look[p];
    const fit = () => {
      const r = node.getBoundingClientRect();
      Object.assign(box.style, { left: `${r.left + scrollX}px`, top: `${r.top + scrollY}px`, width: `${Math.max(r.width, 180)}px`, height: "0" });
      box.style.height = `${box.scrollHeight + 4}px`;
    };
    node.style.visibility = "hidden";
    typing = box;
    ui.append(box);
    fit();
    box.addEventListener("input", fit);
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      typing = null;
      node.style.visibility = "";
      box.remove();
      setTimeout(refresh);
      const words = box.value.trim();
      if (keep && words) edit(id, { [key]: words.slice(0, item.kind === "text" ? 4000 : item.kind === "heading" ? 160 : 40) });
    };
    box.addEventListener("blur", () => finish(true));
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") finish(false);
      if (e.key === "Enter" && !e.shiftKey && item.kind !== "text") { e.preventDefault(); finish(true); }
    });
    box.focus();
    box.select();
  }

  // ── Dragging ──────────────────────────────────────────────────────────────
  interface Drag { id: string; x: number; y: number; ghost: HTMLElement | null; to: { col: string; index: number } | null; touch: boolean; held: boolean; timer?: number }
  let drag: Drag | null = null;
  let resizing: { row: LayoutRow; at: number; x: number; from: number[]; width: number } | null = null;
  let lifting: { id: string; order: string[]; y: number; to: number } | null = null; // a whole section
  let dragged = false;

  const sections = () => [...document.querySelectorAll<HTMLElement>("[data-section]")];
  function sectionTarget(y: number): void {
    const all = sections();
    let to = all.findIndex((s) => { const r = s.getBoundingClientRect(); return y < r.top + r.height / 2; });
    if (to < 0) to = all.length;
    lifting!.to = to;
    const r = all[Math.min(to, all.length - 1)].getBoundingClientRect();
    Object.assign(line.style, { left: "0px", width: "100%", top: `${(to < all.length ? r.top : r.bottom) - 2}px` });
    line.hidden = false;
  }
  const nearEdge = (y: number) => { if (y < 60 * k) scrollBy(0, -14); else if (y > innerHeight - 60 * k) scrollBy(0, 14); };
  function lift(): void {
    const node = drag && byData("item", drag.id);
    if (!drag || !node) return;
    drag.ghost = node.cloneNode(true) as HTMLElement;
    drag.ghost.removeAttribute("data-item");
    drag.ghost.classList.add("wle-ghost");
    drag.ghost.style.width = `${Math.min(node.clientWidth || 200, 320)}px`;
    Object.assign(drag.ghost.style, { left: `${drag.x + 10}px`, top: `${drag.y + 10}px` });
    node.classList.add("wle-lifted");
    ui.append(drag.ghost);
    document.body.classList.add("wle-dragging");
    dragged = true;
    refresh();
  }

  function target(x: number, y: number, id: string): Drag["to"] {
    // The nearest column wins, so a drop in a gap or a short column still lands.
    let best: HTMLElement | null = null;
    let far = 90;
    for (const c of document.querySelectorAll<HTMLElement>("[data-col]")) {
      const r = c.getBoundingClientRect();
      const d = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
      if (d < far) { far = d; best = c; }
    }
    if (!best) return null;
    const items = [...best.querySelectorAll<HTMLElement>("[data-item]")].filter((i) => i.dataset.item !== id);
    let index = items.findIndex((i) => { const r = i.getBoundingClientRect(); return y < r.top + r.height / 2; });
    if (index < 0) index = items.length;
    const c = best.getBoundingClientRect();
    const top = items.length === 0 ? c.top + 8 : index < items.length ? items[index].getBoundingClientRect().top - 8 : items[items.length - 1].getBoundingClientRect().bottom + 6;
    Object.assign(line.style, { left: `${c.left}px`, top: `${top}px`, width: `${c.width}px` });
    return { col: best.dataset.col!, index };
  }

  document.addEventListener("pointerdown", (e) => {
    const t = e.target as Element;
    const edge = t.closest<HTMLElement>("[data-edge]");
    if (edge) {
      e.preventDefault();
      const s = sectionOf(edge.dataset.edge!);
      const row = s?.rows.find((r) => r.id === edge.dataset.edge);
      if (row) resizing = { row: copyOf(row), at: Number(edge.dataset.at), x: e.clientX, from: row.columns.map((c) => c.width), width: byData("row", row.id)!.clientWidth };
      return;
    }
    const grip = t.closest("[data-grip]");
    if (grip && over) {
      e.preventDefault();
      lifting = { id: over, order: sections().map((s) => s.dataset.section!), y: e.clientY, to: -1 };
      return;
    }
    if (ui.contains(t)) return;
    const item = t.closest<HTMLElement>("[data-item]");
    if (!item || e.button !== 0) return;
    dragged = false;
    const touch = e.pointerType === "touch";
    if (!touch) e.preventDefault();
    if (typing) typing.blur();
    drag = { id: item.dataset.item!, x: e.clientX, y: e.clientY, ghost: null, to: null, touch, held: !touch };
    // A finger that moves at once is scrolling; one that rests picks the part up.
    if (touch) drag.timer = window.setTimeout(() => { if (drag) { drag.held = true; lift(); } }, 320);
  });
  document.addEventListener("pointermove", (e) => {
    if (resizing) {
      const { row, at, x, from, width } = resizing;
      const total = from.reduce((a, b) => a + b, 0);
      const pair = from[at] + from[at + 1];
      // Finer than the starting widths, so an edge moves smoothly; twelve is the whole row.
      const scale = 12 / total;
      const left = Math.max(1, Math.min(Math.round(pair * scale) - 1, Math.round(from[at] * scale + ((e.clientX - x) / width) * 12)));
      const widths = from.map((w) => Math.max(1, Math.round(w * scale)));
      widths[at + 1] = Math.max(1, Math.round(pair * scale) - left);
      widths[at] = left;
      row.columns.forEach((c, i) => (c.width = widths[i]));
      byData("row", row.id)!.style.setProperty("--cols", widths.map((w) => `minmax(0,${w}fr)`).join(" "));
      refresh();
      return;
    }
    if (lifting) {
      if (lifting.to < 0 && Math.abs(e.clientY - lifting.y) < 6 * k) return;
      document.body.classList.add("wle-dragging");
      dragged = true;
      sectionTarget(e.clientY);
      nearEdge(e.clientY);
      return;
    }
    if (!drag) { if (e.pointerType === "mouse") hover(e.target as Element); return; }
    if (!drag.ghost) {
      const far = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
      if (!drag.held) { if (far > 8) { clearTimeout(drag.timer); drag = null; } return; }
      if (far < 6 * k) return;
      lift();
      if (!drag.ghost) return;
    }
    Object.assign(drag.ghost.style, { left: `${e.clientX + 10}px`, top: `${e.clientY + 10}px` });
    drag.to = target(e.clientX, e.clientY, drag.id);
    line.hidden = !drag.to;
    nearEdge(e.clientY);
  });
  function drop(keep: boolean): void {
    if (resizing) {
      const { row } = resizing;
      resizing = null;
      if (keep) change(row.id, (s) => { s.rows = s.rows.map((r) => (r.id === row.id ? row : r)); });
      return;
    }
    if (lifting) {
      const { id, order, to } = lifting;
      lifting = null;
      line.hidden = true;
      document.body.classList.remove("wle-dragging");
      if (!keep || to < 0) return;
      const from = order.indexOf(id);
      const next = order.filter((x) => x !== id);
      next.splice(to > from ? to - 1 : to, 0, id);
      if (next.join() !== order.join()) send({ op: "order", slug: slugNow(), ids: next });
      return;
    }
    if (!drag) return;
    const d = drag;
    drag = null;
    clearTimeout(d.timer);
    d.ghost?.remove();
    byData("item", d.id)?.classList.remove("wle-lifted");
    document.body.classList.remove("wle-dragging");
    line.hidden = true;
    if (keep && d.ghost && d.to) move(d.id, d.to.col, d.to.index);
    if (keep) select(d.id);
  }
  document.addEventListener("pointerup", () => drop(true));
  document.addEventListener("pointercancel", () => drop(false));
  // Once a part is picked up the finger moves it, not the page.
  document.addEventListener("touchmove", (e) => { if (drag?.ghost || lifting || resizing) e.preventDefault(); }, { passive: false });
  document.addEventListener("contextmenu", (e) => { if (drag?.touch) e.preventDefault(); });

  // ── Whole sections ────────────────────────────────────────────────────────
  const slugNow = () => {
    const slug = location.hash.replace(/^#/, "").split("?")[0] || "/";
    const pages = config()?.site.pages ?? [];
    return (pages.find((p) => p.slug === slug) ?? pages.find((p) => p.slug === "/"))?.slug ?? "/";
  };
  const NAMES: Record<string, string> = {
    layout: "Your own layout", hero: "Hero banner", richText: "Text", gallery: "Gallery", image: "Photo", eventsGrid: "Events", featuredEvent: "Featured event",
    openingHours: "Opening hours", map: "Map", contactForm: "Contact form", embed: "Embed", productGrid: "Products",
  };
  function hover(t: Element): void {
    if (ui.contains(t)) return;
    const id = t.closest<HTMLElement>("[data-section]")?.dataset.section ?? "";
    if (id && id !== over) showTab(id);
  }
  function showTab(id: string): void {
    over = id;
    const type = byData("section", id)?.dataset.sectionType ?? "";
    tab.innerHTML = `<button type="button" data-grip title="Drag to move this section" aria-label="Move section">⠿</button><span>${esc(NAMES[type] ?? type)}</span>
      <button type="button" data-sec="up" aria-label="Move section up">↑</button><button type="button" data-sec="down" aria-label="Move section down">↓</button>
      <button type="button" data-sec="open">Settings</button><button type="button" data-sec="add" title="Add a block of your own below">Add below</button>
      <button type="button" data-sec="copy">Copy</button><button type="button" data-sec="delete">Delete</button>`;
    refresh();
  }
  tab.addEventListener("click", (e) => {
    const act = (e.target as Element).closest<HTMLElement>("[data-sec]")?.dataset.sec;
    if (!act || !over) return;
    const ids = sections().map((s) => s.dataset.section!);
    const i = ids.indexOf(over);
    const by = act === "up" ? -1 : act === "down" ? 1 : 0;
    if (by) {
      if (i < 0 || i + by < 0 || i + by >= ids.length) return;
      [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
      send({ op: "order", slug: slugNow(), ids });
    } else if (act === "open") send({ op: "open", id: over, show: true });
    else if (act === "add") send({ op: "add", after: over });
    else if (act === "copy" || act === "delete") send({ op: act, id: over });
  });

  // ── Photos dropped in from the computer ───────────────────────────────────
  const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
  document.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    line.hidden = !target(e.clientX, e.clientY, "");
  });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) line.hidden = true; });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // never let the page be replaced by the photo
    line.hidden = true;
    const file = [...e.dataTransfer!.files].find((f) => f.type.startsWith("image/"));
    if (!file) return say("That isn't a photo.");
    const box = (e.target as Element).closest<HTMLElement>("[data-empty-photo]")?.dataset.emptyPhoto;
    if (box) return photo(box, file);
    const to = target(e.clientX, e.clientY, "");
    if (!to) return say("Drop photos into a block you made with \u201cYour own layout\u201d.");
    photo(add("image", to.col, to.index), file);
  });

  document.addEventListener("click", (e) => {
    const t = e.target as Element;
    if (ui.contains(t)) return;
    if (dragged) { // the click a browser sends after a drop is not a choice
      dragged = false;
      e.preventDefault();
      return e.stopPropagation();
    }
    const section = t.closest<HTMLElement>("[data-section]")?.dataset.section;
    if (section && section !== over) showTab(section);
    const part = t.closest<HTMLElement>("[data-item]")?.dataset.item;
    if (part) {
      e.preventDefault(); // a link in a design being edited is something to pick up, not follow
      e.stopPropagation();
      if (selected !== part) select(part); // Enter on it: no press came first to choose it
      if (t.closest("[data-empty-photo]")) picker.click();
      return;
    }
    const col = t.closest<HTMLElement>("[data-col]");
    if (col && !col.querySelector("[data-item]")) { add("text", col.dataset.col!, 0); return; }
    if (selected) select("");
    if (section) { // links and forms in a page being edited do nothing; its settings open instead
      e.preventDefault();
      e.stopPropagation();
      // An empty gallery is filled in its settings, which a phone's preview covers.
      send({ op: "open", id: section, ...(t.closest("[data-empty-gallery]") ? { show: true } : {}) });
    }
  }, true);
  document.addEventListener("dblclick", (e) => {
    const item = (e.target as Element).closest<HTMLElement>("[data-item]");
    if (item) type(item.dataset.item!);
  });
  document.addEventListener("keydown", (e) => {
    if (typing || (e.target as Element).closest?.("input, select, textarea")) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); return send({ op: e.shiftKey ? "redo" : "undo" }); }
    const at = (e.target as Element).closest?.<HTMLElement>("[data-item]");
    if (at && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); select(at.dataset.item!); bar.querySelector("button")?.focus(); return; }
    if (e.key === "Escape") { if (drag || lifting) drop(false); else select(""); }
    if (selected && (e.key === "Delete" || e.key === "Backspace") && !ui.contains(document.activeElement)) { e.preventDefault(); remove(selected); }
  });

  function photo(item: string, file: File): void {
    say("Adding your photo…");
    send({ op: "photo", item, file });
  }
  picker.addEventListener("change", () => {
    const file = picker.files?.[0];
    picker.value = "";
    if (file && selected) photo(selected, file);
  });
  let quiet = 0;
  function say(text: string): void {
    note.textContent = text;
    note.hidden = !text;
    clearTimeout(quiet);
    quiet = window.setTimeout(() => { note.hidden = true; }, 5000);
  }

  // ── Keeping the frame on the thing ────────────────────────────────────────
  function refresh(): void {
    const sec = over ? byData("section", over) : null;
    tab.hidden = !sec || !!drag?.ghost || !!lifting;
    if (sec) {
      const r = sec.getBoundingClientRect();
      const top = Math.max(r.top + 6 * k, 6 * k);
      tab.hidden ||= r.bottom < 60 * k || r.top > innerHeight;
      Object.assign(tab.style, { right: `${innerWidth - Math.min(r.right, document.documentElement.clientWidth) + 6 * k}px`, top: `${top}px` });
    }
    const node = selected ? byData("item", selected) : null;
    outline.hidden = bar.hidden = !node || !!drag?.ghost || !!lifting;
    for (const n of document.querySelectorAll<HTMLElement>("[data-item]:not([tabindex])")) n.tabIndex = 0;
    if (node) {
      const r = node.getBoundingClientRect();
      Object.assign(outline.style, { left: `${r.left - 4}px`, top: `${r.top - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` });
      if (!sheet()) {
        const h = bar.offsetHeight * k;
        const w = bar.offsetWidth * k;
        const left = Math.max(8, Math.min(r.left, innerWidth - w - 8));
        // Above the part, else below it, else along the bottom - never over the section's own tab.
        const t = tab.hidden ? null : tab.getBoundingClientRect();
        const free = (y: number) => y > 4 && y + h < innerHeight - 4 && !(t && y < t.bottom && y + h > t.top && left < t.right && left + w > t.left);
        const top = [r.top - h - 12, r.bottom + 12].find(free) ?? innerHeight - h - 8;
        Object.assign(bar.style, { left: `${left}px`, top: `${top}px` });
      } else bar.style.left = bar.style.top = "";
    }
    // Column edges, where a row has more than one column side by side.
    const want: string[] = [];
    for (const row of document.querySelectorAll<HTMLElement>("[data-row]")) {
      const cols = [...row.querySelectorAll<HTMLElement>(":scope > [data-col]")];
      cols.slice(0, -1).forEach((c, i) => {
        const a = c.getBoundingClientRect();
        const b = cols[i + 1].getBoundingClientRect();
        if (b.top < a.bottom - 4 && b.left >= a.right - 1) want.push(`<div data-edge="${esc(row.dataset.row!)}" data-at="${i}" title="Drag to change the widths" style="left:${(a.right + b.left) / 2 - 7}px;top:${a.top}px;height:${a.height}px"></div>`);
      });
    }
    const html = want.join("");
    if (edges.dataset.now !== html) { edges.dataset.now = html; edges.innerHTML = html; }
  }
  /** On a narrow page the controls sit along the bottom, clear of what they change. */
  const sheet = () => innerWidth <= 640;
  let seek = ""; // a part to show, once the page it is on is drawn
  function find(): void {
    const node = seek ? byData("item", seek) : null;
    if (!node) return;
    node.scrollIntoView({ block: "center" });
    const id = seek;
    seek = "";
    select(id);
  }
  function view(v: { scale?: number; page?: string; item?: string }): void {
    if (v.scale) k = 1 / v.scale;
    ui.style.setProperty("--k", String(k));
    ui.style.setProperty("--room", `${(innerWidth - 16) / k}px`);
    if (v.page && v.page !== slugNow()) { over = ""; select(""); location.hash = v.page; }
    if (typeof v.item === "string") seek = v.item;
    find();
    refresh();
  }
  line.hidden = outline.hidden = bar.hidden = tab.hidden = note.hidden = true;
  addEventListener("scroll", refresh, { passive: true });
  addEventListener("resize", refresh);
  setInterval(() => { if (!drag && !typing && !resizing && !lifting) { find(); refresh(); } }, 400);
  document.body.classList.add("wle-on");
  view({});
  return {
    view, say,
    redrawn() {
      if (typing) return;
      note.hidden = true;
      build();
      refresh();
    },
  };
}
