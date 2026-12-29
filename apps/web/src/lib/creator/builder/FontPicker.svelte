<script lang="ts">
  import type { FontFamilyId, ThemeTokens } from "@woco/shared";
  import { FONTS, addFontFaces, fontStack } from "../../components/site/layout/fonts.js";

  let { theme = $bindable() }: { theme: ThemeTokens } = $props();
  addFontFaces();
  const list = Object.entries(FONTS) as [FontFamilyId, { label: string; mood: string }][];
  const now = $derived(theme.headingFont ?? theme.fontFamily);
</script>

<div class="fp">
  <p>Headings</p>
  <div class="list" role="group" aria-label="Heading font">
    {#each list as [id, f]}
      <button type="button" aria-pressed={now === id} onclick={() => { theme.headingFont = id; }}>
        <span class="big" style:font-family={fontStack(id)}>{theme.brandName || "Your name"}</span><span class="name">{f.label} · {f.mood}</span>
      </button>
    {/each}
  </div>
  <label>Everything else
    <select value={theme.fontFamily} onchange={(e) => { theme.fontFamily = e.currentTarget.value as FontFamilyId; }}>
      {#each list as [id, f]}<option value={id}>{f.label}</option>{/each}
    </select>
  </label>
</div>

<style>
  .fp { display: grid; gap: 0.6rem; } p { margin: 0; } p, label { color: var(--text-secondary); font-size: 0.875rem; } label { display: grid; gap: 0.35rem; }
  .list { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 0.5rem; max-height: 23rem; overflow: auto; padding: 2px; }
  button { display: grid; gap: 0.3rem; text-align: left; padding: 0.65rem 0.8rem; color: var(--text); background: var(--bg-surface); border: 1px solid var(--border); border-radius: var(--radius-sm); cursor: pointer; }
  button:hover, button[aria-pressed="true"] { border-color: var(--accent); }
  .big { font-size: 1.35rem; line-height: 1.15; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .name { font-size: 0.75rem; color: var(--text-secondary); }
  select { min-height: 2.4rem; padding: 0.4rem 0.7rem; font: inherit; color: var(--text); background: var(--bg-surface); border: 1px solid var(--border); border-radius: var(--radius-sm); }
</style>
