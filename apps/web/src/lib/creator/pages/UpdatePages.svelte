<script lang="ts">
  /** Why pages did not go out by themselves, and the button for it. */
  import { auth } from "../../auth/auth-store.svelte.js";
  import { navigate } from "../../router/router.svelte.js";
  import { shownMessage } from "../../shown-error.js";
  import { pageRefresh } from "./page-refresh.svelte.js";
  import { reasons, screenFor } from "./pages-words.js";
  import type { RefreshStatus, StuckPage } from "./refresh-run.js";

  interface Props {
    pages: StuckPage[];
    /** Off on a page's own card. */
    named?: boolean;
    onended?: (outcome: RefreshStatus | null) => void;
  }
  let { pages, named = true, onended }: Props = $props();

  let working = $state(false);
  let refused = $state("");
  const screen = $derived(screenFor(pages));

  async function update(): Promise<void> {
    const tell = onended; // this goes from the screen once there is nothing left to update
    working = true;
    refused = "";
    try {
      await auth.ensureOrganiserUnlock();
      if (!(await auth.ensureSession())) return;
      // Opens the key this device signs pages with, for a sign-in that has not needed it yet.
      if (!(await auth.getContentFeedSigner())) return;
      const outcome = await pageRefresh.again();
      tell?.(outcome);
    } catch (e) {
      refused = shownMessage(e, "Nothing was updated. Try again in a moment.");
    } finally {
      working = false;
    }
  }
</script>

{#if !working}
  {#each refused ? [refused] : reasons(pages, named) as why, i (i)}
    <p class="why">{why}</p>
  {/each}
{/if}
{#if screen}
  <button class="btn btn--ghost" onclick={() => navigate(screen.path)}>{screen.label}</button>
{:else}
  <button class="btn btn--ghost" onclick={update} disabled={working}>{working ? "Updating…" : "Update now"}</button>
{/if}

<style>
  .why { flex-basis: 100%; margin: 0 0 0.25rem;color: var(--text); overflow-wrap: anywhere; }
</style>
