<script lang="ts">
  import type { BuyerFees, MarketingWording } from "@woco/shared";
  import { PAY_PANEL_PRIVACY_SUMMARY, TRANSACTIONAL_EMAIL_NOTICE } from "@woco/shared";
  import CheckoutNoticeLinks from "./CheckoutNoticeLinks.svelte";
  import MarketingControl from "./MarketingControl.svelte";

  interface Props {
    buyerFees: BuyerFees | null;
    priceLabel: string;
    stripeLoading: boolean;
    soldOut: boolean;
    stripeEmail: string;
    showEmailInput: boolean;
    onCheckout: () => void;
    onStripeEmailChange: (v: string) => void;
    /** Confirm email under the email box (#982); Pay waits for a match while the box is shown. */
    emailConfirm: string;
    emailConfirmed: boolean;
    emailMismatch: boolean;
    onEmailConfirmChange: (v: string) => void;
    onEmailConfirmBlur: () => void;
    /** The event and organiser, for the point-of-collection privacy line. */
    eventId: string;
    organiserName?: string;
    /** The marketing control's wording, as sent to create-checkout. Shown here too:
     *  with no order form this panel is the only checkout, and it must offer the choice. */
    marketingWording: MarketingWording;
    marketingTicked: boolean;
    onMarketingChange: (ticked: boolean) => void;
    /** When set, renders the "or — Pay with crypto" footer link. */
    cryptoFooter?: {
      label: string;
      onclick: () => void;
    } | null;
    /** Signed out, in the app: "Sign in" or "Continue as guest" first, in place of the
     *  email box and Pay. Either choice leads to Pay; neither is required to buy. */
    signInStep?: boolean;
    signingIn?: boolean;
    onSignIn?: () => void;
    onGuest?: () => void;
  }

  let {
    buyerFees,
    priceLabel,
    stripeLoading,
    soldOut,
    stripeEmail,
    showEmailInput,
    onCheckout,
    onStripeEmailChange,
    emailConfirm,
    emailConfirmed,
    emailMismatch,
    onEmailConfirmChange,
    onEmailConfirmBlur,
    eventId,
    organiserName,
    marketingWording,
    marketingTicked,
    onMarketingChange,
    cryptoFooter = null,
    signInStep = false,
    signingIn = false,
    onSignIn = () => {},
    onGuest = () => {},
  }: Props = $props();
  const mismatchId = $props.id();
</script>

<div class="pay-sheet">
  {#if buyerFees}
    <div class="pay-receipt">
      <div class="pay-receipt-row"><span>{buyerFees.baseLabel}</span><span>{buyerFees.base}</span></div>
      {#if buyerFees.feeRowLabel}
        <div class="pay-receipt-row pay-receipt-fee"><span>{buyerFees.feeRowLabel}</span><span>{buyerFees.fee}</span></div>
      {/if}
      <div class="pay-receipt-row pay-receipt-total"><span>Total</span><span>{buyerFees.cardTotal ?? priceLabel}</span></div>
    </div>
  {/if}

  <!-- Details first, Pay last: the buyer fills in what Pay needs before reaching it. -->
  {#if showEmailInput}
    <input
      class="stripe-email-input"
      type="email"
      placeholder="Email for your ticket"
      aria-label="Email for your ticket"
      autocomplete="email"
      value={stripeEmail}
      oninput={(e) => onStripeEmailChange((e.target as HTMLInputElement).value)}
    />
    <input
      class="stripe-email-input stripe-email-confirm"
      type="email"
      placeholder="Confirm email"
      aria-label="Confirm email"
      autocomplete="email"
      aria-invalid={emailMismatch}
      aria-describedby={emailMismatch ? mismatchId : undefined}
      value={emailConfirm}
      oninput={(e) => onEmailConfirmChange((e.target as HTMLInputElement).value)}
      onblur={onEmailConfirmBlur}
    />
    {#if emailMismatch}<p class="stripe-email-error" id={mismatchId} role="alert">The emails don't match</p>{/if}
  {/if}

  <!-- Above the pay button: the choice is offered before the buyer pays. -->
  <div class="pay-marketing">
    <p class="pay-transactional">{TRANSACTIONAL_EMAIL_NOTICE}</p>
    <MarketingControl
      wording={marketingWording}
      ticked={marketingTicked}
      onTickedChange={onMarketingChange}
    />
  </div>

  {#if signInStep}
    <!-- The buyer's words only (owner, 2026-11-25): never how the account keeps it. -->
    <div class="pay-signin">
      <p class="pay-signin-line">Sign in to save this ticket to your WoCo account</p>
      <button class="stripe-btn stripe-btn--primary" disabled={signingIn || soldOut} onclick={onSignIn}>
        {signingIn ? "Signing in..." : "Sign in"}
      </button>
      <!-- Never held by a sign-in that stalls: the buyer can always pay as a guest. -->
      <button class="pay-guest" disabled={soldOut} onclick={onGuest}>Continue as guest</button>
    </div>
  {:else}
  <button
    class="stripe-btn stripe-btn--primary"
    disabled={stripeLoading || soldOut || (showEmailInput && !emailConfirmed)}
    onclick={onCheckout}
  >
    {#if stripeLoading}
      Redirecting to Stripe...
    {:else if soldOut}
      Sold out
    {:else}
      Pay with card {buyerFees?.cardTotal ? `— ${buyerFees.cardTotal}` : `— ${priceLabel}`}
    {/if}
  </button>
  {/if}
  <!-- Point of collection: the email (here or on Stripe's page) goes to the organiser. -->
  <p class="pay-privacy">
    {#if organiserName}
      Your details go to <strong>{organiserName}</strong>, who is responsible for them.
      {PAY_PANEL_PRIVACY_SUMMARY.slice(PAY_PANEL_PRIVACY_SUMMARY.indexOf("WoCo uses"))}
    {:else}
      {PAY_PANEL_PRIVACY_SUMMARY}
    {/if}
    <CheckoutNoticeLinks {eventId} {organiserName} />
  </p>

  {#if cryptoFooter}
    <div class="pay-divider">
      <span class="pay-divider-line"></span>
      <span class="pay-divider-text">or</span>
      <span class="pay-divider-line"></span>
    </div>
    <button class="pay-crypto-link" onclick={cryptoFooter.onclick}>
      {cryptoFooter.label}
    </button>
  {/if}
</div>

<style>
  .pay-privacy {
    font-size: 0.6875rem;
    line-height: 1.5;
    color: var(--text-muted);
    margin: 0;
  }

  .pay-marketing {
    display: flex;
    flex-direction: column;
    gap: 0.4375rem;
  }

  .pay-transactional {
    margin: 0;
    font-size: 0.6875rem;
    color: var(--text-secondary);
  }

  .pay-signin {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .pay-signin-line {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--text);
  }

  .pay-guest {
    width: 100%;
    padding: 0.5rem 1rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-secondary);
    background: transparent;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .pay-guest:disabled {
    opacity: 0.5;
  }

  .pay-sheet {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    width: 100%;
    min-width: 260px;
    max-width: 320px;
    padding: 1rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    transition: border-color 0.25s ease, box-shadow 0.25s ease;
  }

  .pay-receipt {
    display: flex;
    flex-direction: column;
    gap: 0.1875rem;
    padding: 0.5rem 0.625rem;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
  }

  .pay-receipt-row {
    display: flex;
    justify-content: space-between;
    color: var(--text-secondary);
  }

  .pay-receipt-fee {
    color: var(--text-muted);
    font-size: 0.6875rem;
  }

  .pay-receipt-total {
    border-top: 1px solid var(--border);
    padding-top: 0.25rem;
    margin-top: 0.125rem;
    font-weight: 600;
    color: var(--text);
  }

  .pay-divider {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0.5rem 0;
  }

  .pay-divider-line {
    flex: 1;
    height: 1px;
    background: var(--border);
  }

  .pay-divider-text {
    font-size: 0.6875rem;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .stripe-btn {
    width: 100%;
    padding: 0.625rem 1rem;
    font-size: 0.8125rem;
    font-weight: 600;
    border-radius: var(--radius-sm);
    background: var(--accent);
    color: var(--accent-ink);
    white-space: nowrap;
    transition: background 0.2s ease, opacity 0.2s ease;
  }

  .stripe-btn--primary {
    padding: 0.75rem 1rem;
    font-size: 0.875rem;
    border-radius: var(--radius-md);
    background: var(--accent);
    box-shadow: 0 2px 12px -2px color-mix(in srgb, var(--accent) 30%, transparent);
  }

  .stripe-btn--primary:hover:not(:disabled) {
    background: var(--accent-hover);
    box-shadow: 0 4px 16px -2px color-mix(in srgb, var(--accent) 40%, transparent);
  }

  .stripe-btn:hover:not(:disabled) {
    background: var(--accent-hover);
  }

  .stripe-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .pay-crypto-link {
    width: 100%;
    padding: 0.5rem;
    font-size: 0.75rem;
    color: var(--accent-text);
    text-align: center;
    transition: opacity var(--transition);
  }

  .pay-crypto-link:hover {
    opacity: 0.75;
    text-decoration: underline;
  }

  .stripe-email-input {
    width: 100%;
    padding: 0.5rem 0.75rem;
    font-size: 0.8125rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-input);
    color: var(--text);
    margin-top: 0.375rem;
  }

  .stripe-email-input::placeholder {
    color: var(--text-muted);
  }

  /* Pairs with the box above: the sheet's gap would split them. */
  .stripe-email-confirm {
    margin-top: -0.375rem;
  }

  .stripe-email-error {
    margin: -0.5rem 0 0;
    font-size: 0.6875rem;
    color: var(--error);
  }
</style>
