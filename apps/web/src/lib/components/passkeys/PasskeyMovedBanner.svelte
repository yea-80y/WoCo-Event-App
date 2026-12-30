<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { RECOVERY_CODE_RAIL } from "../../auth/backup-prompt.js";
  import { navigate, router } from "../../router/router.svelte.js";

  /**
   * This sign-in's passkey answered with another secret than it did (two doors PR 4, must-do 9). Said here because most
   * of what asks for the passkey only reports that nothing was signed.
   */
</script>

{#if auth.passkeyMoved && router.route !== "recovery-code"}
  <aside class="moved" role="alert">
    <p>{auth.passkeyMoved}</p>
    {#if RECOVERY_CODE_RAIL}
      <button class="btn btn--primary" onclick={() => navigate("/recovery-code")}>Use your recovery code</button>
    {/if}
  </aside>
{/if}

<style>
  .moved {
    display: grid;
    gap: 0.6rem;
    justify-items: start;
    margin: 0.75rem 1rem 0;
    padding: 0.9rem 1rem;
    border: 1px solid var(--warning);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
  }
  p {
    margin: 0;
    color: var(--text);
    font-size: 0.925rem;
  }
</style>
