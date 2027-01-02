<script lang="ts">
  /** For a design somebody was sent, which can become the new look of a website they already have, and for changes of their own kept apart from one. */
  import { tick } from "svelte";
  import type { MySiteRecord } from "./types.js";

  interface Props {
    /** Their websites that are online. */
    sites: MySiteRecord[];
    /** Changes of their own, and `sites` is the website they were made to. */
    own: boolean;
    /** Swarm hash -> the WoCo name pointed at it. */
    nameOf: (rec: MySiteRecord) => string | null;
    /** Their list was read; until then `sites` says nothing. */
    listed: boolean;
    /** This device holds changes to it that are not online. */
    unsaved: (rec: MySiteRecord) => boolean;
    /** How often Publish was pressed without this being settled. */
    urge: number;
    /** They want a second website: publishes. */
    onsecond: () => void;
    /** Signs in if need be and reads the list. Throws words to show. */
    onlist: () => Promise<void>;
    /** Throws words to show. */
    onpick: (rec: MySiteRecord) => Promise<void>;
  }
  let { sites, own, nameOf, listed, unsaved, urge, onsecond, onlist, onpick }: Props = $props();

  let asked = $state(false);
  let busy = $state("");
  let problem = $state("");

  let heading = $state<HTMLElement | undefined>();
  $effect(() => { if (urge > 0) void tick().then(() => { heading?.focus({ preventScroll: true }); heading?.scrollIntoView({ block: "center" }); }); });

  async function ask() {
    busy = "list";
    problem = "";
    try { await onlist(); asked = true; }
    catch (err) { problem = err instanceof Error ? err.message : ""; }
    finally { busy = ""; }
  }
  async function pick(rec: MySiteRecord) {
    busy = rec.siteId;
    problem = "";
    try { await onpick(rec); }
    catch (err) { problem = err instanceof Error && err.message ? err.message : "That website could not be opened. Please try again."; }
    finally { busy = ""; }
  }
</script>

{#if own ? sites.length > 0 : !(listed && sites.length === 0 && !asked)}
  <section class="note" class:urge={urge > 0} aria-labelledby="place-heading">
    <h2 id="place-heading" tabindex="-1" bind:this={heading}>{own ? "These are changes you made to your website" : urge > 0 ? "Which website is this design for?" : "Already have a website on WoCo?"}</h2>
    {#if own || (asked && listed) || (urge > 0 && sites.length > 0)}
      {#if sites.length === 0}
        <p>This account has no website online. Publish this one as your first.</p>
      {:else}
        <p>{own ? "They were kept here when another design took its place, and they are not online. Put them back, and people see them once you press Publish." : `${urge > 0 ? `You already have ${sites.length === 1 ? "a website" : "websites"} online. To give ${sites.length === 1 ? "it" : "one of them"} this design, choose it here.` : "Choose the one this design is for."} It keeps its address and its events. Its look, name and pages change when you press Publish, and people see the old ones until then.`}</p>
        <ul>
          {#each sites as rec (rec.siteId)}
            <li>
              <span>{rec.brandName}{#if nameOf(rec)}<span class="address">{nameOf(rec)}</span>{/if}{#if unsaved(rec)}<span class="address">{own ? "The design waiting there now will be kept too, as a separate design." : "You have changes to it that are not online. They will be kept as a separate design, and you can put them back later."}</span>{/if}</span>
              <button type="button" disabled={!!busy} onclick={() => pick(rec)}>{busy === rec.siteId ? "One moment…" : own ? "Put them back" : "Use it here"}</button>
            </li>
          {/each}
        </ul>
        {#if urge > 0}<button type="button" disabled={!!busy} onclick={onsecond}>Publish it as another website</button>{/if}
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
  .urge { border-color: var(--accent); }
  h2 { margin: 0; font-size: 0.9375rem; font-weight: 700; color: var(--text); }
  h2:focus { outline: none; }
  p { margin: 0; }
  ul { width: 100%; margin: 0; padding: 0; list-style: none; }
  li span { flex: 1 1 12rem; min-width: 0; }
  li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem 1rem; padding: 0.625rem 0; border-top: 1px solid var(--border); color: var(--text); overflow-wrap: anywhere; }
  .address { display: block; font-size: 0.8125rem; color: var(--text-muted); }
  button { min-height: 2.25rem; padding: 0 0.875rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }
  button:disabled { opacity: 0.6; }
  .problem { color: var(--warning); }
  @media (pointer: coarse) { button { min-height: 2.75rem; } }
</style>
