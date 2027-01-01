<script lang="ts">
  /** Over a website that is online while what is on screen is not: changes made on this device, or a new design for it. */
  interface Props {
    /** A design somebody sent, put in place of the one online. */
    replaced: boolean;
    /** Words on what became of changes that were here before. */
    kept: string;
    busy: boolean;
    problem: string;
    onback: () => void;
  }
  let { replaced, kept, busy, problem, onback }: Props = $props();
</script>

<section class="note" id="not-online" tabindex="-1" aria-label="Not online yet">
  <p>
    <strong>{replaced ? "This is a new design for your website." : "These changes are not online yet."}</strong>
    {replaced ? "People still see the old one until you press Publish." : "You made them on this device. Publish puts them online."}
  </p>
  {#if kept}<p>{kept}</p>{/if}
  {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
  <button type="button" disabled={busy} onclick={onback}>{busy ? "One moment…" : replaced ? "Keep my old design" : "Go back to what is online"}</button>
</section>

<style>
  .note:focus { outline: none; }
  .note {
    display: flex; flex-direction: column; align-items: flex-start; gap: 0.5rem; margin: 1rem 1.25rem 0; padding: 0.875rem 1rem;
    border: 1px solid var(--border-hover); border-radius: var(--radius-md); background: var(--bg-surface);
    font-size: 0.875rem; line-height: 1.5; color: var(--text-secondary);
  }
  p { margin: 0; }
  strong { color: var(--text); }
  .problem { color: var(--warning); }
  button { padding: 0; font-size: inherit; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }
  button:disabled { opacity: 0.6; }
  @media (pointer: coarse) { button { padding: 0.8125rem 0.5rem; margin: -0.8125rem -0.5rem; } }
</style>
