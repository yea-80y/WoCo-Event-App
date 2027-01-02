<script lang="ts">
  /**
   * New tickets for an order whose email was typed wrong (#983), including when it reached
   * a stranger's inbox and never bounced. The old tickets stop working, so it says so and
   * asks before it sends.
   */
  import { MAILABLE_EMAIL_RE } from "@woco/shared";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { replaceTickets } from "../../api/undelivered.js";
  import { replaceOutcome } from "./replace-outcome.js";

  interface Props {
    eventId: string;
    seriesId: string;
    edition: number;
    onclose: () => void;
    /** The order's tickets changed. */
    ondone?: () => void;
  }

  let { eventId, seriesId, edition, onclose, ondone }: Props = $props();

  let to = $state("");
  let buyerName = $state("");
  let working = $state(false);
  let error = $state<string | null>(null);
  let outcome = $state<string | null>(null);
  let incomplete = $state(false);

  const mailable = $derived(MAILABLE_EMAIL_RE.test(to.trim()));

  async function replace(): Promise<void> {
    if (working || !mailable) return;
    working = true;
    error = null;
    try {
      await auth.ensureOrganiserUnlock();
      const r = await replaceTickets(eventId, { seriesId, edition }, to.trim(), buyerName.trim() || undefined);
      if (!r.ok || !r.data) {
        error = r.error ?? "Couldn't replace these tickets.";
        return;
      }
      incomplete = r.data.notSent > 0 || r.data.notStarted > 0;
      outcome = replaceOutcome(r.data);
      ondone?.();
    } catch (e) {
      error = e instanceof Error ? e.message : "Couldn't confirm it's you.";
    } finally {
      working = false;
    }
  }
</script>

<div class="replace">
  {#if outcome}
    <p class={incomplete ? "alert" : "ok"} role="status">{outcome}</p>
    <button class="cancel-btn" onclick={onclose}>Close</button>
  {:else}
    <strong>Send new tickets to a different email</strong>
    <p>
      Every ticket in this order gets a new code, sent to the address below. The old tickets stop working at the door.
      A scanner with no signal can still accept them until it reconnects.
      Check the buyer against the order first, and only use an address they gave you.
    </p>
    <label class="field">
      <span>Buyer's email</span>
      <input type="email" bind:value={to} autocomplete="off" placeholder="the address the buyer gave you" />
    </label>
    <label class="field">
      <span>Name at the door (optional)</span>
      <input type="text" bind:value={buyerName} maxlength="100" autocomplete="off" />
    </label>
    <div class="actions">
      <button class="send-btn" onclick={replace} disabled={working || !mailable}>
        {working ? "Replacing… this can take a minute" : mailable ? `Replace and send to ${to.trim()}` : "Replace and send"}
      </button>
      <button class="cancel-btn" onclick={onclose} disabled={working}>Cancel</button>
    </div>
    {#if error}<p class="alert" role="alert">{error}</p>{/if}
  {/if}
</div>

<style>
  .replace {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    max-width: 32rem;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    font-size: 0.8125rem;
    color: var(--text-secondary);
    white-space: normal;
  }
  .replace strong {
    color: var(--text);
  }
  .replace p {
    margin: 0;
    line-height: 1.45;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.75rem;
  }
  .field input {
    font-size: 0.875rem;
    padding: 0.5rem 0.625rem;
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
  }
  .field input:focus {
    border-color: var(--border-focus);
    outline: none;
  }
  .actions {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
  }
  .send-btn {
    padding: 0.5rem 0.875rem;
    font-size: 0.8125rem;
    font-weight: 600;
    border-radius: var(--radius-sm);
    background: var(--accent);
    color: var(--accent-ink);
    max-width: 100%;
    overflow-wrap: anywhere;
    text-align: left;
  }
  .send-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .cancel-btn {
    align-self: flex-start;
    padding: 0.5rem 0.75rem;
    font-size: 0.8125rem;
    color: var(--text-muted);
  }
  .alert {
    color: var(--error);
  }
  .ok {
    color: var(--success);
  }
</style>
