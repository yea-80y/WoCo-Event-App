<script lang="ts">
  import type { OrderField, ClaimMode, PaymentConfig, EventGeo, EventTag } from "@woco/shared";
  import { FEATURES, ORDER_EMAIL_FIELD_ID, type ResaleSetting } from "@woco/shared";
  import ImageUpload from "./ImageUpload.svelte";
  import TicketSeriesEditor from "./TicketSeriesEditor.svelte";
  import OrderFieldsEditor from "./OrderFieldsEditor.svelte";
  import ResaleSettings from "./ResaleSettings.svelte";
  import LocationPicker from "./LocationPicker.svelte";
  import GenreTagPicker from "./GenreTagPicker.svelte";
  import type { LinkPlace } from "./event-drafts.js";
  import type { TierGroup } from "./ticket-tiers.js";
  import { localInputFromNow } from "./date.js";
  import AdmissionChoice from "../seating/AdmissionChoice.svelte";
  import type { Admission, SeatedDraft } from "../seating/seated-draft.js";

  type SeriesDraft = {
    seriesId: string;
    name: string;
    description: string;
    totalSupply: number;
    wave?: string;
    saleStart?: string;
    saleEnd?: string;
    payment?: PaymentConfig;
  };

  interface Props {
    title: string;
    tagline: string;
    description: string;
    startDate: string;
    endDate: string;
    location: string;
    imageDataUrl: string | null;
    series: SeriesDraft[];
    orderFields: OrderField[];
    claimMode: ClaimMode;
    collectEmail: boolean;
    collectInfo: boolean;
    cryptoRecipientMissing: boolean;
    /** The ticket types as edited; `series` is what they publish as. */
    tiers: TierGroup[];
    /** Where a link said the event is: not looked up anywhere before the organiser asks. */
    linkPlace?: LinkPlace;
    geo?: EventGeo;
    tags?: EventTag[];
    /** Which route (docs/SEATING.md). Offered only with seatedEventsAllowed and a `seated` draft. */
    admission?: Admission;
    /** The seated route's draft: a seating plan instead of ticket types. */
    seated?: SeatedDraft;
    /** On the seated route, also sell standing or unreserved tickets. */
    standingToo?: boolean;
    /** Null = people can't resell their tickets. */
    resale: ResaleSetting | null;
  }

  let {
    admission = $bindable("general"),
    seated = $bindable(undefined),
    standingToo = $bindable(false),
    title = $bindable(),
    tagline = $bindable(),
    description = $bindable(),
    startDate = $bindable(),
    endDate = $bindable(),
    location = $bindable(),
    imageDataUrl = $bindable(),
    series = $bindable(),
    orderFields = $bindable(),
    claimMode = $bindable(),
    collectEmail = $bindable(),
    collectInfo = $bindable(),
    cryptoRecipientMissing = $bindable(),
    tiers = $bindable(),
    linkPlace,
    geo = $bindable(undefined),
    tags = $bindable([]),
    resale = $bindable(),
  }: Props = $props();

  const EMAIL_FIELD_ID = ORDER_EMAIL_FIELD_ID;

  // Lower bounds for the date pickers — start can't be before "now", end can't
  // be before start. `min` is a soft guard (manual typing can bypass it); the
  // publish button does the authoritative future/order validation.
  const minStart = localInputFromNow(0);
  const minEnd = $derived(startDate || minStart);

  $effect(() => {
    if (claimMode === "email") collectEmail = true;
  });

  $effect(() => {
    const hasEmail = orderFields.some((f) => f.id === EMAIL_FIELD_ID);
    if (collectEmail && !hasEmail) {
      collectInfo = true;
      orderFields = [
        { id: EMAIL_FIELD_ID, type: "email", label: "Email", required: claimMode === "email", placeholder: "your@email.com" },
        ...orderFields,
      ];
    } else if (!collectEmail && hasEmail) {
      orderFields = orderFields.filter((f) => f.id !== EMAIL_FIELD_ID);
      if (orderFields.length === 0) collectInfo = false;
    }
  });
</script>

{#if FEATURES.seatedEventsAllowed && seated}
  <AdmissionChoice bind:admission />
{/if}

<ImageUpload bind:imageDataUrl onchange={(url) => (imageDataUrl = url)} />

<div class="fields">
  <label>
    <span>Event title</span>
    <input type="text" bind:value={title} placeholder="My awesome event" />
  </label>

  <label>
    <span>Sub-heading <span class="hint">optional</span></span>
    <input type="text" bind:value={tagline} placeholder="A one-line strapline shown below the title" maxlength="120" />
  </label>

  <label>
    <span>Description</span>
    <textarea bind:value={description} placeholder="Tell people about your event" rows="3"></textarea>
  </label>

  <div class="row">
    <label>
      <span>Start date</span>
      <input type="datetime-local" bind:value={startDate} min={minStart} />
    </label>
    <label>
      <span>End date</span>
      <input type="datetime-local" bind:value={endDate} min={minEnd} />
    </label>
  </div>
</div>

<LocationPicker bind:geo bind:location {linkPlace} />
<GenreTagPicker bind:tags />

{#if FEATURES.seatedEventsAllowed && seated && admission === "seated"}
  <!-- Loaded only on the seated route: general admission organisers never download it. -->
  {#await import("../seating/SeatingSection.svelte") then { default: SeatingSection }}
    <SeatingSection bind:draft={seated} />
  {/await}
  <label class="standing-too">
    <input type="checkbox" bind:checked={standingToo} />
    Also sell standing or unreserved tickets
  </label>
  {#if standingToo}
    <TicketSeriesEditor bind:series bind:cryptoRecipientMissing bind:tiers {startDate} {endDate} />
  {/if}
{:else}
  <TicketSeriesEditor bind:series bind:cryptoRecipientMissing bind:tiers {startDate} {endDate} />
{/if}

{#if FEATURES.resaleAllowed && (admission !== "seated" || standingToo)}
  <ResaleSettings bind:resale {startDate} {endDate} />
{/if}

{#if FEATURES.cryptoPaymentsAllowed}
  <fieldset class="claim-mode-section">
    <legend>Claim method</legend>
    <p class="claim-mode-hint">How can attendees claim tickets?</p>
    <div class="claim-mode-options">
      <label class="claim-mode-option">
        <input type="radio" name="claim-mode" value="wallet" bind:group={claimMode} />
        <div>
          <span class="claim-mode-label">Wallet only</span>
          <span class="claim-mode-desc">Attendees connect a crypto wallet</span>
        </div>
      </label>
      <label class="claim-mode-option">
        <input type="radio" name="claim-mode" value="email" bind:group={claimMode} />
        <div>
          <span class="claim-mode-label">Email only</span>
          <span class="claim-mode-desc">Attendees enter their email — no wallet needed</span>
        </div>
      </label>
      <label class="claim-mode-option">
        <input type="radio" name="claim-mode" value="both" bind:group={claimMode} />
        <div>
          <span class="claim-mode-label">Both</span>
          <span class="claim-mode-desc">Attendees choose wallet or email</span>
        </div>
      </label>
    </div>

    {#if claimMode === "email"}
      <p class="claim-mode-note">An email field will be added to the claim form automatically.</p>
    {:else}
      <label class="claim-mode-toggle">
        <input type="checkbox" bind:checked={collectEmail} />
        <span>
          {#if claimMode === "both"}
            Collect email from attendees (optional for wallet users)
          {:else}
            Collect email from attendees
          {/if}
        </span>
      </label>
    {/if}
  </fieldset>
{/if}

<OrderFieldsEditor bind:orderFields bind:enabled={collectInfo} />

<style>
  .standing-too { display: flex; align-items: center; gap: 0.5rem; color: var(--text-secondary); font-size: 0.9rem; }
  .standing-too input { accent-color: var(--accent); }
  .fields {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
  }

  @media (max-width: 480px) {
    .row {
      grid-template-columns: 1fr;
    }
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }

  label span {
    color: var(--text-secondary);
    font-size: 0.8125rem;
    font-weight: 500;
  }

  .hint {
    color: var(--text-muted);
    font-weight: 400;
    font-size: 0.6875rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-left: 0.375rem;
  }

  input[type="datetime-local"] {
    width: 100%;
    min-width: 0;
  }

  .claim-mode-section {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1rem 1.25rem;
    margin: 0;
  }

  .claim-mode-section legend {
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
    padding: 0 0.375rem;
  }

  .claim-mode-hint {
    font-size: 0.8125rem;
    color: var(--text-secondary);
    margin: 0 0 0.75rem;
  }

  .claim-mode-options {
    display: flex;
    flex-direction: column;
  }

  .claim-mode-option {
    display: flex;
    align-items: flex-start;
    gap: 0.625rem;
    padding: 0.5rem 0;
    cursor: pointer;
    flex-direction: row;
  }

  .claim-mode-option + .claim-mode-option {
    border-top: 1px solid var(--border);
  }

  .claim-mode-option input[type="radio"] {
    appearance: none;
    width: 18px;
    height: 18px;
    border: 2px solid var(--border);
    border-radius: 50%;
    flex-shrink: 0;
    margin-top: 1px;
    cursor: pointer;
    position: relative;
    transition: border-color var(--transition);
    background: transparent;
    padding: 0;
  }

  .claim-mode-option input[type="radio"]:checked {
    border-color: var(--accent);
  }

  .claim-mode-option input[type="radio"]:checked::after {
    content: "";
    position: absolute;
    top: 3px;
    left: 3px;
    width: 8px;
    height: 8px;
    background: var(--accent);
    border-radius: 50%;
  }

  .claim-mode-label {
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--text);
    display: block;
  }

  .claim-mode-desc {
    font-size: 0.75rem;
    color: var(--text-muted);
    display: block;
    margin-top: 0.0625rem;
  }

  .claim-mode-toggle {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--border);
    margin-top: 0.25rem;
    cursor: pointer;
    flex-direction: row;
  }

  .claim-mode-toggle input[type="checkbox"] {
    width: 1rem;
    height: 1rem;
    accent-color: var(--accent);
    flex-shrink: 0;
  }

  .claim-mode-toggle span {
    font-size: 0.8125rem;
    color: var(--text-secondary);
    font-weight: 500;
  }

  .claim-mode-note {
    font-size: 0.75rem;
    color: var(--text-muted);
    margin: 0.5rem 0 0;
    font-style: italic;
  }
</style>
