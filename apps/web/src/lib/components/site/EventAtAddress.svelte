<script lang="ts">
  /** Shown while an event's address is matched to the event, and when the site has no such event. */
  import { onMount } from "svelte";
  import { setNoIndex } from "../../seo/head.js";
  import { findEvent } from "./event-at-address.js";

  let { code, siteId, apiUrl, eventsHref, onfound }: {
    code: string; siteId: string; apiUrl: string; eventsHref: string;
    /** The visitor may have moved on by the time it is found: the code says which address this answers. */
    onfound: (code: string, eventId: string) => void;
  } = $props();

  let view = $state<"loading" | "none" | "failed">("loading");

  async function look(): Promise<void> {
    view = "loading";
    const asked = code;
    try {
      const id = await findEvent(asked, siteId, apiUrl);
      if (id) onfound(asked, id);
      else view = "none";
    } catch {
      view = "failed";
    }
  }
  onMount(() => {
    void look();
    return () => setNoIndex(false);
  });
  // An address with no event is no page: a search engine that ran this script would list it otherwise.
  $effect(() => setNoIndex(view === "none"));
</script>

<main class="event-lookup" aria-live="polite">
  {#if view === "loading"}
    <p>Loading event…</p>
  {:else if view === "none"}
    <h1>We couldn't find this event</h1>
    <p>It may have been cancelled or taken off this website.</p>
    <a href={eventsHref}>See what's on</a>
  {:else}
    <h1>This event didn't load</h1>
    <p>Check your connection and try again.</p>
    <button type="button" onclick={look}>Try again</button>
  {/if}
</main>

<style>
  .event-lookup { max-width: 40rem; margin: 0 auto; padding: 5rem 1.5rem; text-align: center; color: var(--text); }
  h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
  p { color: var(--muted); margin: 0 0 1.5rem; }
  a, button { display: inline-block; padding: 0.7rem 1.25rem; border: 0; border-radius: var(--radius-sm); background: var(--accent); color: var(--accent-ink); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer; }
</style>
