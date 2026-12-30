<script lang="ts">
  import type { OrderField, PaymentConfig } from "@woco/shared";
  import type { SealedBoxV2 } from "@woco/shared/crypto/sealed-box-shape";
  import { CURRENCY_SYMBOLS, FEATURES, calculateBuyerFees } from "@woco/shared";
  import type { HoldingRequestV1 } from "@woco/shared/holding/request";
  import { requireAccountForAction } from "../../auth/ensure-action.js";
  import { isSeatHoldLost, seatedHoldFees, type SeatedHold } from "@woco/shared/seating/reserve";
  import { loadOrderKey } from "./claim/order-key.js";
  import type { PreparedOrder } from "../../api/stripe.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { getClaimStatus } from "../../api/events.js";
  import { CheckoutError, createCheckoutSession, OrderKeyStaleError } from "../../api/stripe.js";
  import type { MarketingMode, SeriesClaimStatus } from "@woco/shared";
  import { isMarketingChanged, listKeeps, MARKETING_CURRENT_VERSION, marketingChoice, marketingWording as buildMarketingWording, shownMarketingMode } from "@woco/shared";
  import { buyerEmailConfirmed, buyerEmailMismatch, ORDER_EMAIL_FIELD_ID, orderFieldRequired, orderFormCollectsEmail, orderFormShown, resolveBuyerEmail } from "@woco/shared";
  import { cacheGet, cacheSet, cacheKey, TTL } from "../../cache/cache.js";
  import { onDestroy, onMount, tick } from "svelte";
  import { buildOrderSnapshot as buildOrderSnapshotPure } from "./claim/helpers.js";
  import StripeSuccessCard from "./claim/StripeSuccessCard.svelte";
  import ReservationPill from "./claim/ReservationPill.svelte";
  import StripePayPanel from "./claim/StripePayPanel.svelte";
  import OrderForm from "./claim/OrderForm.svelte";
  import { useReservation } from "./claim/useReservation.svelte.js";
  import { useOrderPrefetch } from "./claim/useOrderPrefetch.svelte.js";
  import { useStripeSuccess } from "./claim/useStripeSuccess.svelte.js";

  // Stripe checkout is the ONLY purchase path — the v1 claim rail (free /
  // email / crypto-proof claims against POST .../claim) was deleted with the
  // rail; tickets mint on-chain in the webhook. Free events need a v2 mint
  // path before freeEventsAllowed can flip back on.

  interface Props {
    eventId: string;
    seriesId: string;
    /** Content address of the organiser's X-Wing order key (#642). The key is
     *  fetched and VERIFIED here; nothing is sealed to an unverified key. */
    encryptionKeyRef?: string;
    /** Order form fields — present when event collects info */
    orderFields?: OrderField[];
    /** Override API base URL — used when event is hosted on an organiser's own server */
    apiUrl?: string;
    /** Payment config — pricing + Stripe availability */
    payment?: PaymentConfig;
    /** Number of tickets requested (default 1) */
    quantity?: number;
    /**
     * Pre-arm the reservation trigger on mount. Use this when the user has
     * already committed to checkout before ClaimButton renders (e.g. tapped
     * "Get tickets" on EventPage). Without `eager`, the reservation pill only
     * appears once they click a payment button inside the claim panel — which
     * is too late, because the seat hold is most valuable BEFORE they start
     * filling out the form.
     */
    eager?: boolean;
    /** Organiser display name, shown in the checkout privacy notice so the buyer
     *  is told who actually receives their details. Falls back to generic wording. */
    organiserName?: string;
    /** #644: the server says the event is cancelled, whatever the page's feed says. */
    oncancelled?: () => void;
    /**
     * Allocated seating: the seats the buyer already holds (the seat map placed the hold).
     * Then this pays for that hold at the server's prices and makes no hold of its own;
     * `quantity` must be its seat count. Absent: general admission, as always.
     */
    hold?: SeatedHold;
    /** That hold can no longer be paid as it is (`isSeatHoldLost`): the seat map holds again. */
    onholdlost?: (message: string) => void;
    /** Pay was pressed (true) or came to nothing (false): the page locks its ticket choice meanwhile. */
    onpaying?: (paying: boolean) => void;
  }

  let { eventId, seriesId, encryptionKeyRef, orderFields, apiUrl, payment, quantity = 1, eager = false, organiserName, oncancelled, hold, onholdlost, onpaying }: Props = $props();

  /**
   * The organiser's order key, verified against `encryptionKeyRef`. The form only
   * renders with it in hand (`orderFormShown` takes the bytes, not the ref), and
   * a checkout WITH an order form is refused until it is — taking an order whose
   * answers could not be sealed would drop what the organiser marked required.
   */
  let orderKey = $state<Uint8Array | undefined>(undefined);
  let orderKeyState = $state<"none" | "loading" | "ready" | "failed">("none");
  // The ref `orderKey`'s bytes were verified against - what a box declares it was
  // sealed to (#186), never a ref whose key is still loading.
  let orderKeyFor = $state<string | undefined>(undefined);
  // The key the server named after refusing a box sealed to an older one (#186).
  let keyRefOverride = $state<string | null>(null);
  const orderKeyRef = $derived(keyRefOverride ?? encryptionKeyRef);
  let staleRetried = false;

  function loadKey(): void {
    const ref = orderKeyRef;
    if (!ref) {
      orderKeyState = "none";
      return;
    }
    orderKeyState = "loading";
    loadOrderKey(ref).then(
      (key) => {
        if (orderKeyRef !== ref) return;
        orderKey = key;
        orderKeyFor = ref;
        orderKeyState = "ready";
      },
      (err) => {
        if (orderKeyRef !== ref) return;
        console.warn("[ClaimButton] order key unavailable:", err);
        orderKeyState = "failed";
      },
    );
  }
  $effect(loadKey);

  /**
   * Link the purchase to the signed-in account only when that costs no prompt:
   * a session key already on this device. Otherwise the buyer checks out as a
   * guest by email — paying by card must never open a wallet. Read once per
   * Pay click, so the email field shown and the request sent always agree.
   */
  const linked = $derived(auth.isAuthenticated);

  /**
   * Signed out, in the app (a login modal is mounted): before paying, "Sign in" or
   * "Continue as guest" (owner, 2026-11-25). Behind receipts, as the reason it is
   * offered; never on a deployed site or the embed, which mount no modal. Signing in is
   * never required: a guest pays exactly as before.
   */
  let guestChosen = $state(false);
  let signingIn = $state(false);
  const signInStep = $derived(FEATURES.holdingReceiptsAllowed && loginRequest.available && !linked && !guestChosen);
  async function signInToBuy(): Promise<void> {
    intentToCheckout = true;
    signingIn = true;
    try {
      await requireAccountForAction({ context: "checkout" });
    } catch (e) {
      console.warn("[ClaimButton] sign-in at checkout did not finish:", e);
    } finally {
      signingIn = false;
    }
  }
  function continueAsGuest(): void {
    intentToCheckout = true;
    guestChosen = true;
  }
  const isPaid = $derived(!!payment && parseFloat(payment.price) > 0);
  const hasStripe = $derived(!!payment?.stripeEnabled);
  let stripeLoading = $state(false);
  let stripeEmail = $state("");
  /** The Confirm email box beside whichever box holds the ticket address (#982). */
  let emailConfirm = $state("");
  /** The buyer has left the confirm box: any mismatch shows from then on. */
  let emailConfirmSettled = $state(false);
  // eventId/seriesId are per-mount stable (component remounts per series) —
  // the init-time captures below are intentional.
  // svelte-ignore state_referenced_locally
  const stripeSuccess = useStripeSuccess({ eventId, seriesId });

  const buyerFees = $derived(hold ? seatedHoldFees(hold) : calculateBuyerFees(payment, quantity));

  const priceLabel = $derived(
    payment
      ? `${CURRENCY_SYMBOLS[payment.currency] || ""}${payment.price}`
      : "",
  );

  // ──────────────────────────────────────────────────────────────
  // Status + purchase state. Synchronous cache init — runs before first
  // render so availability shows immediately. The status is anonymous data
  // (supply counts only) — the server no longer returns per-user fields.
  // ──────────────────────────────────────────────────────────────
  // svelte-ignore state_referenced_locally
  const _statusKey = cacheKey.claimStatus(eventId, seriesId, "anon");
  // svelte-ignore state_referenced_locally
  const _cachedStatus = cacheGet<SeriesClaimStatus>(_statusKey);

  let status = $state<SeriesClaimStatus | null>(_cachedStatus);
  let error = $state<string | null>(null);
  /** Buyer returned from a successful Stripe checkout this session. */
  let claimed = $state(false);

  let showOrderForm = $state(false);
  let formData = $state<Record<string, string>>({});
  /**
   * The marketing control, in the mode the organiser's confirmed notice sets
   * (claim-status; consent until it says otherwise). Both checkout panels show it,
   * so the choice is always offered and always sent: an untouched box is a NO in
   * consent mode and the soft opt-in in own-events mode. The box is kept with the
   * mode it was ticked under - ticked under one mode it means the opposite in
   * the other, so a mode change reads it as unticked.
   */
  const marketingMode = $derived<MarketingMode>(shownMarketingMode(status));
  const marketingOrganiser = $derived(status?.marketingOrganiser ?? organiserName);
  /** What the control says, naming what the list keeps from this event's questions.
   *  Both panels render this object and checkout sends it, so they cannot differ. */
  const marketingWording = $derived(
    buildMarketingWording(marketingMode, MARKETING_CURRENT_VERSION[marketingMode], marketingOrganiser, listKeeps(orderFields))!,
  );
  let marketingBox = $state<{ mode: MarketingMode; ticked: boolean }>({ mode: "consent", ticked: false });
  const marketingTicked = $derived(marketingBox.mode === marketingMode && marketingBox.ticked);
  function setMarketingTicked(ticked: boolean): void {
    marketingBox = { mode: marketingMode, ticked };
  }
  /** Whether the SHOWN order form collects the ticket address - the shared
   *  rule (#597), so the inline box is hidden only when there is a field on
   *  screen to type into. */
  const hasEmailField = $derived(orderFormCollectsEmail(orderFields, orderKey));
  const hasOrderForm = $derived(orderFormShown(orderFields, orderKey));
  /** Our own email box's address, while that box is the one on screen: never with a
   *  form field to type into. Every card order has one or the other, signed in or not:
   *  a ticket's QR reaches the buyer only by email (owner, 2026-12-02). */
  const inlineEmail = (): string => (!hasEmailField ? stripeEmail.trim() : "");
  /** The address the buyer typed for the ticket, as the confirm box must repeat it. */
  const typedEmail = $derived(hasEmailField ? formData[ORDER_EMAIL_FIELD_ID] ?? "" : inlineEmail());
  const emailConfirmed = $derived(buyerEmailConfirmed(typedEmail, emailConfirm));
  const emailMismatch = $derived(buyerEmailMismatch(typedEmail, emailConfirm, emailConfirmSettled));

  /** True while we refresh availability when the form opens. */
  let prefetching = $state(false);
  /** Bumped by hover/focus/touchstart on Pay to fire pre-upload immediately. */
  let payHoverTick = $state(0);
  /** Guards the reservation trigger — must be flipped by an explicit user
   *  gesture (or the `eager` prop) so every ClaimButton on the page doesn't
   *  reserve a slot on mount. */
  // svelte-ignore state_referenced_locally
  let intentToCheckout = $state(eager);

  const formValid = $derived(() => {
    if (!emailConfirmed) return false;
    if (!orderFields?.length) return true;
    const fieldsFilled = orderFields.every((f) =>
      !orderFieldRequired(f, { canUseAccount: false }) || (formData[f.id] ?? "").trim().length > 0
    );
    // With no email field in the form, OrderForm shows its own email box - the
    // ticket's only address, so it gates Pay as well (#639).
    return fieldsFilled && (hasEmailField || stripeEmail.trim().length > 0);
  });

  const getEmailFromForm = (): string | null =>
    resolveBuyerEmail(formData, orderFields, orderKey, "");

  function applyStatus(s: SeriesClaimStatus) {
    status = s;
    if (s.cancelled) oncancelled?.();
  }

  function refreshStatus(): void {
    void refreshStatusNow();
  }

  async function refreshStatusNow(): Promise<void> {
    try {
      const fresh = await getClaimStatus(eventId, seriesId, undefined, undefined, apiUrl);
      if (!fresh) return;
      cacheSet(_statusKey, fresh, TTL.CLAIM_STATUS);
      applyStatus(fresh);
    } catch {
      // Background fetch — cached data stays shown.
    }
  }

  // Reset transient checkout state if the page is restored from bfcache after
  // the buyer navigates back from Stripe. Without this, stripeLoading sticks
  // at true and the Pay button renders "Processing…" indefinitely.
  onMount(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        clearTimeout(leaveTimer);
        leaving = false;
        stripeLoading = false;
        error = null;
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  });

  onMount(() => {
    // Stripe-return path: success modal was hydrated synchronously at script
    // init. Mark claimed so the order form doesn't render, scrub the URL hash
    // so a refresh doesn't re-fire detection, and fire one status refresh so
    // the stock counter eventually catches up. No polling — email is the
    // delivery channel, not the UI.
    if (stripeSuccess.wasReturn) {
      claimed = true;
      stripeSuccess.consumeReturnHash();
    }
    refreshStatus();
  });

  /**
   * Refresh availability the moment the order form opens.
   *
   * Rationale: the shown `status` may be minutes stale (cache TTL). By the time
   * the user finishes typing and hits Pay, stock could have moved. Re-reading
   * here gives the user live "Only N left" / sold-out feedback WHILE typing —
   * cheaper than the alternative of paying, then seeing an auto-refund.
   */
  $effect(() => {
    if (!showOrderForm) return;
    if (claimed) return;
    prefetching = true;
    getClaimStatus(eventId, seriesId, undefined, undefined, apiUrl)
      .then((fresh) => {
        if (!fresh) return;
        cacheSet(_statusKey, fresh, TTL.CLAIM_STATUS);
        applyStatus(fresh);
      })
      .catch(() => { /* background fetch — silently ignore */ })
      .finally(() => { prefetching = false; });
  });

  // ──────────────────────────────────────────────────────────────
  // Pre-upload + reservation hooks
  // ──────────────────────────────────────────────────────────────
  // The key is part of the snapshot: a box sealed to a key since replaced is stale (#186).
  const buildOrderSnapshot = (link: boolean = linked): string => buildOrderSnapshotPure(
    formData,
    getEmailFromForm() ?? inlineEmail(),
    link ? auth.parent?.toLowerCase() ?? "" : "",
  ) + `|${orderKeyFor ?? ""}`;

  // svelte-ignore state_referenced_locally
  const orderPrefetch = useOrderPrefetch({
    eventId,
    seriesId,
    getKey: () => orderKey,
    getKeyRef: () => orderKeyFor,
    getShouldPrefetch: () => showOrderForm && !!orderKey && formValid(),
    getSnapshot: () => buildOrderSnapshot(),
    getFormData: () => formData,
    getEmail: () => getEmailFromForm() ?? inlineEmail(),
    getAddress: () => (linked ? auth.parent?.toLowerCase() ?? "" : ""),
    getQuantity: () => quantity,
    getPayHoverTick: () => payHoverTick,
  });

  /**
   * Server-side seat hold — fires whenever a paid-event buyer is actively in
   * the checkout flow. Abuse is bounded by clientKey dedup (one hold per
   * browser per series), per-IP cap, 10-min TTL.
   */
  // svelte-ignore state_referenced_locally
  const reservationHook = useReservation({
    eventId,
    seriesId,
    getQuantity: () => quantity,
    getShouldHold: () => {
      const alreadyDone = claimed || stripeSuccess.visible;
      // A seated order's hold is the seat map's, never a count hold here.
      return !hold && isPaid && !alreadyDone && quantity >= 1 && (
        // Order form open — explicit user action opened it
        showOrderForm ||
        // Fee sheet visible + the buyer has clicked a payment button (or the
        // parent pre-armed via `eager`).
        (intentToCheckout && hasStripe)
      );
    },
  });

  // Not on sale at all (no confirmed privacy notice, or an event that must be
  // published again): close the form so nobody keeps typing details - or has an
  // order box prepared - for a sale the server will refuse.
  $effect(() => {
    if (reservationHook.closed) {
      showOrderForm = false;
      intentToCheckout = false;
    }
  });

  // Note: we deliberately do NOT release the reservation on pagehide or
  // component unmount. The 10-min TTL is the buyer's window; closing the
  // tab and reopening should resume the SAME hold with the SAME deadline.
  // Releasing on unload would let a buyer extend their lock indefinitely by
  // closing+reopening the page.

  /** sessionStorage key for stashing purchase context across Stripe redirect */
  // svelte-ignore state_referenced_locally
  const STRIPE_FORM_KEY = `woco:stripe-form:${eventId}:${seriesId}`;

  const QUANTITY_CHANGED = "You changed the number of tickets. Check the total, then try again.";

  // The buyer has moved on: the panel's X, the one thing on a website page that is not
  // locked, or another page removes this button. A Pay still waiting would otherwise
  // carry on and take them to Stripe.
  let gone = false;
  onDestroy(() => {
    gone = true;
    clearTimeout(leaveTimer);
    onpaying?.(false);
  });

  // From the press until Stripe's page opens, nothing about the order can be changed:
  // this component's own fields (the fieldset below) and the page's ticket choice.
  $effect(() => { onpaying?.(stripeLoading); });
  // On the way to Stripe the lock stays: the browser can take seconds to leave.
  // A buyer who stopped it from leaving gets the page back after this long.
  const LEAVE_MS = 15_000;
  let leaving = false;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;

  async function handleStripeCheckout() {
    // The number on screen at this click. The page locks its ticket count from here on
    // (`onpaying`); it is checked below all the same, as this button cannot see that it did.
    const clickedQuantity = quantity;
    intentToCheckout = true;
    // An order form the organiser asked for, whose key we could not verify: no
    // form can render and nothing could be sealed, so do not take the order (#642).
    if (orderFields?.length && orderKeyRef && !orderKey) {
      error = orderKeyState === "loading"
        ? "Loading the order form securely - try again in a moment."
        : "We couldn't load this event's order form securely. Check your connection and try again.";
      if (orderKeyState === "failed") loadKey();
      return;
    }
    // If there's an order form and it hasn't been shown yet, show it first
    if (hasOrderForm && !showOrderForm) {
      showOrderForm = true;
      return;
    }
    // The server could not count the tickets just now (SUPPLY_UNKNOWN): never pay
    // without a hold then - checkout would charge for supply nobody counted. Read
    // the ANSWER to the hold request in flight, not the one before it (a click
    // during the first request, or during a retry, would otherwise see no pause),
    // then ask for the hold again; the buyer pays once it is granted.
    if (!hold) {
      stripeLoading = true;
      try {
        // With no order form this click is what asks for the hold (`intentToCheckout`
        // above): let that effect send the request before looking for one in flight.
        await tick();
        await reservationHook.settled();
      } finally {
        stripeLoading = false;
      }
      if (reservationHook.paused) {
        reservationHook.retry();
        return;
      }
    }

    stripeLoading = true;
    error = null;
    const linkAccount = linked;
    try {
      const email = getEmailFromForm() || inlineEmail() || undefined;
      const address = linkAccount ? auth.parent?.toLowerCase() || undefined : undefined;
      if (!email) {
        // Signing in never stands in for the email: the ticket's QR is in it.
        error = "Please enter an email address to continue.";
        return;
      }
      // The form is on screen by now (the early return above), so this is the
      // pair the buyer sees. A typo'd address loses the ticket (#982).
      if (!emailConfirmed) {
        error = "The emails don't match.";
        return;
      }

      // A signed-in buyer's receipts (spec-receipt-note 5.1): made while the order is
      // sealed below, asking nothing and bounded. Null = this sale goes on as before.
      const holdingPrep: Promise<HoldingRequestV1 | null> =
        linkAccount && FEATURES.holdingReceiptsAllowed
          ? import("../../holding/checkout-holding.js").then((m) => m.liveCheckoutHolding(clickedQuantity)).catch(() => null)
          : Promise.resolve(null);

      // Pre-upload encrypted order to Swarm BEFORE the Stripe redirect. Fast
      // path: the prefetch hook already did this while the user was typing and
      // we have the ref in hand — skip the upload entirely. Slow path (user
      // clicked Pay before the debounce fired, or the pre-upload failed): pass
      // the raw encryptedOrder to /create-checkout, which uploads it in
      // parallel with the Stripe session creation so latency is hidden behind
      // the Stripe API call we'd be doing anyway.
      let preparedOrder: PreparedOrder | undefined;
      let inlineEncryptedOrder: SealedBoxV2 | undefined;
      if (orderKey) {
        // Only reuse the pre-uploaded ref if it still matches the live form
        // snapshot. Otherwise the user kept typing after the upload finished
        // and the ref now points at a stale box — fall back to inline
        // upload, which seals the current formData.
        const liveSnapshot = buildOrderSnapshot(linkAccount);
        if (orderPrefetch.ref && orderPrefetch.refSnapshot === liveSnapshot) {
          preparedOrder = orderPrefetch.ref;
        } else if (orderPrefetch.inflight) {
          // A pre-upload is in flight — await it instead of starting a duplicate
          // inline upload. Bound the wait so a stuck Swarm upload can't hang
          // the Pay click indefinitely; on timeout we fall through to inline.
          try {
            const result = await Promise.race([
              orderPrefetch.inflight,
              new Promise<{ ref: null; snapshot: null }>((resolve) =>
                setTimeout(() => resolve({ ref: null, snapshot: null }), 2000)
              ),
            ]);
            if (result.ref && result.snapshot === liveSnapshot) {
              preparedOrder = result.ref;
            }
          } catch {
            // Awaiting the pre-upload threw — drop through to inline upload below.
          }
        }
        if (!preparedOrder) {
          try {
            const { sealBoxJson, orderSealContext } = await import("@woco/shared/crypto/sealed-box");
            inlineEncryptedOrder = await sealBoxJson(
              orderKey,
              {
                fields: formData,
                seriesId,
                ...(address ? { claimerAddress: address } : {}),
                ...(email ? { claimerEmail: email } : {}),
              },
              orderSealContext(eventId, seriesId),
            );
          } catch (err) {
            console.warn("[ClaimButton] seal failed, /create-checkout will run without order ref:", err);
          }
        }
      }

      const holding = await holdingPrep;

      if (gone) return;
      // Never order a number the buyer did not press Pay on. Sending the old one is no
      // answer either: its hold is already being swapped for the new number's.
      if (quantity !== clickedQuantity) {
        error = QUANTITY_CHANGED;
        return;
      }

      // Persist email + quantity so the success card can render after the
      // Stripe redirect even before the webhook has confirmed the claim.
      // `linked` tells the return screen whether the ticket goes into the
      // passport by itself, or from the email; `receiptInEmail`, whether the
      // receipt does (no sealed secret sent: fulfilment emails a Keep link).
      sessionStorage.setItem(STRIPE_FORM_KEY, JSON.stringify({
        claimerEmail: email,
        quantity,
        linked: linkAccount,
        receiptInEmail: !holding,
      }));
      const { url } = await createCheckoutSession({
        eventId,
        seriesId,
        claimerEmail: email,
        ...(holding ? { holding } : {}),
        quantity: quantity > 1 ? quantity : undefined,
        preparedOrder,
        encryptedOrder: !preparedOrder ? inlineEncryptedOrder : undefined,
        encryptionKeyRef: orderKeyFor,
        reservationId: hold?.reservationId ?? reservationHook.reservation?.reservationId,
        // The panel on screen showed this control (the form, when it is open -
        // handleStripeCheckout returns early to show it and is re-entered).
        marketing: marketingChoice(marketingMode, marketingTicked, showOrderForm ? "order-form" : "pay-panel", marketingWording),
        linkAccount,
      });
      // The hold keeps its unused payment page, as when a buyer comes Back from Stripe:
      // the server closes that page when they pay for this ticket type again.
      if (gone) return;
      // Server has stamped reservationId into Stripe metadata; webhook
      // consumes it. Clear local state (incl. sessionStorage) so back-nav
      // doesn't show a phantom countdown for a hold that's about to be
      // consumed by Stripe.
      reservationHook.clearForCheckout();
      // Remember which series we were buying so EventPage can auto-select on return
      try { sessionStorage.setItem(`woco:stripe-returning:${eventId}`, seriesId); } catch { /* ignore */ }
      // replace() so the dead Stripe checkout URL doesn't sit in the back-button
      // history. After Stripe's cancel redirect lands the buyer back on the
      // event page, Back goes to the events list, not into a stale Stripe session.
      leaving = true;
      leaveTimer = setTimeout(() => { leaving = false; stripeLoading = false; }, LEAVE_MS);
      window.location.replace(url);
    } catch (err) {
      // Sealed to a key the organiser has since replaced (#186): take the key the
      // server names - verified against its ref - re-seal, and try ONCE more.
      if (err instanceof OrderKeyStaleError && err.current && err.current !== orderKeyFor && !staleRetried) {
        staleRetried = true;
        try {
          keyRefOverride = err.current;
          const key = await loadOrderKey(err.current);
          orderKey = key;
          orderKeyFor = err.current;
          orderKeyState = "ready";
          stripeLoading = false;
          if (gone) return;
          // The retry reads the number afresh, and nobody pressed Pay for a new one.
          if (quantity !== clickedQuantity) {
            error = QUANTITY_CHANGED;
            return;
          }
          await handleStripeCheckout();
          return;
        } catch (retryErr) {
          error = retryErr instanceof Error ? retryErr.message : "Failed to start checkout";
        } finally {
          staleRetried = false;
        }
        return;
      }
      // The organiser's notice now sets the other control, or the control's words
      // changed. Nothing was charged: show the current one (the box reads unticked
      // under a new mode) and let the buyer choose again.
      if (err instanceof CheckoutError && isMarketingChanged(err.code)) {
        error = err.message;
        await refreshStatusNow();
        return;
      }
      if (hold && onholdlost && err instanceof CheckoutError && isSeatHoldLost(err.code)) {
        onholdlost(err.message);
        return;
      }
      error = err instanceof Error ? err.message : "Failed to start checkout";
    } finally {
      if (!leaving) stripeLoading = false;
    }
  }
</script>

<div class="claim-area" class:held={!!hold}>
  <fieldset class="pay-lock" disabled={stripeLoading}>
  <ReservationPill
    reservation={reservationHook.reservation}
    secsLeft={reservationHook.secsLeft}
    expired={reservationHook.expired}
    error={reservationHook.error}
    paused={reservationHook.paused}
    onretry={reservationHook.retry}
  />
  {#if claimed && isPaid}
    <!--
      Paid tickets support multi-purchase. Keep the buy UI available and
      surface the purchase in a subtle chip above it.
    -->
    <div class="own-chip" role="status">
      <span class="own-chip-dot" aria-hidden="true">&#10003;</span>
      <span class="own-chip-text">You own this ticket</span>
      <span class="own-chip-hint">Buy another below</span>
    </div>
  {/if}
  {#if status?.cancelled}
    <!-- #644: the server's word, from claim-status — covers a page whose feed
         was not re-signed after the cancellation. -->
    <button class="claim-btn" disabled>Event cancelled</button>
  {:else if reservationHook.closed}
    <button class="claim-btn" disabled>Not on sale yet</button>
  {:else if showOrderForm}
    <OrderForm
      {status}
      {quantity}
      {orderFields}
      {hasEmailField}
      {stripeLoading}
      {buyerFees}
      {priceLabel}
      payPreparing={orderPrefetch.uploading && !orderPrefetch.ref}
      {formValid}
      bind:formData
      bind:stripeEmail
      bind:emailConfirm
      {emailMismatch}
      onEmailConfirmBlur={() => { emailConfirmSettled = true; }}
      {marketingWording}
      {marketingTicked}
      onMarketingChange={setMarketingTicked}
      {organiserName}
      {eventId}
      onStripeCheckout={handleStripeCheckout}
      onPayHover={() => { payHoverTick++; }}
      onCancel={() => { showOrderForm = false; }}
    />
  {:else if isPaid && hasStripe}
    <StripePayPanel
      {buyerFees}
      {priceLabel}
      {stripeLoading}
      soldOut={status?.available === 0}
      {stripeEmail}
      showEmailInput={!hasEmailField && !signInStep}
      {signInStep}
      {signingIn}
      onSignIn={signInToBuy}
      onGuest={continueAsGuest}
      onCheckout={handleStripeCheckout}
      onStripeEmailChange={(v) => { stripeEmail = v; }}
      {emailConfirm}
      {emailConfirmed}
      {emailMismatch}
      onEmailConfirmChange={(v) => { emailConfirm = v; }}
      onEmailConfirmBlur={() => { emailConfirmSettled = true; }}
      {eventId}
      {organiserName}
      {marketingWording}
      {marketingTicked}
      onMarketingChange={setMarketingTicked}
    />
  {:else}
    <!-- No live purchase rail for this series (free events and the crypto
         rail need a v2 mint path — see features.ts). -->
    <button class="claim-btn" disabled>Not currently available</button>
  {/if}
  </fieldset>

  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}
</div>

<!--
  Stripe email-success modal — shown immediately on return from Stripe.
  Email is the hero; no QR/edition (webhook still writing on-chain).
-->
{#if stripeSuccess.email !== null && stripeSuccess.visible}
  <StripeSuccessCard
    email={stripeSuccess.email}
    qty={stripeSuccess.qty}
    ondismiss={stripeSuccess.dismiss}
  />
{/if}

<style>
  .claim-area {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.375rem;
  }
  /* Locks what is inside while Pay is on its way; no box of its own. */
  .pay-lock { display: contents; }
  .pay-lock:disabled :global(:is(input, textarea, select)) {
    opacity: 0.5;
    cursor: not-allowed;
  }
  /* Paying a seat hold, inside the seat map's order panel: that panel's full width. */
  .claim-area.held { align-items: stretch; }
  .claim-area.held :global(.pay-sheet) { max-width: none; }

  .claim-btn {
    padding: 0.5rem 1.25rem;
    font-size: 0.8125rem;
    font-weight: 600;
    border-radius: var(--radius-sm);
    background: var(--accent);
    color: var(--accent-ink);
    white-space: nowrap;
    transition: background var(--transition);
  }

  .claim-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  /* Multi-purchase paid tickets: subtle ownership chip above the buy UI. */
  .own-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.375rem 0.75rem;
    margin-bottom: 0.5rem;
    font-size: 0.75rem;
    line-height: 1.2;
    color: var(--success);
    background: color-mix(in srgb, var(--success) 10%, transparent);
    border: 1px solid color-mix(in srgb, var(--success) 35%, transparent);
    border-radius: var(--radius-sm);
    align-self: flex-end;
  }
  .own-chip-dot {
    font-size: 0.75rem;
    font-weight: 700;
  }
  .own-chip-text {
    font-weight: 600;
  }
  .own-chip-hint {
    color: var(--text-muted);
    font-weight: 400;
  }

  .error {
    color: var(--error);
    font-size: 0.75rem;
    margin: 0;
    text-align: right;
  }
</style>
