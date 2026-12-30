<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { REMOVAL_STEPS, removalStepCount, removalStepIndex } from "../../keyring/removal-steps.js";

  /** A passkey removal's steps as it runs (#186): one list, shown wherever the removal is being watched. */

  let { what = "passkey" }: { what?: "passkey" | "recovery code" } = $props();

  const progress = $derived(auth.removalProgress);
  const at = $derived(progress ? removalStepIndex(progress) : -1);
  const count = $derived(progress ? removalStepCount(progress) : null);
</script>

{#if progress}
  <ol class="steps">
    {#each REMOVAL_STEPS as s, i (s.id)}
      <li class:done={i < at} class:now={i === at}>
        {s.label.replace("passkey", what)}{#if i === at && count}&nbsp;({count.done} of {count.total}){/if}
      </li>
    {/each}
  </ol>
{/if}

<style>
  .steps {
    margin: 0;
    padding-left: 1.25rem;
    display: grid;
    gap: 0.25rem;
    color: var(--text-muted);
    font-size: 0.925rem;
  }
  .steps .now {
    color: var(--text);
    font-weight: 600;
  }
  .steps .done {
    color: var(--text-secondary);
  }
  .steps .done::marker {
    content: "✓ ";
  }
</style>
