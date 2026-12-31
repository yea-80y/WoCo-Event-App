<script lang="ts">
  /** Why pages did not go out by themselves, and the button for it. */
  import { auth } from "../../auth/auth-store.svelte.js";
  import { navigate } from "../../router/router.svelte.js";
  import { shownMessage } from "../../shown-error.js";
  import { pageRefresh } from "./page-refresh.svelte.js";
  import { pressFor, reasons, SLOW } from "./pages-words.js";
  import type { StuckPage } from "./refresh-run.js";

  interface Props {
    pages: StuckPage[];
    /** In a line of text: a button that reads as a link, beside the screen's own. */
    inline?: boolean;
  }
  let { pages, inline = false }: Props = $props();

  let working = $state(false);
  let refused = $state("");
  const press = $derived(pressFor(pages));
  const slow = $derived(pageRefresh.slow && !working);
  const why = $derived(working ? [] : slow ? [SLOW] : refused ? [refused] : reasons(pages));

  async function update(): Promise<void> {
    working = true;
    refused = "";
    try {
      await auth.ensureOrganiserUnlock();
      if (!(await auth.ensureSession())) return;
      // Opens the key this device signs pages with, for a sign-in that has not needed it yet.
      if (!(await auth.getContentFeedSigner())) return;
      await pageRefresh.again();
    } catch (e) {
      refused = shownMessage(e, "Nothing was updated. Try again in a moment.");
    } finally {
      working = false;
    }
  }
</script>

{#each why as text (text)}
  <p class="why">{text}</p>
{/each}
{#if !slow}
  {@const look = inline ? "btn btn--text" : "btn btn--ghost"}
  {#if press === "stripe"}
    <!-- The dashboard opens with how Stripe stands. From the top: a line may have been far down its own page. -->
    <button class={look} onclick={() => { navigate("/creator"); window.scrollTo(0, 0); }}>Set up Stripe</button>
  {:else if press === "reload"}
    <button class={look} onclick={() => window.location.reload()}>Reload the page</button>
  {:else}
    <button class={look} onclick={update} disabled={working}>{working ? "Updating…" : "Update now"}</button>
  {/if}
{/if}

<style>
  .why { flex-basis: 100%; margin: 0; color: var(--text); overflow-wrap: anywhere; }
</style>
