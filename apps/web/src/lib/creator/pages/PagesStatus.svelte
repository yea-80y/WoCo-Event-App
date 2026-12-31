<script lang="ts">
  /**
   * One line over the organiser pages while their published pages are brought up to date, and a
   * button when that needs the organiser. Visitors see the live event all along; this is about what
   * a search engine or a shared link's preview reads.
   */
  import { auth } from "../../auth/auth-store.svelte.js";
  import { pageRefresh } from "./page-refresh.svelte.js";
  import { pagesWords } from "./pages-words.js";

  const status = $derived(pageRefresh.status);
  const words = $derived(status && pagesWords(status.pages));
  let asking = $state(false);
  let refused = $state("");

  async function updateNow(): Promise<void> {
    asking = true;
    refused = "";
    try {
      await auth.ensureOrganiserUnlock();
      if (!(await auth.ensureSession())) return;
      // Opens the key this device signs pages with, for a sign-in that has not needed it yet.
      if (await auth.getContentFeedSigner()) pageRefresh.retry();
    } catch (e) {
      refused = e instanceof Error ? e.message : "Nothing was published.";
    } finally {
      asking = false;
    }
  }
</script>

{#if status && words}
  <div class="pages" class:behind={status.kind === "behind"} role="status">
    {#if status.kind === "updating"}
      <p>Updating your {words.what} with your latest event changes…</p>
    {:else if status.kind === "done"}
      <p>Your {words.what} {words.are} up to date.</p>
    {:else}
      <div>
        <p class="title">Your {words.what} {words.are} out of date</p>
        <p>Visitors still see your latest event details. Search results and shared links may show the old ones.</p>
        {#if refused || status.error}<p class="why">{refused || status.error}</p>{/if}
      </div>
      <div class="actions">
        <button class="btn btn--ghost" onclick={() => { pageRefresh.status = null; }} disabled={asking}>Not now</button>
        <button class="btn btn--primary" onclick={updateNow} disabled={asking}>{asking ? "Updating…" : "Update now"}</button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .pages {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin-top: 0.75rem;
    padding: 0.625rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    color: var(--text-secondary);
    font-size: 0.875rem;
  }
  .behind { padding-block: 0.875rem; }
  p { margin: 0; }
  .title { color: var(--text); font-weight: 600; font-size: 0.9375rem; }
  .why { margin-top: 0.25rem; color: var(--error); }
  .actions { display: flex; gap: 0.5rem; }
</style>
