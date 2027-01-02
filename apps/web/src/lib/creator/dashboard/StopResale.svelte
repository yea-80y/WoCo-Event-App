<script lang="ts">
  /** "Stop resale now", for a door with no signal (stop-resale.ts). Never on the scanner: its refresh closes nothing. */
  import type { EventFeed, EventResaleState } from "@woco/shared";
  import { stopResaleNow } from "../../api/checkin.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { buyingText } from "../events/resale-settings.js";
  import { doorResale, NO_SIGNAL, STOP_WARNING } from "./stop-resale.js";

  interface Props {
    eventId: string;
    event: EventFeed;
    /** As the server last said it. */
    state: EventResaleState;
    onstopped: () => void;
  }
  let { eventId, event, state: now, onstopped }: Props = $props();

  let asking = $state(false);
  let working = $state(false);
  let error = $state<string | null>(null);
  const says = $derived(doorResale(now.stopped, event, Date.now()));

  async function stop(): Promise<void> {
    working = true;
    error = null;
    try {
      await auth.ensureOrganiserUnlock();
      await stopResaleNow(eventId);
      asking = false;
      onstopped();
    } catch (err) {
      error = err instanceof Error ? err.message : "Resale couldn't be stopped. Try again shortly.";
    } finally {
      working = false;
    }
  }
</script>

<section class="stop-resale">
  <h3>Ticket resale</h3>
  <p>{says.text}</p>
  {#if says.canStop}
    <p>{NO_SIGNAL}</p>
    {#if asking}
      <p class="warn" role="alert">{STOP_WARNING}</p>
      {#if now.buying > 0}<p role="status">{buyingText(now.buying)}</p>{/if}
      <div class="actions">
        <button class="danger" onclick={() => void stop()} disabled={working}>{working ? "Stopping…" : "Stop resale for good"}</button>
        <button onclick={() => (asking = false)} disabled={working}>Cancel</button>
      </div>
    {:else}
      <button onclick={() => (asking = true)}>Stop resale now</button>
    {/if}
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</section>

<style>
  .stop-resale {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 1.25rem;
  }
  h3 {
    margin: 0 0 0.5rem;
  }
  p {
    color: var(--text-secondary);
    font-size: 0.9375rem;
    line-height: 1.5;
    margin: 0 0 0.75rem;
  }
  p:last-child {
    margin-bottom: 0;
  }
  .warn {
    color: var(--warning);
  }
  .error {
    color: var(--error);
    font-size: 0.875rem;
    margin: 0.75rem 0 0;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  button {
    background: var(--bg-elevated);
    border: 1px solid var(--border-hover);
    border-radius: var(--radius-md);
    color: var(--text);
    font-weight: 600;
    font-size: 0.9375rem;
    padding: 0.65rem 1rem;
    transition: background var(--transition);
  }
  button:hover:not(:disabled) {
    background: var(--bg-surface-hover);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  button.danger {
    color: var(--error);
    border-color: var(--error-subtle);
  }
</style>
