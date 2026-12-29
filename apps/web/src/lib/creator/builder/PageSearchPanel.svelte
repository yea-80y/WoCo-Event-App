<script lang="ts">
  import { canonicalPageUrl, pageExcerpt, pagePath, type Page, type Site } from "@woco/shared";
  /** One page's title and description for search engines and shared links, with how they will look. */
  let { site, page = $bindable() }: { site: Site; page: Page } = $props();

  const home = $derived(page.slug === "/");
  const path = $derived(pagePath(page.slug));
  const brand = $derived(site.theme.brandName?.trim() || "WoCo Site");
  const title = $derived(home || !page.title.trim() ? brand : page.title.includes(brand) ? page.title : `${page.title} | ${brand}`);
  const written = $derived((home ? site.theme.siteDescription?.trim() : "") || pageExcerpt(site, page));
  const address = $derived((canonicalPageUrl(site.subEnsLabel, path ?? "") ?? `https://your-address/${path ?? ""}`).replace(/^https:\/\//, ""));
</script>

<details class="search">
  <summary>Search and sharing</summary>
  <div class="body">
    {#if !home}
      <label><span>Page title</span><input type="text" maxlength="120" bind:value={page.title} /></label>
    {/if}
    <label>
      <span>Description</span>
      <textarea rows="3" maxlength="300" placeholder={written || "One or two sentences about this page"}
        value={page.metaDescription ?? ""} oninput={(e) => { page.metaDescription = e.currentTarget.value || undefined; }}></textarea>
    </label>
    <p class="hint">{page.metaDescription ? "About 155 characters show in search results." : "Left empty, it uses the start of what the page says."}</p>
    <div class="result" aria-label="How this page may look in search results">
      <span class="address">{address}</span>
      <span class="title">{title}</span>
      <span class="text">{page.metaDescription || written || "Add some words to this page."}</span>
    </div>
    {#if path === null}
      <p class="hint">This page has no address of its own, so search engines see it as part of the home page. Add it again as a new page to give it one.</p>
    {/if}
  </div>
</details>

<style>
  .search { margin-bottom: 1rem; border: 1px solid var(--border); border-radius: var(--radius-sm); }
  summary { padding: 0.65rem 0.9rem; cursor: pointer; font-size: 0.85rem; color: var(--text-secondary); }
  summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .body { padding: 0 0.9rem 0.9rem; display: grid; gap: 0.75rem; }
  label { display: grid; gap: 0.3rem; font-size: 0.8rem; color: var(--text-secondary); }
  input, textarea { width: 100%; padding: 0.5rem 0.6rem; font: inherit; font-size: 0.875rem; color: var(--text-primary); background: var(--bg-base); border: 1px solid var(--border); border-radius: var(--radius-sm); resize: vertical; }
  .hint { margin: 0; font-size: 0.75rem; color: var(--text-muted); }
  .result { display: grid; gap: 0.2rem; padding: 0.75rem; background: var(--bg-surface); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
  .address { font-size: 0.75rem; color: var(--text-muted); }
  .title { font-size: 1rem; color: var(--accent-text); }
  .text { font-size: 0.8rem; color: var(--text-secondary); }
</style>
