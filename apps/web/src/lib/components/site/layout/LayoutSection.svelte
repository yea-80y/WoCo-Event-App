<script lang="ts">
  import { siteLink } from "../site-links.js";
  import { safeHref, type LayoutColumn, type LayoutItem, type LayoutSection } from "@woco/shared";
  import { renderMarkdown } from "../sections/render-markdown.js";
  import { safeImageUrl } from "../site-image-url.svelte.js";
  import { css, inkOn } from "./draw.js";
  import { fontStack } from "./fonts.js";

  interface Props {
    section: LayoutSection;
    gatewayUrl: string;
    /** In the builder: empty photo boxes and buttons without a link show, so they can be filled in. */
    editing?: boolean;
  }
  let { section, gatewayUrl, editing = false }: Props = $props();

  const src = (ref?: string) => safeImageUrl(gatewayUrl, ref);
  const photo = (ref?: string) => (src(ref) ? `url(${src(ref)})` : undefined);
  const lean = (t?: number) => (t ? `rotate(${Math.max(-8, Math.min(8, Number(t) || 0))}deg)` : undefined);
  const WEIGHT: Record<string, number> = { light: 300, normal: 400, bold: 700, black: 900 };
  const MARK: Record<string, string> = { arrow: "\u203a", dot: "\u2022", star: "\u2605", slash: "/", none: "" };
  const share = (c: LayoutColumn) => Math.max(1, Math.min(12, Math.round(Number(c.width) || 1)));
</script>

{#snippet draw(item: LayoutItem)}
  {#if item.kind === "heading"}
    <h2
      class="h h-{item.size}" class:upper={item.upper} class:outline={item.outline} class:tight={item.tight}
      style:color={css(item.colour, "inherit")} style:font-family={item.font ? fontStack(item.font) : undefined}
      style:font-weight={WEIGHT[item.weight ?? "bold"]} style:transform={lean(item.tilt)}
      data-item={item.id}
    >{item.text}</h2>
  {:else if item.kind === "text"}
    <!-- renderMarkdown escapes everything first and writes only bare tags. -->
    <div
      class="t t-{item.size ?? 'md'}" class:upper={item.upper}
      style:color={css(item.colour, "inherit")} style:font-family={item.font ? fontStack(item.font) : undefined}
      data-item={item.id}
    >{@html renderMarkdown(item.text)}</div>
  {:else if item.kind === "image"}
    {#if src(item.ref)}
      <img
        class="i i-{item.shape}" class:rounded={item.corners === "rounded"} style:transform={lean(item.tilt)}
        src={src(item.ref)} alt={item.alt} loading="lazy" draggable="false" data-item={item.id}
      />
    {:else if editing}
      <button type="button" class="i i-{item.shape} empty" class:rounded={item.corners === "rounded"} style:transform={lean(item.tilt)} data-item={item.id} data-empty-photo={item.id}>
        <span>Add photo{item.alt ? `: ${item.alt}` : ""}</span>
      </button>
    {/if}
  {:else if item.kind === "button"}
    {@const href = safeHref(item.href)}
    {@const fill = css(item.colour, "var(--accent)")}
    {#if href || editing}
      <a
        class="b b-{item.look ?? 'solid'} b-{item.size ?? 'md'} s-{item.shape ?? 'theme'} shadow-{item.shadow ?? 'none'}" class:upper={item.upper} class:wide={item.wide}
        href={siteLink(href || "#/")} style:--fill={fill} style:--ink={!item.colour || item.colour === "accent" ? "var(--accent-ink)" : item.colour === "text" ? "var(--bg)" : item.colour.startsWith("#") ? inkOn(item.colour) : "var(--text)"}
        style:font-family={item.font ? fontStack(item.font) : undefined} style:transform={lean(item.tilt)} data-item={item.id}
      >{item.label}</a>
    {/if}
  {:else if item.kind === "line"}
    <hr class="l" style:background={css(item.colour, "var(--border)")} style:height="{Math.max(1, Math.min(12, Number(item.thick) || 1))}px" data-item={item.id} />
  {:else if item.kind === "ticker"}
    <div class="k k-{item.size ?? 'lg'}" class:upper={item.upper} style:color={css(item.colour, "inherit")} style:font-family={item.font ? fontStack(item.font) : undefined} data-item={item.id}>
      <div class="belt" style:--secs="{Math.max(14, item.words.join('').length * 0.55)}s">
        <!-- Drawn twice so the loop has no gap; read out once. -->
        {#each [0, 1] as half}
          <span class="half" aria-hidden={half === 1}>
            {#each Array(Math.max(1, Math.ceil(8 / item.words.length))) as _, again}{#each item.words as w}<span aria-hidden={again > 0}>{w}</span><i aria-hidden="true" style:color={css(item.accent, "var(--accent)")}>{MARK[item.between ?? "arrow"]}</i>{/each}{/each}
          </span>
        {/each}
      </div>
    </div>
  {:else if item.kind === "space"}
    <div class="sp sp-{item.size}" data-item={item.id}></div>
  {/if}
{/snippet}

<section
  class="layout w-{section.width ?? 'normal'} height-{section.height ?? 'auto'} pad-{section.spacing ?? 'default'}"
  class:photo={!!section.bgImageRef}
  style:background-color={css(section.bg) || undefined} style:background-image={photo(section.bgImageRef)}
  style:--shade={section.bgImageRef ? `rgb(0 0 0 / ${Math.max(0, Math.min(90, Number(section.shade ?? 45)))}%)` : undefined}
  data-layout={section.id}
>
  <div class="rows">
    {#each section.rows as row (row.id)}
      <div class="row gap-{row.gap ?? 'md'}" style:--cols={row.columns.map((c) => `minmax(0,${share(c)}fr)`).join(" ")} data-row={row.id}>
        {#each row.columns as col (col.id)}
          <div
            class="col a-{col.align ?? 'left'} v-{col.valign ?? 'top'} p-{col.pad ?? (col.bg || col.bgImageRef || col.border ? 'md' : 'none')}"
            class:bordered={col.border} class:rounded={col.corners === "rounded"}
            style:background-color={css(col.bg) || undefined} style:background-image={photo(col.bgImageRef)}
            data-col={col.id}
          >
            {#each col.items as item (item.id)}{@render draw(item)}{/each}
          </div>
        {/each}
      </div>
    {/each}
  </div>
</section>

<style>
  .layout { position: relative; color: var(--text); background-size: cover; background-position: center; display: flex; flex-direction: column; justify-content: center; font-synthesis: none; }
  .layout.photo::before { content: ""; position: absolute; inset: 0; background: var(--shade); }
  .pad-compact { padding-block: 1.25rem; } .pad-default { padding-block: clamp(2.5rem, 6vw, 4.5rem); } .pad-spacious { padding-block: clamp(4rem, 11vw, 9rem); }
  .height-tall { min-height: 70vh; } .height-screen { min-height: calc(100vh - 66px); }
  .rows { position: relative; width: 100%; margin-inline: auto; padding-inline: clamp(1.25rem, 4vw, 3rem); display: grid; gap: clamp(1.25rem, 3vw, 2.5rem); }
  .w-narrow .rows { max-width: 760px; } .w-normal .rows { max-width: 1120px; } .w-wide .rows { max-width: 1440px; }
  .w-full .rows { padding-inline: 0; gap: 0; } .w-full.pad-compact { padding-block: 0; }

  /* Edge to edge is for photos and colour: words keep a margin. */
  .w-full .col.p-none:has(> :not(.i, .k, .l, .sp)) { padding-inline: clamp(1.25rem, 4vw, 3rem); }
  .col:has(> .k) { padding-inline: 0; }

  .row { display: grid; grid-template-columns: var(--cols); }
  .gap-none { gap: 0; } .gap-sm { gap: 0.75rem; } .gap-md { gap: clamp(1rem, 2.5vw, 2rem); } .gap-lg { gap: clamp(1.5rem, 6vw, 5rem); }
  .col { display: flex; flex-direction: column; gap: 1rem; min-width: 0; min-height: 1.5rem; background-size: cover; background-position: center; }
  .p-sm { padding: 0.75rem; } .p-md { padding: clamp(1.1rem, 2.5vw, 1.75rem); } .p-lg { padding: clamp(1.75rem, 6vw, 4.5rem); }
  .a-left { align-items: flex-start; text-align: left; } .a-center { align-items: center; text-align: center; } .a-right { align-items: flex-end; text-align: right; }
  .v-middle { justify-content: center; } .v-bottom { justify-content: flex-end; }
  .bordered { border: 1px solid var(--border); } .rounded { border-radius: var(--radius-lg); }

  .h { margin: 0; line-height: 1.08; letter-spacing: -0.015em; max-width: 100%; overflow-wrap: break-word; text-wrap: balance; font-family: var(--font-heading, inherit); }
  .h-sm { font-size: 1.25rem; line-height: 1.25; } .h-md { font-size: clamp(1.5rem, 3vw, 2rem); } .h-lg { font-size: clamp(2rem, 5vw, 3.25rem); }
  .h-xl { font-size: clamp(2.6rem, 8vw, 5.5rem); } .h-huge { font-size: clamp(3.4rem, 15vw, 12rem); }
  .tight { line-height: 0.88; letter-spacing: -0.035em; }
  .outline { -webkit-text-stroke: 0.022em currentColor; -webkit-text-fill-color: transparent; }
  .upper { text-transform: uppercase; }

  .t { max-width: 68ch; line-height: 1.6; } .t-sm { font-size: 0.875rem; } .t-md { font-size: 1.0625rem; } .t-lg { font-size: clamp(1.15rem, 2vw, 1.4rem); line-height: 1.5; }
  .t :global(p) { margin: 0 0 0.8em; } .t :global(:last-child) { margin-bottom: 0; } .t :global(h1), .t :global(h2), .t :global(h3) { margin: 0 0 0.4em; line-height: 1.2; }

  .i { display: block; width: 100%; height: auto; object-fit: cover; }
  .i-square { aspect-ratio: 1; } .i-wide { aspect-ratio: 16 / 9; } .i-tall { aspect-ratio: 3 / 4; } .i-banner { aspect-ratio: 3 / 1; }
  .i-circle { aspect-ratio: 1; border-radius: 50%; max-width: 22rem; }
  .i.rounded:not(.i-circle) { border-radius: var(--radius-lg); }
  .empty { min-height: 7rem; display: grid; place-items: center; padding: 1rem; color: inherit; font: inherit; font-size: 0.875rem; border: 1.5px dashed currentColor; opacity: 0.7; background: none; cursor: pointer; }
  .empty.i-natural { aspect-ratio: 4 / 3; } .empty:hover { opacity: 1; } .empty span { max-width: 24ch; }

  .b { display: inline-block; font-weight: 600; line-height: 1.2; text-align: center; text-decoration: none; border: 2px solid var(--fill); transition: filter 0.15s, translate 0.15s, box-shadow 0.15s; }
  .b:hover { text-decoration: none; filter: brightness(1.08); }
  .b-solid { background: var(--fill); color: var(--ink); } .b-outline { color: var(--fill); }
  .b-underline { color: var(--fill); border-width: 0 0 2px; }
  .b-sm { padding: 0.55rem 1.1rem; font-size: 0.875rem; } .b-md { padding: 0.8rem 1.8rem; } .b-lg { padding: 1.1rem 2.6rem; font-size: 1.2rem; }
  .b-underline { padding-inline: 0; }
  .s-square { border-radius: 0; } .s-theme { border-radius: var(--radius-sm); } .s-rounded { border-radius: 10px; } .s-pill { border-radius: 99px; } .b-underline { border-radius: 0; }
  .shadow-soft { box-shadow: 0 10px 28px rgb(0 0 0 / 28%); } .shadow-hard { box-shadow: 5px 5px 0 var(--text); } .shadow-hard:hover { translate: 3px 3px; box-shadow: 2px 2px 0 var(--text); }
  .wide { width: 100%; }
  .k { width: 100%; overflow: hidden; font-family: var(--font-heading, inherit); line-height: 1.1; white-space: nowrap; }
  .k-md { font-size: 1.5rem; } .k-lg { font-size: clamp(2rem, 5vw, 3.5rem); } .k-xl { font-size: clamp(2.8rem, 8vw, 6rem); }
  .belt { display: flex; width: max-content; animation: slide var(--secs) linear infinite; } .k:hover .belt { animation-play-state: paused; }
  .half { display: flex; } .half > span { padding-inline: 0.35em; } .half i { font-style: normal; }
  @keyframes slide { to { transform: translateX(-50%); } }
  .l { width: 100%; border: 0; margin: 0; } .sp-sm { height: 1rem; } .sp-md { height: 2.5rem; } .sp-lg { height: 5rem; }

  @media (max-width: 640px) {
    .row { grid-template-columns: minmax(0, 1fr); }
    .w-full .rows { gap: 0; }
  }
  @media (prefers-reduced-motion: reduce) { .b { transition: none; } .belt { animation: none; } }
</style>
