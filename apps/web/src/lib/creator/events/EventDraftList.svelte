<script lang="ts">
  /** Events started on this device and not published. They exist nowhere else. */
  import { navigate } from "../../router/router.svelte.js";
  import type { EventDraft } from "./event-drafts.js";

  interface Props {
    drafts: EventDraft[];
    ondelete: (draft: EventDraft) => void;
  }
  let { drafts, ondelete }: Props = $props();

  const nameOf = (d: EventDraft) => d.form.title.trim() || "Untitled event";
  const edited = (d: EventDraft) =>
    new Date(d.updatedAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  function remove(d: EventDraft) {
    if (confirm(`Delete “${nameOf(d)}”? It is only on this device, so it can't be brought back.`)) ondelete(d);
  }
</script>

<section class="drafts" aria-labelledby="drafts-heading">
  <h3 id="drafts-heading">Events you started</h3>
  <ul>
    {#each drafts as d (d.id)}
      <li>
        <span class="what">
          <strong>{nameOf(d)}</strong>
          <span class="when">{d.link ? "From a link, " : ""}last changed {edited(d)}</span>
        </span>
        <button type="button" class="btn btn--ghost" onclick={() => navigate(`/site-builder?draft=${encodeURIComponent(d.id)}`)}>Continue</button>
        <button type="button" class="btn btn--text" onclick={() => remove(d)}>Delete</button>
      </li>
    {/each}
  </ul>
  <p>Kept in this browser only: clearing it, or changing device, loses them.</p>
</section>

<style>
  .drafts { padding: 0.875rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-surface); }
  h3 { margin: 0 0 0.25rem; font-size: 0.875rem; font-weight: 600; color: var(--text); }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0; border-bottom: 1px solid var(--border); }
  .what { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .what strong { font-weight: 600; font-size: 0.9375rem; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .when, p { font-size: 0.8125rem; color: var(--text-muted); }
  p { margin: 0.5rem 0 0; }
</style>
