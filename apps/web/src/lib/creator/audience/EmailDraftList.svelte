<script lang="ts">
  /** Emails on this device that are not sent: begun here, or opened from a link. They exist nowhere else. */
  import type { EmailDraft } from "./email-drafts.js";

  interface Props {
    drafts: EmailDraft[];
    onopen: (draft: EmailDraft) => void;
    ondelete: (draft: EmailDraft) => void;
  }
  let { drafts, onopen, ondelete }: Props = $props();

  const nameOf = (d: EmailDraft) => d.subject.trim() || d.body.trim().slice(0, 60);
  const edited = (d: EmailDraft) =>
    new Date(d.updatedAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  function remove(d: EmailDraft) {
    if (confirm(`Delete “${nameOf(d)}”? It is only on this device, so it can't be brought back.`)) ondelete(d);
  }
</script>

<section class="drafts" aria-labelledby="email-drafts-heading">
  <h3 id="email-drafts-heading">Emails not sent yet</h3>
  <ul>
    {#each drafts as d (d.id)}
      <li>
        <span class="what">
          <strong>{nameOf(d)}</strong>
          <span class="when">{d.link ? "From a link, " : ""}last changed {edited(d)}</span>
        </span>
        <button type="button" class="open" aria-label={`Continue ${nameOf(d)}`} onclick={() => onopen(d)}>Continue</button>
        <button type="button" class="delete" aria-label={`Delete ${nameOf(d)}`} onclick={() => remove(d)}>Delete</button>
      </li>
    {/each}
  </ul>
  <p>Kept in this browser only: clearing it, or changing device, loses them.</p>
</section>

<style>
  .drafts { padding: 0.75rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-elevated); }
  h3 { margin: 0 0 0.25rem; font-size: 0.8125rem; font-weight: 600; color: var(--text); }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0; border-bottom: 1px solid var(--border); }
  .what { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .what strong { font-weight: 600; font-size: 0.875rem; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .when, p { font-size: 0.75rem; color: var(--text-muted); }
  p { margin: 0.5rem 0 0; }
  button { flex: none; min-height: 2.75rem; padding: 0.375rem 0.5rem; font-size: 0.8125rem; color: var(--text-secondary); }
  .open { padding: 0.375rem 0.75rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }
</style>
