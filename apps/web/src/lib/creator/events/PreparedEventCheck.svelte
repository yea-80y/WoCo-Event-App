<script lang="ts">
  /**
   * The last look at an event somebody else wrote down: a wrong price or date costs real
   * money, and it is the organiser's. Everything here comes from what will be published
   * (`eventFacts`), so it always matches the form above, and the tick is for exactly what is
   * shown: the parent drops it when any of it changes.
   */
  import { factsComplete, type EventFacts } from "./prepared-event.js";

  interface Props {
    facts: EventFacts;
    /** The place as the link worded it, to hold against the one chosen. */
    linkPlace: string;
    /** False when the link named no zone and this device's is being used. */
    zoneFromLink: boolean;
    /** The currency the link's prices were written in, or "". */
    linkCurrency: string;
    confirmed: boolean;
    onconfirm: (confirmed: boolean) => void;
  }
  let { facts, linkPlace, zoneFromLink, linkCurrency, confirmed, onconfirm }: Props = $props();

  const complete = $derived(factsComplete(facts));
  const currencyChanged = $derived(!!linkCurrency && !!facts.currency && linkCurrency !== facts.currency);
</script>

<section class="check" aria-labelledby="check-heading">
  <h3 id="check-heading">Check this before you publish</h3>
  <p class="intro">This is what buyers will be sold. To change anything, edit it above.</p>

  <dl>
    <dt>Event</dt>
    <dd class={{ missing: !facts.title }}>{facts.title || "No title yet"}</dd>

    <dt>Starts</dt>
    <dd class={{ missing: !facts.starts }}>
      {facts.starts || "No start time yet"}
      {#if facts.startsHere}<span class="aside">On this device's clock, which the date boxes above use: {facts.startsHere}</span>{/if}
    </dd>

    <dt>Ends</dt>
    <dd class={{ missing: !facts.ends }}>{facts.ends || "No end time yet"}</dd>

    <dt>Time zone</dt>
    <dd>
      {facts.timeZone.replaceAll("_", " ")}
      {#if !zoneFromLink}<span class="aside">The link did not give one, so this is the one this device is set to.</span>{/if}
      {#if facts.startsOnTicket}<span class="aside">Tickets print UK time: {facts.startsOnTicket}</span>{/if}
    </dd>

    <dt>Venue</dt>
    <dd class={{ missing: !facts.place }}>
      {facts.place || "Not chosen yet: pick it in the place search above"}
      {#if linkPlace && linkPlace !== facts.place}<span class="aside">The link said: {linkPlace}</span>{/if}
    </dd>

    <dt>Tickets</dt>
    <dd>
      {#if currencyChanged}
        <p class="warn">
          The link's prices were in {linkCurrency}. Your Stripe account is paid in {facts.currency}, so the same numbers are now
          {facts.currency}. Check each one.
        </p>
      {/if}
      <ul>
        {#each facts.tickets as t, i (i)}
          <li>
            <strong class={{ missing: !t.name }}>{t.name || "No name yet"}</strong>
            <span class={{ missing: !t.quantity }}>{t.quantity ? `${t.quantity} for sale` : "No number of tickets yet"}</span>
            <span class={{ missing: !t.price }}>{t.price ? `${t.price} each` : "No price that can be charged yet"}</span>
            {#if t.buyerPays}<span class="aside">Buyers pay {t.buyerPays} with the booking fee</span>{/if}
            {#if t.includes}<span class="aside">Includes: {t.includes}</span>{/if}
            <span class={["aside", { missing: t.saleOver }]}>{t.sale}{#if t.saleOver}. That has passed, so nobody could buy it.{/if}</span>
          </li>
        {:else}
          <li class="missing">No ticket types yet</li>
        {/each}
      </ul>
    </dd>

    {#if facts.questions.length > 0}
      <dt>Buyers are asked</dt>
      <dd>
        <ul>
          {#each facts.questions as q, i (i)}<li>{q}</li>{/each}
        </ul>
      </dd>
    {/if}

    {#if facts.resale}
      <dt>Resale</dt>
      <dd>{facts.resale}</dd>
    {/if}

    <dt>Refunds</dt>
    <dd>If you cancel the event, every buyer is refunded in full. Any other refund is your decision. Refunds come out of your takings, and WoCo's fee is not returned.</dd>
  </dl>

  {#if !complete}<p class="warn">Fill in what is marked above, then you can confirm it.</p>{/if}
  <label class="confirm">
    <input type="checkbox" checked={confirmed} disabled={!complete} onchange={(e) => onconfirm(e.currentTarget.checked)} />
    <span>I have checked the date, time, venue, ticket numbers, prices, sale dates, {facts.resale ? "resale, " : ""}refunds{facts.questions.length > 0 ? " and what buyers are asked" : ""}, and they are right.</span>
  </label>
</section>

<style>
  .check {
    display: flex; flex-direction: column; gap: 0.875rem;
    padding: 1.125rem; border: 1px solid var(--border-hover); border-radius: var(--radius-md); background: var(--bg-surface);
  }
  h3 { margin: 0; font-size: 1.0625rem; font-weight: 700; color: var(--text); }
  .intro { margin: 0; font-size: 0.875rem; color: var(--text-secondary); line-height: 1.5; }
  dl { display: grid; grid-template-columns: 6rem 1fr; margin: 0; }
  dt, dd { padding: 0.625rem 0; border-top: 1px solid var(--border); font-size: 0.9375rem; line-height: 1.45; }
  dt { color: var(--text-muted); font-size: 0.8125rem; padding-top: 0.75rem; }
  dd { margin: 0; color: var(--text); min-width: 0; overflow-wrap: anywhere; }
  dd .warn { margin-bottom: 0.625rem; }
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.625rem; }
  li { display: flex; flex-wrap: wrap; column-gap: 0.875rem; row-gap: 0.125rem; }
  li strong { font-weight: 600; flex-basis: 100%; }
  .aside { display: block; flex-basis: 100%; font-size: 0.8125rem; color: var(--text-secondary); }
  .missing, .aside.missing { color: var(--warning); }
  .warn { margin: 0; font-size: 0.875rem; color: var(--warning); line-height: 1.5; }
  .confirm {
    display: flex; gap: 0.75rem; align-items: flex-start; padding-top: 0.875rem; border-top: 1px solid var(--border);
    font-size: 0.9375rem; line-height: 1.45; color: var(--text); cursor: pointer;
  }
  .confirm input { margin-top: 0.2rem; flex-shrink: 0; width: 1.125rem; height: 1.125rem; accent-color: var(--accent); }
  @media (max-width: 480px) {
    dl { grid-template-columns: 1fr; }
    dt { padding-bottom: 0; }
    dd { border-top: 0; padding-top: 0.125rem; }
  }
</style>
