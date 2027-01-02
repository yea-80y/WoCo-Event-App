<script lang="ts">
  /**
   * Under a change the organiser just saved: that it is saved, and whether their published pages say
   * it too. Whoever shows it asks for the look itself (`pageRefresh.now()`).
   */
  import { onMount } from "svelte";
  import { pageRefresh } from "./page-refresh.svelte.js";
  import { lineWords, SLOW } from "./pages-words.js";
  import UpdatePages from "./UpdatePages.svelte";

  interface Props {
    said?: string;
    /** When no published page shows it, or that could not be told yet. */
    otherwise?: string;
  }
  let { said = "", otherwise = "" }: Props = $props();

  onMount(pageRefresh.line);
  const status = $derived(pageRefresh.status);
</script>

<div class="line" class:behind={status?.kind === "behind"}>
  <p role="status">{said} {lineWords(status, pageRefresh.slow ? SLOW : otherwise)}</p>
  {#if status?.kind === "behind"}
    <UpdatePages pages={status.pages} inline />
  {/if}
</div>

<style>
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
    color: var(--pages-line, var(--accent-text));
    font-size: 0.8125rem;
    line-height: 1.5;
  }
  .behind { color: var(--text); }
  p { margin: 0; }
</style>
