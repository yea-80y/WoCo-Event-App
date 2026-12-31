<script lang="ts">
  /**
   * At the top of the organiser pages, when published pages could not be brought up to date by
   * themselves. Visitors see the live event all along; this is about what a search engine or a shared
   * link's preview reads.
   */
  import { untrack } from "svelte";
  import { router } from "../../router/router.svelte.js";
  import { pageRefresh } from "./page-refresh.svelte.js";
  import { lineWords, pagesWords, STILL_OLD } from "./pages-words.js";
  import UpdatePages from "./UpdatePages.svelte";
  import type { StuckPage } from "./refresh-run.js";

  /** Nothing may move under the hand of whoever is further down the page: it comes at the top, or on the next one. */
  let shown = $state(false);
  let done = $state("");
  let onPage = untrack(() => router.params);
  $effect(() => {
    const another = router.params !== onPage;
    onPage = router.params;
    if (another) done = "";
    if (pageRefresh.notice.length === 0) {
      // By the button or by themselves: what was here to read says how it ended.
      untrack(() => { if (shown && pageRefresh.status?.kind === "updated") done = lineWords(pageRefresh.status); });
      shown = false;
      return;
    }
    const look = () => { if (another || window.scrollY < 8) shown = true; };
    look();
    window.addEventListener("scroll", look, { passive: true });
    return () => { window.removeEventListener("scroll", look); };
  });

  const pages = $derived<StuckPage[]>(shown ? pageRefresh.notice : []);
  const people = $derived(pages.length === 1 && pages[0]!.name ? pages[0]!.name : `your ${pagesWords(pages).what}`);
  const it = $derived(pages.length === 1 ? "it" : "them");
</script>

<!-- There from the start, so a screen reader hears what is put into it. -->
<p class="sr-only" role="status">{pages.length > 0 ? `${STILL_OLD}.` : done}</p>
{#if pages.length > 0}
  <section class="notice" aria-labelledby="pages-notice">
    <h2 id="pages-notice">{STILL_OLD}</h2>
    <p>People who open {people} see the latest. Update {it} so Google and shared links do too.</p>
    <div class="actions">
      <UpdatePages {pages} />
      <button class="btn btn--text" onclick={pageRefresh.putOff}>{pageRefresh.slow ? "Close" : "Later"}</button>
    </div>
  </section>
{:else if done}
  <p class="notice done" aria-hidden="true">{done}</p>
{/if}

<style>
  .notice {
    margin-bottom: 1.5rem;
    padding: 1rem 1.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    color: var(--text-secondary);
    font-size: 0.875rem;
    line-height: 1.5;
  }
  h2 { margin: 0; color: var(--text); font-size: 0.9375rem; font-weight: 600; line-height: 1.4; }
  p { margin: 0.25rem 0 0; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; margin-top: 0.75rem; }
  .done { margin-top: 0; color: var(--accent-text); }
</style>
