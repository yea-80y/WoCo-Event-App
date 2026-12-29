<script lang="ts">
  import { LAYOUT_COLOURS, layoutId, type LayoutColumn, type LayoutRow, type LayoutSection } from "@woco/shared";

  // The block's own settings, beside the preview. What is inside it is edited on the preview itself.
  interface Props {
    section: LayoutSection;
    onpatch: (patch: Record<string, unknown>) => void;
    /** Keeps or uploads a photo and gives its reference; throws words to show. */
    addPhoto: (file: File) => Promise<string>;
  }
  let { section, onpatch, addPhoto }: Props = $props();

  const START = [
    { name: "One column", widths: [12] },
    { name: "Two halves", widths: [6, 6] },
    { name: "Wide + narrow", widths: [8, 4] },
    { name: "Narrow + wide", widths: [4, 8] },
    { name: "Three", widths: [4, 4, 4] },
    { name: "Four", widths: [3, 3, 3, 3] },
  ];
  const plain = () => $state.snapshot(section.rows) as LayoutRow[];
  const save = (rows: LayoutRow[]) => onpatch({ rows });
  const newColumn = (width: number): LayoutColumn => ({ id: layoutId(), width, items: [] });

  /** Fewer columns: what was in the ones that go joins the last one kept. */
  function shape(r: number, widths: number[]) {
    const rows = plain();
    const old = rows[r].columns;
    const kept = widths.map((w, i) => (old[i] ? { ...old[i], width: w } : newColumn(w)));
    kept[kept.length - 1].items = [...kept[kept.length - 1].items, ...old.slice(widths.length).flatMap((c) => c.items)];
    rows[r].columns = kept;
    save(rows);
  }
  function moveRow(r: number, by: number) {
    const rows = plain();
    const [row] = rows.splice(r, 1);
    rows.splice(r + by, 0, row);
    save(rows);
  }
  let error = $state("");
  async function photo(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    error = "";
    try { onpatch({ bgImageRef: await addPhoto(file) }); }
    catch (err) { error = err instanceof Error && err.message ? err.message : "Could not add that photo"; }
  }
  const NAMES: Record<string, string> = { bg: "Background", text: "Text", muted: "Muted", accent: "Accent", card: "Card", border: "Line" };
</script>

<div class="lp">
  <p class="tip">Click anything in this block on the preview to change it. Drag it to move it (on a phone, press and hold first), double-click to type, drag between columns to change their width.</p>

  <div class="grid">
    <label>Width
      <select value={section.width ?? "normal"} onchange={(e) => onpatch({ width: e.currentTarget.value })}>
        <option value="narrow">Narrow</option><option value="normal">Normal</option><option value="wide">Wide</option><option value="full">Edge to edge</option>
      </select>
    </label>
    <label>Height
      <select value={section.height ?? "auto"} onchange={(e) => onpatch({ height: e.currentTarget.value })}>
        <option value="auto">Fits what's in it</option><option value="tall">Tall</option><option value="screen">Full screen</option>
      </select>
    </label>
    <label>Background
      <select value={section.bg ?? ""} onchange={(e) => onpatch({ bg: e.currentTarget.value || undefined })}>
        <option value="">None</option>
        {#each LAYOUT_COLOURS as t}<option value={t}>{NAMES[t]}</option>{/each}
        {#if section.bg?.startsWith("#")}<option value={section.bg}>{section.bg}</option>{/if}
      </select>
    </label>
    <label>Any colour
      <input type="color" value={section.bg?.startsWith("#") ? section.bg : "#222222"} onchange={(e) => onpatch({ bg: e.currentTarget.value })} />
    </label>
  </div>
  <div class="line">
    <label class="file">{section.bgImageRef ? "Change background photo" : "Add background photo"}<input type="file" accept="image/*" onchange={photo} /></label>
    {#if section.bgImageRef}
      <button type="button" onclick={() => onpatch({ bgImageRef: undefined })}>Remove photo</button>
      <label class="shade">Darken <input type="range" min="0" max="90" value={section.shade ?? 45} onchange={(e) => onpatch({ shade: Number(e.currentTarget.value) })} /></label>
    {/if}
  </div>
  {#if error}<p class="err">{error}</p>{/if}

  {#each section.rows as row, r (row.id)}
    <fieldset>
      <legend>Row {r + 1}</legend>
      <div class="starts">
        {#each START as s}
          <button type="button" class="start" title={s.name} aria-label={s.name} aria-pressed={s.widths.join() === row.columns.map((c) => c.width).join()} onclick={() => shape(r, s.widths)}>
            {#each s.widths as w}<i style:flex={w}></i>{/each}
          </button>
        {/each}
      </div>
      <div class="line">
        <button type="button" disabled={r === 0} onclick={() => moveRow(r, -1)} aria-label="Move row up">↑</button>
        <button type="button" disabled={r === section.rows.length - 1} onclick={() => moveRow(r, 1)} aria-label="Move row down">↓</button>
        <button type="button" disabled={section.rows.length === 1} onclick={() => save(plain().filter((_, i) => i !== r))}>Delete row</button>
      </div>
    </fieldset>
  {/each}
  <button type="button" onclick={() => save([...plain(), { id: layoutId(), columns: [newColumn(6), newColumn(6)] }])}>Add a row</button>
</div>

<style>
  .lp { display: grid; gap: 0.875rem; font-size: 0.875rem; }
  .tip { margin: 0; color: var(--text-secondary); line-height: 1.5; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; }
  label { display: grid; gap: 0.3rem; color: var(--text-secondary); }
  select, button, input[type="color"], .file { min-height: 2.25rem; padding: 0.35rem 0.7rem; font: inherit; color: var(--text); background: var(--bg-surface); border: 1px solid var(--border); border-radius: var(--radius-sm); }
  input[type="color"] { width: 100%; padding: 0.2rem; }
  button, .file { cursor: pointer; } button:hover:not(:disabled), .file:hover { border-color: var(--accent); } button:disabled { opacity: 0.4; }
  .file { display: inline-flex; align-items: center; } .file input { position: absolute; width: 1px; opacity: 0; }
  .line { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; } .shade { display: flex; align-items: center; }
  .err { margin: 0; color: var(--error); }
  fieldset { display: grid; gap: 0.6rem; margin: 0; padding: 0.7rem; border: 1px solid var(--border); border-radius: var(--radius-sm); } legend { padding: 0 0.3rem; color: var(--text-secondary); }
  .starts { display: grid; grid-template-columns: repeat(auto-fill, minmax(4rem, 1fr)); gap: 0.4rem; }
  .start { display: flex; gap: 3px; height: 2.25rem; padding: 0.35rem; } .start i { background: var(--text-muted); border-radius: 2px; opacity: 0.55; }
  .start[aria-pressed="true"] { border-color: var(--accent); } .start[aria-pressed="true"] i { background: var(--accent); opacity: 1; }
</style>
