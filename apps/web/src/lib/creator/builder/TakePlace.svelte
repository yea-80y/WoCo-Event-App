<script lang="ts">
  /** For a design somebody was sent: it can become the new look of a website they already have. */
  import type { MySiteRecord } from "./types.js";

  interface Props {
    /** Their websites that are online. */
    sites: MySiteRecord[];
    /** Swarm hash -> the WoCo name pointed at it. */
    nameOf: (rec: MySiteRecord) => string | null;
    /** Their list was read; until then `sites` says nothing. */
    listed: boolean;
    /** Signs in if need be and reads the list. */
    onlist: () => Promise<void>;
    /** Throws words to show. */
    onpick: (rec: MySiteRecord) => Promise<void>;
  }
  let { sites, nameOf, listed, onlist, onpick }: Props = $props();

  let asked = $state(false);
  let busy = $state("");
  let problem = $state("");

  async function ask() {
    busy = "list";
    try { await onlist(); asked = true; } finally { busy = ""; }
  }
  async function pick(rec: MySiteRecord) {
    busy = rec.siteId;
    problem = "";
    try { await onpick(rec); }
    catch (err) { problem = err instanceof Error && err.message ? err.message : "That website could not be opened. Please try again."; }
    finally { busy = ""; }
  }
</script>

{#if !(listed && sites.length === 0 && !asked)}
  <section class="note" aria-labelledby="place-heading">
    <h2 id="place-heading">Already have a website on WoCo?</h2>
    {#if asked && listed}
      {#if sites.length === 0}
        <p>This account has no website online. Publish this one as your first.</p>
      {:else}
        <p>Choose the one this design is for. It keeps its address and its events, and people see the old design until you press Publish.</p>
        <ul>
          {#each sites as rec (rec.siteId)}
            <li>
              <span>{rec.brandName}{#if nameOf(rec)}<span class="address">{nameOf(rec)}</span>{/if}</span>
              <button type="button" disabled={!!busy} onclick={() => pick(rec)}>{busy === rec.siteId ? "One moment…" : "Use it here"}</button>
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      <p>You can use this design for it instead of making a second one.</p>
      <button type="button" disabled={!!busy} onclick={ask}>{busy ? "One moment…" : "Choose which website"}</button>
    {/if}
    {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
  </section>
{/if}

<style>
  .note {
    display: flex; flex-direction: column; align-items: flex-start; gap: 0.625rem; margin: 1rem 1.25rem 0; padding: 0.875rem 1rem;
    border: 1px solid var(--border); border-radius: var(--radius-md); font-size: 0.875rem; line-height: 1.5; color: var(--text-secondary);
  }
  h2 { margin: 0; font-size: 0.9375rem; font-weight: 700; color: var(--text); }
  p { margin: 0; }
  ul { width: 100%; margin: 0; padding: 0; list-style: none; }
  li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem 1rem; padding: 0.625rem 0; border-top: 1px solid var(--border); color: var(--text); overflow-wrap: anywhere; }
  .address { display: block; font-size: 0.8125rem; color: var(--text-muted); }
  button { min-height: 2.25rem; padding: 0 0.875rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }
  button:disabled { opacity: 0.6; }
  .problem { color: var(--warning); }
  @media (pointer: coarse) { button { min-height: 2.75rem; } }
</style>
