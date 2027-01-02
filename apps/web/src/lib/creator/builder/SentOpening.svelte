<script lang="ts">
  /** In place of the list of websites while one somebody sent is on its way, or when it did not come. */
  interface Props {
    progress: { done: number; of: number };
    problem: string;
    /** Trying again cannot help: the link itself is the trouble. */
    final: boolean;
    onretry: () => void;
    onleave: () => void;
  }
  let { progress, problem, final, onretry, onleave }: Props = $props();
</script>

<section aria-labelledby="sent-heading">
  {#if problem}
    <h1 id="sent-heading">This website did not open</h1>
    <p role="alert">{problem}</p>
    <div class="does">
      {#if !final}<button type="button" class="btn btn--primary" onclick={onretry}>Try again</button>{/if}
      <button type="button" class="btn btn--ghost" onclick={onleave}>Go to your websites</button>
    </div>
  {:else}
    <h1 id="sent-heading">Opening the website you were sent</h1>
    <p role="status">{progress.of > 0 ? `Photo ${Math.min(progress.done + 1, progress.of)} of ${progress.of}` : "One moment…"}</p>
    <progress max={Math.max(progress.of, 1)} value={progress.of > 0 ? progress.done : undefined} aria-labelledby="sent-heading"></progress>
  {/if}
</section>

<style>
  section { display: flex; flex-direction: column; align-items: flex-start; gap: 0.875rem; width: 100%; max-width: 36rem; margin: 0 auto; padding: 4rem 1.5rem; box-sizing: border-box; }
  h1 { margin: 0; font-size: 1.375rem; font-weight: 700; color: var(--text); }
  p { margin: 0; line-height: 1.5; color: var(--text-secondary); }
  progress { width: 100%; height: 0.375rem; accent-color: var(--accent); }
  .does { display: flex; flex-wrap: wrap; gap: 0.625rem; margin-top: 0.5rem; }
</style>
