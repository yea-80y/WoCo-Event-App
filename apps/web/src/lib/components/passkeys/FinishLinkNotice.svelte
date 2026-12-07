<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";

  /**
   * A passkey linked under Safe whose sign-in details for other devices are not saved yet (Fable 5b4b-2 Q2): it works
   * on this device only until they are. WoCo retries at every passkey use; this is the button for "now". Shown only
   * while the store says so (`auth.linkUnfinished`), so it is nothing on the Kernel. Above it, what a link step needs
   * the signed-in person to know (`auth.linkNotice`): mounted in Your passkeys, where the approver's link panel is.
   */

  let busy = $state(false);
  let error = $state<string | null>(null);

  async function finish(): Promise<void> {
    if (busy) return;
    busy = true;
    error = null;
    try {
      if (!(await auth.finishLinkedPasskey())) error = "That didn't finish yet. Try again in a moment.";
    } catch (e) {
      error =
        e instanceof Error && e.name === "PasskeyCeremonyCancelledError"
          ? null
          : e instanceof Error
            ? e.message
            : "That didn't finish yet. Try again in a moment.";
    } finally {
      busy = false;
    }
  }
</script>

{#if auth.linkNotice}
  <div class="note" role="alert">
    <p>{auth.linkNotice}</p>
    <button class="btn btn--ghost" onclick={auth.dismissLinkNotice}>OK</button>
  </div>
{/if}
{#if auth.linkUnfinished}
  <div class="note">
    <p>
      One step of adding this device didn't finish: until it does, the passkey on this device works here only. WoCo
      finishes it the next time you use your passkey here.
    </p>
    <button class="btn btn--primary" onclick={finish} disabled={busy}>{busy ? "Finishing…" : "Finish setting up"}</button>
    {#if error}<p class="err" role="alert">{error}</p>{/if}
  </div>
{/if}

<style>
  .note {
    display: grid;
    gap: 0.75rem;
    justify-items: start;
    padding: 0.75rem 1rem;
    border: 1px solid var(--border-hover);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
  }
  p {
    margin: 0;
  }
  .err {
    color: var(--error);
  }
</style>
