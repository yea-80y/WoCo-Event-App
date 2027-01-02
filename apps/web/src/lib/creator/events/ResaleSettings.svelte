<script lang="ts">
  /** Whether people may resell their tickets, and when that stops (resale-settings.ts). */
  import { RESALE_STOP_DEFAULT_MIN, type ResaleSetting } from "@woco/shared";
  import { stopChoices, stopText } from "./resale-settings.js";

  interface Props {
    /** Null = off. */
    resale: ResaleSetting | null;
    startDate: string;
    endDate: string;
  }
  let { resale = $bindable(), startDate, endDate }: Props = $props();

  // Off and on again brings back what was chosen.
  // svelte-ignore state_referenced_locally
  let kept: ResaleSetting = resale ?? { stopsMinutesAfterStart: RESALE_STOP_DEFAULT_MIN };
  const dates = $derived({ startDate, endDate });
  const when = $derived(resale ? stopText(resale, dates, Date.now()) : "");

  function change(next: ResaleSetting | null): void {
    if (resale) kept = resale;
    resale = next;
  }
</script>

<div class="resale">
  <label class="toggle">
    <input type="checkbox" checked={!!resale} onchange={(e) => change(e.currentTarget.checked ? kept : null)} />
    <span>Let people resell their tickets</span>
  </label>
  <p class="hint">
    {resale?.beforeSoldOut ? "Someone" : "Once a ticket type has sold out or its sales have closed, someone"} who can't go can sell
    their ticket on at its original price. The new buyer pays you, and the seller gets the ticket price back on their card. The new buyer's booking fee covers
    the fees on the second sale.
  </p>

  {#if resale}
    <label class="stop">
      <span>Resale stops</span>
      <select value={resale.stopsMinutesAfterStart} onchange={(e) => change({ ...resale!, stopsMinutesAfterStart: Number(e.currentTarget.value) })}>
        {#each stopChoices(resale.stopsMinutesAfterStart, dates, Date.now()) as choice (choice.value)}
          <option value={choice.value}>{choice.label}</option>
        {/each}
      </select>
    </label>
    {#if when}<p class="hint">{when}</p>{/if}

    <label class="toggle">
      <input
        type="checkbox"
        checked={resale.beforeSoldOut === true}
        onchange={(e) => change({ stopsMinutesAfterStart: resale!.stopsMinutesAfterStart, ...(e.currentTarget.checked ? { beforeSoldOut: true as const } : {}) })}
      />
      <span>Start before I've sold out</span>
    </label>
    <p class="hint">Resale tickets then sell alongside yours, so you may sell fewer of your own.</p>
  {/if}
</div>

<style>
  .resale {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .toggle {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    cursor: pointer;
  }

  .toggle input {
    width: 1rem;
    height: 1rem;
    flex-shrink: 0;
    accent-color: var(--accent);
  }

  .toggle span,
  .stop span {
    color: var(--text-secondary);
    font-size: 0.875rem;
    font-weight: 500;
  }

  .hint {
    color: var(--text-muted);
    font-size: 0.8125rem;
    line-height: 1.45;
    margin: 0;
  }

  .toggle + .hint {
    margin-left: 1.5rem;
  }

  .stop {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin-top: 0.5rem;
  }

  .stop select {
    max-width: 18rem;
  }

  .stop + .hint {
    margin-bottom: 0.5rem;
  }
</style>
