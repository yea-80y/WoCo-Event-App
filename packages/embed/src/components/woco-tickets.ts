import { createApiClient, type ApiClient } from "../api/client.js";
import { getStyles } from "./styles.js";
import {
  calculateBuyerFees,
  headlinePrice,
  fetchOrderKey,
  orderFieldRequired,
  isHealthField,
  HEALTH_FIELD_NOTE,
  orderFormShown,
  orderFormCollectsEmail,
  ORDER_EMAIL_FIELD_ID,
  buyerEmailMismatch,
  MARKETING_CURRENT_VERSION,
  listKeeps,
  marketingChoice,
  marketingWording,
  shownMarketingMode,
  TRANSACTIONAL_EMAIL_NOTICE,
  CHECKOUT_PRIVACY_SUMMARY,
  ORGANISER_NOTICE_LINK_LABEL,
  WOCO_POLICY_LINK_LABEL,
  type MarketingMode,
  type MarketingWording,
  type OrderField,
  type PaymentConfig,
} from "@woco/shared";
import { sealBoxJson, orderSealContext, type SealedBoxV2 } from "@woco/shared/crypto/sealed-box";
import { cacheDel, cacheGet, cacheSet, TTL_7D, embedCacheKey } from "../cache.js";
import { EVENT_GONE, EVENT_REMOVED_TEXT } from "@woco/shared/takedown/verdict";
import {
  MAX_QTY,
  seriesPayable,
  salesEnded,
  validateBuyPanel,
  maxSelectableQty,
  buildOrderPayload,
  buildCheckoutBody,
  staleOrderKeyRef,
  isMarketingRefusal,
  reserveOutcome,
  parseReturn,
  resolvePageUrl,
  returnView,
  withoutReturnMarker,
  type ReturnView,
} from "../checkout.js";
import { formatCountdown, holdResult, seatHoldResult, secondsUntil, usableHold, type Hold } from "../reservation.js";
import { isSeatHoldLost, seatedHoldFees, type SeatedHold } from "@woco/shared/seating/reserve";
import { FEATURES } from "@woco/shared/features";
import { WOCO_APP_ORIGIN } from "@woco/shared/auth/passkey-rp";
import { fromFrame, originOf, parseFrameMessage, seatmapFrameUrl, type WidgetMessage } from "../seatmap-bridge.js";

const CLIENT_KEY_STORAGE = "woco:client-id";

interface SeriesSummary {
  seriesId: string;
  name: string;
  description: string;
  totalSupply: number;
  payment?: PaymentConfig;
  /** Allocated seating (docs/SEATING.md): chosen on the plan, in the seat map frame. */
  seating?: { bands: { id: string; price: string }[] };
}

interface EventData {
  eventId: string;
  title: string;
  description: string;
  imageHash: string;
  location: string;
  startDate: string;
  endDate?: string;
  series: SeriesSummary[];
  /** Content address of the organiser's X-Wing order key (#642). */
  encryptionKeyRef?: string;
  orderFields?: OrderField[];
  /** #644: the event was cancelled (the API overlays the server's record). */
  cancelledAt?: string;
}

interface ClaimStatus {
  seriesId: string;
  totalSupply: number;
  claimed: number;
  available: number;
  /** #644: the event was cancelled; `available` then reads 0. */
  cancelled?: boolean;
  /** The marketing control the organiser's confirmed notice sets (soft opt-in, 2026-10-14). */
  marketingMode?: MarketingMode;
  /** The organiser's name as their notice gives it - the own-events sentence names them. */
  marketingOrganiser?: string;
}

interface SeriesState {
  status: ClaimStatus | null;
  /** Reserve + checkout-session round-trip in flight (ends in navigation). */
  busy: boolean;
  error: string | null;
  /** Buy panel expanded (order form + email + quantity + consent). */
  buyOpen: boolean;
  quantity: number;
  /** Email + marketing box live in state, not just the DOM: a quantity change
   *  re-renders the card to refresh the total, which would otherwise wipe
   *  what the buyer already typed/ticked. */
  email: string;
  /** Confirm email (#982), beside whichever box holds the ticket address. */
  emailConfirm: string;
  /** The buyer has left the confirm box: any mismatch shows from then on. */
  emailConfirmSettled: boolean;
  /** The marketing control as last RENDERED, and its box. Checkout sends this,
   *  never a mode re-derived from a status that arrived after the render: what
   *  is sent must be what the buyer saw. */
  marketing: { mode: MarketingMode; ticked: boolean; wording?: MarketingWording };
  orderFormData: Record<string, string>;
  /** Seat hold placed when the buy panel opened (#568). */
  hold: Hold | null;
  /** Why a hold was refused, shown in the panel (sold out, held by others, sales closed). */
  holdError: string | null;
  /** The hold ran out with the panel still open; waits for "try again" or a quantity change. */
  holdExpired: boolean;
  /** The server's reason this series is not on sale at all; the panel stays closed. */
  closed: string | null;
  /** Allocated seating: the seats held from the seat map, with the server's prices. */
  seated: SeatedHold | null;
}

export class WocoTickets extends HTMLElement {
  private api: ApiClient | null = null;
  private event: EventData | null = null;

  /**
   * The organiser's order key, fetched by the event's `encryptionKeyRef` from the
   * WoCo gateway (Etherna sends no CORS) and VERIFIED against it (#642). The order
   * form renders only with it in hand, and nothing is sealed to anything else.
   * Trust note: the ref itself is as trustworthy as `/api/events/:id`, which this
   * widget already trusts for the price.
   */
  private orderKey: Uint8Array | null = null;
  private orderKeyFor: string | null = null;
  private orderKeyPending: Promise<Uint8Array | null> | null = null;

  private ensureOrderKey(): Promise<Uint8Array | null> {
    const ref = this.event?.encryptionKeyRef;
    if (!ref) {
      this.orderKey = null;
      this.orderKeyFor = null;
      return Promise.resolve(null);
    }
    if (this.orderKeyFor === ref && this.orderKey) return Promise.resolve(this.orderKey);
    if (this.orderKeyFor === ref && this.orderKeyPending) return this.orderKeyPending;
    this.orderKeyFor = ref;
    this.orderKey = null;
    const pending: Promise<Uint8Array | null> = fetchOrderKey(ref, "https://gateway.woco-net.com")
      .then(
        (key) => {
          if (this.orderKeyFor === ref) this.orderKey = key;
          return key;
        },
        () => null,
      )
      .finally(() => {
        if (this.orderKeyPending === pending) this.orderKeyPending = null;
      });
    this.orderKeyPending = pending;
    return pending;
  }

  /** Load the key for the event just shown, and re-render once it is in hand. */
  private refreshOrderKey(): void {
    void this.ensureOrderKey().then((key) => {
      if (key && !this.isUserInteracting()) this.render();
    });
  }
  private seriesStates: Map<string, SeriesState> = new Map();
  private shadow: ShadowRoot;
  private delegationSetup = false;
  /** Per-series request counter: a hold response that is no longer the latest request is dropped. */
  private holdSeq: Map<string, number> = new Map();
  private holdTimer: ReturnType<typeof setInterval> | null = null;
  /** What this page load says about a return from Stripe (#567); null when it is not one. */
  private returnState: ReturnView | null = null;

  static get observedAttributes() {
    return ["event-id", "api-url", "theme", "show-image", "show-description"];
  }

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: "open" });
  }

  /** Runs out when the browser never left for Stripe: the buyer stopped it, or the host page does not let its frames leave. */
  private leaveTimer: ReturnType<typeof setTimeout> | undefined;
  private static readonly LEAVE_MS = 15_000;

  /** Unlock every panel a finished checkout left busy. */
  private unlockPanels() {
    clearTimeout(this.leaveTimer);
    for (const [sid, st] of this.seriesStates) {
      if (!st.busy) continue;
      st.busy = false;
      this.updateSeries(sid);
      // Its hold was let go for Stripe. Seats are held from the map only.
      if (st.buyOpen && !st.seated) this.requestHold(sid);
    }
  }

  /** Back from Stripe can bring this page back exactly as it was left: still busy. */
  private readonly onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) this.unlockPanels();
  };

  connectedCallback() {
    window.addEventListener("pageshow", this.onPageShow);
    this.render();
    if (!this.delegationSetup) {
      this.setupDelegation();
      this.delegationSetup = true;
    }
    this.ensureHoldTimer();
    this.checkReturn();
    this.loadEvent();
  }

  disconnectedCallback() {
    // Holds are not released here, as in the main app: the ten minutes belong
    // to the buyer, and the server drops an abandoned hold at its expiry.
    window.removeEventListener("pageshow", this.onPageShow);
    clearTimeout(this.leaveTimer);
    this.stopHoldTimer();
    this.closeSeatmap();
  }

  attributeChangedCallback() {
    // Only reload when already in the DOM — attributeChangedCallback fires once per
    // attribute during initial parse, all before connectedCallback. Without this
    // guard, concurrent loadEvent() calls race and reset state mid-interaction.
    if (this.isConnected) this.loadEvent();
  }

  private get eventId() { return this.getAttribute("event-id") || ""; }
  private get apiUrl() { return this.getAttribute("api-url") || ""; }
  /** Where the hosted legal pages live. Overridable for self-hosted deployments. */
  private static readonly DEFAULT_APP_URL = "https://woco.eth.limo";

  /**
   * Host-page-supplied, so it is interpolated into an `href` and must be a
   * scheme we chose. Escaping cannot help here — `javascript:alert(1)` contains
   * no character `esc()` touches. Allow only http(s) and fall back to the
   * canonical app otherwise.
   *
   * The host page is already fully privileged on its own page, so this is not a
   * privilege boundary. It is here so the widget cannot be turned into the
   * instrument of an injection against a buyer mid-purchase.
   */
  private get appUrl(): string {
    const raw = this.getAttribute("app-url");
    if (!raw) return WocoTickets.DEFAULT_APP_URL;
    try {
      const u = new URL(raw, window.location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return WocoTickets.DEFAULT_APP_URL;
      return u.href.replace(/\/+$/, "");
    } catch {
      return WocoTickets.DEFAULT_APP_URL;
    }
  }
  private get theme() { return (this.getAttribute("theme") || "dark") as "dark" | "light"; }
  private get showImage() { return this.getAttribute("show-image") !== "false"; }
  private get showDescription() { return this.getAttribute("show-description") !== "false"; }

  /**
   * The ORGANISER's privacy notice for this event, hosted on the app (the widget
   * runs on the organiser's domain, which has no notice route of its own). The
   * organiser is the controller for what the buyer types here, so their notice is
   * linked before WoCo's. `appUrl` is scheme-checked; the id is URI-encoded.
   */
  private get organiserNoticeUrl(): string {
    return `${this.appUrl}/#/privacy-notice/${encodeURIComponent(this.eventId)}`;
  }

  /** The organiser page the buyer is on; see resolvePageUrl. Comparing `window.top` is allowed cross-origin. */
  private get pageUrl(): string | undefined {
    let framed: boolean;
    try {
      framed = window.top !== window;
    } catch {
      framed = true;
    }
    return resolvePageUrl(this.getAttribute("page-url"), window.location.href, framed);
  }

  private freshSeriesState(status: ClaimStatus | null = null): SeriesState {
    return {
      status,
      busy: false,
      error: null,
      buyOpen: false,
      quantity: 1,
      email: "",
      emailConfirm: "",
      emailConfirmSettled: false,
      marketing: { mode: "consent", ticked: false },
      orderFormData: {},
      hold: null,
      holdError: null,
      holdExpired: false,
      closed: null,
      seated: null,
    };
  }

  private async loadEvent() {
    if (!this.eventId || !this.apiUrl) return;

    this.api = createApiClient(this.apiUrl);

    // ------------------------------------------------------------------
    // 1. Show cached event immediately — eliminates loading state on
    //    return visits. Render with cached statuses if available.
    // ------------------------------------------------------------------
    const evKey = embedCacheKey.event(this.eventId);
    const cachedEvent = cacheGet<EventData>(evKey);

    if (cachedEvent) {
      this.event = cachedEvent;
      this.refreshOrderKey();
      for (const s of cachedEvent.series) {
        const stKey = embedCacheKey.claimStatus(this.eventId, s.seriesId);
        this.seriesStates.set(s.seriesId, this.freshSeriesState(cacheGet<ClaimStatus>(stKey)));
      }
      this.render(); // Instant render from cache
    } else {
      this.renderLoading();
    }

    // ------------------------------------------------------------------
    // 2. Always fetch fresh in the background — silently patches the
    //    rendered widget if event data or availability counts changed.
    // ------------------------------------------------------------------
    try {
      const resp = await this.api.get<EventData>(`/api/events/${this.eventId}`);
      if (resp.code === EVENT_GONE) {
        cacheDel(evKey);
        this.renderError(EVENT_REMOVED_TEXT);
        return;
      }
      if (!resp.ok || !resp.data) {
        if (!cachedEvent) this.renderError("Event not found");
        return;
      }
      const freshEvent = resp.data;
      cacheSet(evKey, freshEvent, TTL_7D);
      this.event = freshEvent;
      this.refreshOrderKey();

      // Fetch claim statuses in parallel
      const statuses = await Promise.all(
        freshEvent.series.map(async (s) => {
          try {
            const r = await this.api!.get<ClaimStatus>(
              `/api/events/${this.eventId}/series/${s.seriesId}/claim-status`,
            );
            const st = r.data ?? null;
            if (st) cacheSet(embedCacheKey.claimStatus(this.eventId, s.seriesId), st, TTL_7D);
            return st;
          } catch {
            return null;
          }
        }),
      );

      // Fresh statuses go INTO the buyer's state, never a copy of it: a Pay on its way
      // holds the same object, and would unlock and report to the one it was given.
      for (let i = 0; i < freshEvent.series.length; i++) {
        const sid = freshEvent.series[i].seriesId;
        const existing = this.seriesStates.get(sid);
        if (existing) existing.status = statuses[i];
        else this.seriesStates.set(sid, this.freshSeriesState(statuses[i]));
      }

      // Re-render silently — only if not mid-interaction
      if (!this.isUserInteracting()) {
        this.render();
      }
    } catch {
      if (!cachedEvent) this.renderError("Failed to load event");
      // Cached data stays shown — background failure is silent
    }
  }

  /** Re-read one series' claim-status (availability and the marketing mode). Keeps what is shown on a failure. */
  private async refreshStatus(seriesId: string): Promise<void> {
    if (!this.api) return;
    try {
      const r = await this.api.get<ClaimStatus>(`/api/events/${this.eventId}/series/${seriesId}/claim-status`);
      const st = this.seriesStates.get(seriesId);
      if (r.data && st) {
        st.status = r.data;
        cacheSet(embedCacheKey.claimStatus(this.eventId, seriesId), r.data, TTL_7D);
      }
    } catch {
      // The server re-checks the mode at the next attempt anyway.
    }
  }

  /** Returns true if the user has an active buy panel open in any series card. */
  private isUserInteracting(): boolean {
    for (const [, st] of this.seriesStates) {
      if (st.busy || st.buyOpen) return true;
    }
    return false;
  }

  private renderLoading() {
    this.shadow.innerHTML = `
      <style>${getStyles(this.theme)}</style>
      <div class="woco-container">
        <div data-return-slot>${this.renderReturn()}</div>
        <div class="loading">Loading event...</div>
      </div>
    `;
  }

  private renderError(msg: string) {
    this.shadow.innerHTML = `
      <style>${getStyles(this.theme)}</style>
      <div class="woco-container">
        <div class="error-msg">${this.esc(msg)}</div>
      </div>
    `;
  }

  private render() {
    if (!this.event) {
      this.renderLoading();
      return;
    }

    const ev = this.event;
    const beeGw = "https://gateway.woco-net.com";
    const imgSrc = this.showImage && ev.imageHash ? `${beeGw}/bytes/${ev.imageHash}` : "";

    let seriesHtml = "";
    for (const s of ev.series) {
      const st = this.seriesStates.get(s.seriesId);
      seriesHtml += this.renderSeries(s, st);
    }

    const descHtml = this.showDescription && ev.description
      ? `<p class="woco-desc">${this.esc(ev.description)}</p>`
      : "";
    const endedHtml = !ev.cancelledAt && salesEnded(ev)
      ? `<p class="ended-note" role="status">This event has ended - tickets are no longer on sale.</p>`
      : "";

    this.shadow.innerHTML = `
      <style>${getStyles(this.theme)}</style>
      <div class="woco-container">
        <div class="woco-header">
          ${imgSrc ? `<img src="${this.esc(imgSrc)}" alt="${this.esc(ev.title)}" />` : ""}
          <div>
            <h2>${this.esc(ev.title)}</h2>
            ${ev.location ? `<p>${this.esc(ev.location)}</p>` : ""}
          </div>
        </div>
        ${descHtml}
        ${endedHtml}
        <div data-return-slot>${this.renderReturn()}</div>
        <fieldset class="pay-lock"${this.paying() ? " disabled" : ""}>${seriesHtml}</fieldset>
        <div class="powered-by">Powered by WoCo</div>
      </div>
    `;
  }

  /** Replace only the series card for the given seriesId — no full shadow DOM rebuild. */
  private updateSeries(seriesId: string) {
    const lock = this.shadow.querySelector<HTMLFieldSetElement>(".pay-lock");
    if (lock) lock.disabled = this.paying();
    const s = this.event?.series.find((s) => s.seriesId === seriesId);
    if (!s) return;
    const st = this.seriesStates.get(seriesId);
    const existing = this.shadow.querySelector(`[data-series="${CSS.escape(seriesId)}"]`);
    if (!existing) {
      this.render();
      return;
    }
    const tmp = document.createElement("div");
    tmp.innerHTML = this.renderSeries(s, st);
    const newEl = tmp.firstElementChild;
    if (newEl) existing.replaceWith(newEl);
  }

  /** Pay was pressed on some ticket type: until Stripe opens or the press comes to nothing, every ticket type is locked. */
  private paying(): boolean {
    return [...this.seriesStates.values()].some((st) => st.busy);
  }

  /** Attach delegated event listeners once on the shadow root — survive innerHTML resets. */
  private setupDelegation() {
    this.shadow.addEventListener("click", (e) => {
      const target = e.target as Element;

      // data-return-dismiss — close the return-from-Stripe card
      if (target.closest("[data-return-dismiss]")) {
        this.returnState = null;
        this.refreshReturn();
        return;
      }

      // data-seats — a seated ticket type: open the seat map
      const seatsBtn = target.closest<HTMLElement>("[data-seats]");
      if (seatsBtn) {
        this.openSeatmap(seatsBtn.getAttribute("data-seats")!);
        return;
      }

      // data-buy — expand the buy panel
      const buyBtn = target.closest<HTMLElement>("[data-buy]");
      if (buyBtn) {
        const sid = buyBtn.getAttribute("data-buy")!;
        const st = this.seriesStates.get(sid);
        if (st) {
          st.buyOpen = true;
          st.error = null;
          this.updateSeries(sid);
          // Hold when the buyer commits, not at payment: the hold matters most
          // while they are filling in the form.
          this.requestHold(sid);
        }
        return;
      }

      // data-checkout — reserve + create the Stripe session + redirect
      const checkoutBtn = target.closest<HTMLElement>("[data-checkout]");
      if (checkoutBtn) {
        this.handleCheckout(checkoutBtn.getAttribute("data-checkout")!);
        return;
      }

      // data-hold-retry — the expired-hold banner's "try again"
      const retryBtn = target.closest<HTMLElement>("[data-hold-retry]");
      if (retryBtn) {
        this.requestHold(retryBtn.getAttribute("data-hold-retry")!);
        return;
      }

      // data-cancel-order — collapse and reset the buy panel
      const cancelOrderBtn = target.closest<HTMLElement>("[data-cancel-order]");
      if (cancelOrderBtn) {
        const sid = cancelOrderBtn.getAttribute("data-cancel-order")!;
        const st = this.seriesStates.get(sid);
        if (st) {
          this.dropHold(sid, st);
          st.seated = null;
          st.buyOpen = false;
          st.orderFormData = {};
          st.email = "";
          st.emailConfirm = "";
          st.emailConfirmSettled = false;
          st.marketing = { mode: "consent", ticked: false };
          st.quantity = 1;
          st.error = null;
          this.updateSeries(sid);
        }
        return;
      }
    });

    // Field sync — update state without re-rendering (a re-render would drop focus)
    this.shadow.addEventListener("input", (e) => {
      const el = e.target as HTMLElement;
      const emailAttr = el.getAttribute("data-email-input");
      if (emailAttr && el instanceof HTMLInputElement) {
        const st = this.seriesStates.get(emailAttr);
        if (st) {
          st.email = el.value;
          this.refreshEmailMismatch(emailAttr, st);
        }
        return;
      }
      const confirmAttr = el.getAttribute("data-email-confirm");
      if (confirmAttr && el instanceof HTMLInputElement) {
        const st = this.seriesStates.get(confirmAttr);
        if (st) {
          st.emailConfirm = el.value;
          this.refreshEmailMismatch(confirmAttr, st);
        }
        return;
      }
      const attr = el.getAttribute("data-order-field");
      if (!attr) return;
      const [sid, fieldId] = attr.split(":");
      const st = this.seriesStates.get(sid);
      if (!st) return;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
        st.orderFormData[fieldId] = el.value;
        if (fieldId === ORDER_EMAIL_FIELD_ID) this.refreshEmailMismatch(sid, st);
      }
    });

    // `focusout`, not `blur`: only the former bubbles to a delegated listener.
    this.shadow.addEventListener("focusout", (e) => {
      const sid = (e.target as HTMLElement).getAttribute("data-email-confirm");
      const st = sid ? this.seriesStates.get(sid) : undefined;
      if (!sid || !st) return;
      st.emailConfirmSettled = true;
      this.refreshEmailMismatch(sid, st);
    });

    this.shadow.addEventListener("change", (e) => {
      const el = e.target as HTMLElement;

      // Quantity changes the total, so this one re-renders the card. Email and
      // consent survive because they are read back out of state.
      const qtyAttr = el.getAttribute("data-qty-select");
      if (qtyAttr && el instanceof HTMLSelectElement) {
        const st = this.seriesStates.get(qtyAttr);
        if (st) {
          const prev = st.quantity;
          const q = parseInt(el.value, 10);
          st.quantity = Number.isInteger(q) && q >= 1 && q <= MAX_QTY ? q : 1;
          this.updateSeries(qtyAttr);
          if (st.buyOpen && st.quantity !== prev) this.requestHold(qtyAttr);
        }
        return;
      }

      const marketingAttr = el.getAttribute("data-marketing-box");
      if (marketingAttr && el instanceof HTMLInputElement) {
        const st = this.seriesStates.get(marketingAttr);
        if (st) st.marketing.ticked = el.checked;
        return;
      }

      const attr = el.getAttribute("data-order-field");
      if (!attr) return;
      const [sid, fieldId] = attr.split(":");
      const st = this.seriesStates.get(sid);
      if (!st) return;
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        st.orderFormData[fieldId] = el.checked ? "yes" : "";
      }
    });
  }

  /**
   * A page load that is a return from Stripe (#567). Nothing is shown as paid
   * until the server confirms the session; a cancel needs no message at all.
   */
  private async checkReturn() {
    const marker = parseReturn(this.pageUrl);
    if (!marker || !this.eventId || !this.apiUrl) return;
    this.forgetReturnMarker();
    if (marker.kind === "cancelled") return;

    this.returnState = { kind: "checking" };
    this.refreshReturn();
    const params = new URLSearchParams({ eventId: this.eventId, session_id: marker.sessionId });
    const resp = await createApiClient(this.apiUrl)
      .get(`/api/stripe/checkout-status?${params}`)
      .catch(() => null);
    this.returnState = returnView(resp);
    this.refreshReturn();
  }

  /**
   * Drop the marker from the address bar so a refresh is not a second return.
   * Only a top-level page can rewrite its own URL; inside the frame the marker
   * lives in the organiser's address bar, out of reach.
   */
  private forgetReturnMarker() {
    try {
      if (window.top !== window) return;
      const next = withoutReturnMarker(window.location.href);
      if (next !== window.location.href) history.replaceState(history.state, "", next);
    } catch {
      // A sandboxed host page may refuse history writes; the card still shows.
    }
  }

  /** Swap just the return slot, so a buyer already typing in a panel keeps focus. */
  private refreshReturn() {
    const slot = this.shadow.querySelector("[data-return-slot]");
    if (slot) slot.innerHTML = this.renderReturn();
    else this.render();
  }

  /** `quantity` is an integer by returnView; the masked address is escaped like any API text. */
  private renderReturn(): string {
    const r = this.returnState;
    if (!r) return "";
    if (r.kind === "checking") {
      return `<div class="return-card" role="status">Confirming your payment...</div>`;
    }
    if (r.kind === "paid") {
      const n = r.quantity;
      const to = r.emailMasked ? `<strong>${this.esc(r.emailMasked)}</strong>` : "the address you entered";
      return `<div class="return-card return-card--paid" role="status">
          <div class="return-title">Payment confirmed</div>
          <p>${n > 1 ? `Your ${n} tickets are` : "Your ticket is"} on the way to ${to}. Show the QR code in the email at the door.</p>
          <button class="return-dismiss" data-return-dismiss>Done</button>
        </div>`;
    }
    const message = r.kind === "cancelled"
      ? "This event was cancelled, so no ticket was issued. If your payment went through, it is being refunded in full to the card you paid with."
      : r.kind === "unpaid"
        ? "This payment was not completed, so no ticket was issued. You can try again below."
        : "We could not confirm this payment here. If it went through, your ticket is on its way by email.";
    return `<div class="return-card" role="status"><p>${message}</p><button class="return-dismiss" data-return-dismiss>Dismiss</button></div>`;
  }

  /**
   * Point-of-collection notice + marketing control.
   *
   * The widget runs on the ORGANISER'S domain, where the buyer has never seen a
   * WoCo page — so the disclosure and the PECR opt-out have to travel with the
   * form. The control is the one the organiser's notice sets, from claim-status:
   * consent mode's unticked "Email me", or own-events mode's sentence and
   * unticked "Don't email me". Wording comes from the shared function the
   * server rebuilds it with, naming what the list keeps from this event's
   * questions, so the surfaces cannot drift.
   */
  private renderConsent(seriesId: string, st: SeriesState): string {
    const mode = shownMarketingMode(st.status);
    // Written back, as the quantity clamp is: checkout sends what this renders. A
    // box ticked under one mode means the opposite in the other, so it starts unticked.
    if (st.marketing.mode !== mode) st.marketing = { mode, ticked: false };
    const name = typeof st.status?.marketingOrganiser === "string" ? st.status.marketingOrganiser : undefined;
    const w = marketingWording(mode, MARKETING_CURRENT_VERSION[mode], name, listKeeps(this.event?.orderFields))!;
    st.marketing.wording = w;
    return `
      <div class="consent-block">
        <div class="transactional-note">${this.esc(TRANSACTIONAL_EMAIL_NOTICE)}</div>
        ${w.sentence ? `<div class="marketing-sentence">${this.esc(w.sentence)}</div>` : ""}
        <label class="consent-row">
          <input type="checkbox" data-marketing-box="${this.esc(seriesId)}" ${st.marketing.ticked ? "checked" : ""} />
          <span>${this.esc(w.box)}</span>
        </label>
        <div class="privacy-note">
          ${this.esc(CHECKOUT_PRIVACY_SUMMARY)}
          <a href="${this.esc(this.organiserNoticeUrl)}" target="_blank" rel="noopener noreferrer">${this.esc(ORGANISER_NOTICE_LINK_LABEL)}</a>
          ·
          <a href="${this.esc(this.appUrl)}/#/legal/privacy" target="_blank" rel="noopener noreferrer">${this.esc(WOCO_POLICY_LINK_LABEL)}</a>
        </div>
      </div>
    `;
  }

  private get hasOrderForm(): boolean {
    return orderFormShown(this.event?.orderFields, this.orderKey ?? undefined);
  }

  /** True when this series can actually be sold here: Stripe rail on, price > 0. */
  private isPayable(s: SeriesSummary): boolean {
    return seriesPayable(s.payment);
  }

  /** The address typed for the ticket: the form's field when it shows one, else the widget's box. */
  private typedEmail(st: SeriesState): string {
    return orderFormCollectsEmail(this.event?.orderFields, this.orderKey ?? undefined)
      ? st.orderFormData[ORDER_EMAIL_FIELD_ID] ?? ""
      : st.email;
  }

  /** Confirm email under the ticket's address box (#982). Always required: this widget has no account path. */
  private renderEmailConfirm(seriesId: string, st: SeriesState): string {
    const mismatch = buyerEmailMismatch(this.typedEmail(st), st.emailConfirm, st.emailConfirmSettled);
    const lineId = this.esc(this.mismatchLineId(seriesId));
    return `
        <label class="form-field">
          <span class="form-label">Confirm email <span class="required">*</span></span>
          <input type="email" data-email-confirm="${this.esc(seriesId)}" value="${this.esc(st.emailConfirm)}" autocomplete="email" aria-invalid="${mismatch}" ${mismatch ? `aria-describedby="${lineId}"` : ""} />
          <span class="field-error" role="alert" id="${lineId}" data-email-mismatch="${this.esc(seriesId)}" ${mismatch ? "" : "hidden"}>The emails don't match</span>
        </label>
      `;
  }

  private mismatchLineId(seriesId: string): string {
    return `woco-email-mismatch-${seriesId}`;
  }

  /** Toggle the mismatch line in place: a card re-render would drop the buyer's focus mid-typing. */
  private refreshEmailMismatch(seriesId: string, st: SeriesState) {
    const mismatch = buyerEmailMismatch(this.typedEmail(st), st.emailConfirm, st.emailConfirmSettled);
    const sid = CSS.escape(seriesId);
    this.shadow.querySelector(`[data-email-mismatch="${sid}"]`)?.toggleAttribute("hidden", !mismatch);
    const input = this.shadow.querySelector(`[data-email-confirm="${sid}"]`);
    input?.setAttribute("aria-invalid", String(mismatch));
    // Only while the line shows: a hidden element named here is still read out.
    if (mismatch) input?.setAttribute("aria-describedby", this.mismatchLineId(seriesId));
    else input?.removeAttribute("aria-describedby");
  }

  private renderOrderFields(seriesId: string, st: SeriesState): string {
    const fields = this.event?.orderFields ?? [];
    let fieldsHtml = "";

    // `maxlength` is interpolated RAW into a double-quoted attribute below, so
    // escaping is not enough — coerce, because the value is not trustworthy.
    // `OrderField.maxLength` is typed `number?` but that is a COMPILE-TIME claim
    // about our own code; the value arrives as JSON from the event manifest. The
    // server validates orderFields only at create (lib/event/order-fields.ts,
    // #720), and a client-signed event feed can still carry anything. A crafted
    // event carrying `maxLength: '1" onfocus="…'` would otherwise break out of
    // the attribute. Emitting it only when it really is a positive integer
    // enforces the contract the type merely asserts.
    const maxLenAttr = (f: { maxLength?: number }): string =>
      Number.isInteger(f.maxLength) && (f.maxLength as number) > 0
        ? `maxlength="${f.maxLength}"`
        : "";

    for (const f of fields) {
      let inputHtml: string;
      const val = st.orderFormData[f.id] ?? "";

      if (f.type === "textarea") {
        inputHtml = `<textarea data-order-field="${this.esc(seriesId)}:${this.esc(f.id)}" placeholder="${this.esc(f.placeholder || "")}" ${maxLenAttr(f)} rows="2">${this.esc(val)}</textarea>`;
      } else if (f.type === "select" && f.options) {
        const opts = f.options.map((o) =>
          `<option value="${this.esc(o)}" ${val === o ? "selected" : ""}>${this.esc(o)}</option>`
        ).join("");
        inputHtml = `<select data-order-field="${this.esc(seriesId)}:${this.esc(f.id)}"><option value="">Select...</option>${opts}</select>`;
      } else if (f.type === "checkbox") {
        inputHtml = `<label class="checkbox-row"><input type="checkbox" data-order-field="${this.esc(seriesId)}:${this.esc(f.id)}" ${val === "yes" ? "checked" : ""} /><span>${this.esc(f.placeholder || f.label)}</span></label>`;
      } else {
        const autocomplete = f.id === ORDER_EMAIL_FIELD_ID ? 'autocomplete="email"' : "";
        inputHtml = `<input type="${this.esc(f.type)}" data-order-field="${this.esc(seriesId)}:${this.esc(f.id)}" value="${this.esc(val)}" placeholder="${this.esc(f.placeholder || "")}" ${maxLenAttr(f)} ${autocomplete} />`;
      }

      fieldsHtml += `
        <label class="form-field">
          <span class="form-label">${this.esc(f.label)}${orderFieldRequired(f, { canUseAccount: false }) ? ' <span class="required">*</span>' : ""}</span>
          ${inputHtml}
          ${isHealthField(f) ? `<span class="field-note">${this.esc(HEALTH_FIELD_NOTE)}</span>` : ""}
        </label>
      `;
      if (f.id === ORDER_EMAIL_FIELD_ID) fieldsHtml += this.renderEmailConfirm(seriesId, st);
    }

    return fieldsHtml;
  }

  private renderBuyPanel(s: SeriesSummary, st: SeriesState): string {
    const avail = Number(st.status?.available ?? s.totalSupply);
    const maxQty = maxSelectableQty(avail);
    // Write the clamp back: if availability dropped below the picked quantity,
    // the picker shows the clamped value and checkout must charge for exactly
    // what is shown — display and wire may never disagree.
    // A seated order is its held seats, priced by the server: never re-priced or clamped here.
    const seated = st.seated;
    if (!seated) st.quantity = Math.min(st.quantity, maxQty);
    const qty = st.quantity;
    const fees = seated ? seatedHoldFees(seated) : calculateBuyerFees(s.payment, qty);

    let qtyOptions = "";
    for (let i = 1; i <= maxQty; i++) {
      qtyOptions += `<option value="${i}" ${i === qty ? "selected" : ""}>${i}</option>`;
    }

    const totalHtml = fees?.cardTotal
      ? `<div class="total-row">
          <span>Total</span>
          <strong>${this.esc(fees.cardTotal)}</strong>
          ${fees.feeRowLabel ? `<span class="fee-note">incl. ${this.esc(fees.fee)} booking fee</span>` : ""}
        </div>`
      : "";

    return `
      <div class="order-form" data-order-form="${this.esc(s.seriesId)}">
        <div class="hold-slot" data-hold-slot="${this.esc(s.seriesId)}">${this.renderHold(s.seriesId, st)}</div>
        ${this.hasOrderForm ? this.renderOrderFields(s.seriesId, st) : ""}
        ${orderFormCollectsEmail(this.event?.orderFields, this.orderKey ?? undefined)
          ? ""
          : `<label class="form-field">
          <span class="form-label">Email for your ticket <span class="required">*</span></span>
          <input type="email" data-email-input="${this.esc(s.seriesId)}" value="${this.esc(st.email)}" placeholder="your@email.com" autocomplete="email" />
        </label>${this.renderEmailConfirm(s.seriesId, st)}`}
        ${seated
          ? `<ul class="seat-list">${seated.seats.map((x) => `<li>${this.esc(x.label)}</li>`).join("")}</ul>`
          : `<label class="form-field qty-row">
          <span class="form-label">Quantity</span>
          <select data-qty-select="${this.esc(s.seriesId)}">${qtyOptions}</select>
        </label>`}
        ${totalHtml}
        ${this.renderConsent(s.seriesId, st)}
        <div class="claim-options">
          ${st.busy
            ? `<button class="claim-btn" disabled>Starting checkout...</button>`
            : `<button class="claim-btn" data-checkout="${this.esc(s.seriesId)}">Continue to payment</button>`}
        </div>
        ${st.error ? `<p class="error-msg">${this.esc(st.error)}</p>` : ""}
        <p class="redirect-note">You'll be redirected to Stripe's secure checkout. Your ticket arrives by email.</p>
        <div class="form-actions">
          ${this.hasOrderForm ? `<p class="encrypt-note">Your info is encrypted - only the organizer can read it.</p>` : "<span></span>"}
          <button class="cancel-btn" data-cancel-order="${this.esc(s.seriesId)}">Cancel</button>
        </div>
      </div>
    `;
  }

  private renderSeries(s: SeriesSummary, st?: SeriesState | null): string {
    // Coerced, not escaped: these render raw into markup AND drive `avail === 0`
    // below, so a string-typed API value would both inject and silently break the
    // sold-out branch. `Number()` on a non-numeric yields NaN, which renders as
    // "NaN" and compares false — visibly wrong, never executable.
    const avail = Number(st?.status?.available ?? s.totalSupply);
    const total = Number(st?.status?.totalSupply ?? s.totalSupply);
    // #644: a cancelled event shows as cancelled, not "sold out". The server
    // refuses the sale either way; this is what the buyer reads.
    const cancelled = !!this.event?.cancelledAt || st?.status?.cancelled === true;
    const ended = !!this.event && salesEnded(this.event);
    // A past event's count would read as tickets still to buy.
    const header = `
      <div class="series-info">
        <h3>${this.esc(s.name)}</h3>
        ${ended ? "" : `<p class="avail">${avail} / ${total} available</p>`}
      </div>
    `;

    if (st?.buyOpen && this.isPayable(s) && avail !== 0 && !cancelled && !ended && !st.closed) {
      return `
        <div class="series-card series-card--expanded" data-series="${this.esc(s.seriesId)}">
          ${header}
          ${this.renderBuyPanel(s, st)}
        </div>
      `;
    }

    let actionHtml: string;
    if (cancelled) {
      actionHtml = `<button class="claim-btn" disabled>Event cancelled</button>`;
    } else if (ended) {
      actionHtml = `<button class="claim-btn" disabled>Event ended</button>`;
    } else if (st?.closed) {
      actionHtml = `<button class="claim-btn" disabled>Not on sale yet</button><p class="error-msg">${this.esc(st.closed)}</p>`;
    } else if (!this.isPayable(s)) {
      // No live payment rail for this series (crypto-only, free, or a stale
      // cache entry from before prices were in the payload). Nothing can be
      // sold here — say so rather than dead-ending at checkout.
      actionHtml = `<button class="claim-btn" disabled>Not available here</button>`;
    } else if (avail === 0) {
      actionHtml = `<button class="claim-btn" disabled>Sold out</button>`;
    } else if (FEATURES.seatedEventsAllowed && s.seating) {
      // Allocated seating: the buyer picks seats on the plan, full screen (openSeatmap).
      const from = headlinePrice(s.payment)?.label ?? "";
      actionHtml = `<button class="claim-btn" data-seats="${this.esc(s.seriesId)}">Choose seats${from ? ` - from ${this.esc(from)}` : ""}</button>`;
    } else {
      // Booking fee included: the button is the embed's headline price.
      const unit = headlinePrice(s.payment)?.label ?? "";
      actionHtml = `<button class="claim-btn" data-buy="${this.esc(s.seriesId)}">Buy${unit ? ` - ${this.esc(unit)}` : ""}</button>`;
    }

    return `
      <div class="series-card" data-series="${this.esc(s.seriesId)}">
        ${header}
        ${actionHtml}
      </div>
    `;
  }

  /** The hold pill, or the banner explaining why there is no hold. `quantity` is an integer by holdResult. */
  private renderHold(seriesId: string, st: SeriesState): string {
    const noun = st.seated ? "seat" : "ticket";
    if (st.hold) {
      const q = st.hold.quantity;
      const secs = secondsUntil(st.hold.expiresAt, Date.now());
      // The countdown is aria-hidden so a screen reader announces the hold once, not every second.
      return `<div class="hold-pill" role="status"><span class="hold-dot"></span>${q} ${noun}${q === 1 ? "" : "s"} ${st.seated ? "held" : "reserved"} · <span data-hold-countdown="${this.esc(seriesId)}" aria-hidden="true">${formatCountdown(secs)}</span> to checkout</div>`;
    }
    if (st.holdExpired && st.seated) {
      // Ran out, or checkout said it can't be paid as it is (holdError says why).
      const why = st.holdError ?? "Your hold has expired.";
      return `<div class="hold-banner" role="alert">${this.esc(why)} <button class="hold-retry" data-seats="${this.esc(seriesId)}">Choose your seats again</button></div>`;
    }
    if (st.holdExpired) {
      return `<div class="hold-banner" role="alert">Your hold has expired - change quantity or <button class="hold-retry" data-hold-retry="${this.esc(seriesId)}">try again</button>.</div>`;
    }
    if (st.holdError) {
      return `<div class="hold-banner" role="alert">${this.esc(st.holdError)}</div>`;
    }
    return "";
  }

  /** Swap just the hold slot, never the card: a card re-render would drop the buyer's focus mid-typing. */
  private refreshHold(seriesId: string) {
    const st = this.seriesStates.get(seriesId);
    const slot = this.shadow.querySelector(`[data-hold-slot="${CSS.escape(seriesId)}"]`);
    if (st && slot) slot.innerHTML = this.renderHold(seriesId, st);
  }

  /**
   * Place or re-issue this panel's seat hold (#568). A quantity change passes
   * the old id so the server releases it inside the same per-series lock,
   * instead of the buyer's own hold blocking the new count.
   */
  private async requestHold(seriesId: string) {
    const st = this.seriesStates.get(seriesId);
    if (!st || !this.api) return;
    const seq = (this.holdSeq.get(seriesId) ?? 0) + 1;
    this.holdSeq.set(seriesId, seq);
    const replaceReservationId = st.hold?.reservationId;

    const resp = await this.api.post<Hold>(
      `/api/events/${this.eventId}/series/${seriesId}/reserve`,
      { quantity: st.quantity, ...(replaceReservationId ? { replaceReservationId } : {}) },
      { headers: this.clientKeyHeader() },
    ).catch(() => null);
    const result = holdResult(resp);

    const cur = this.seriesStates.get(seriesId);
    if (this.holdSeq.get(seriesId) !== seq || !cur?.buyOpen) {
      // A newer request swaps this hold out by client key; a closed panel has
      // nothing that will, so give the seats back now.
      if (result.kind === "held" && !cur?.buyOpen) this.releaseHold(seriesId, result.hold.reservationId);
      return;
    }

    cur.holdExpired = false;
    cur.holdError = null;
    if (result.kind === "held") {
      cur.hold = result.hold;
      this.ensureHoldTimer();
    } else if (result.kind === "refused") {
      // A refused replace has already released the old hold server-side.
      cur.hold = null;
      cur.holdError = result.message;
    } else if (result.kind === "closed") {
      // Not on sale at all: close the panel so nobody keeps typing details.
      cur.hold = null;
      cur.buyOpen = false;
      cur.closed = result.message;
      this.updateSeries(seriesId);
      return;
    }
    this.refreshHold(seriesId);
  }

  /** Cancel: ignore any hold still on its way and hand back the live one. */
  private dropHold(seriesId: string, st: SeriesState) {
    this.holdSeq.set(seriesId, (this.holdSeq.get(seriesId) ?? 0) + 1);
    if (st.hold) this.releaseHold(seriesId, st.hold.reservationId);
    st.hold = null;
    st.holdError = null;
    st.holdExpired = false;
  }

  /** Best-effort, like the main app's: a hold that is never released still expires server-side. */
  private releaseHold(seriesId: string, reservationId: string) {
    this.api?.post(
      `/api/events/${this.eventId}/series/${seriesId}/reserve/release`,
      { reservationId },
      { keepalive: true },
    ).catch(() => {});
  }

  /**
   * The per-browser key the main app also sends (apps/web/src/lib/api/reservations.ts):
   * the server releases this browser's older hold on the series before
   * allocating a new one, so a refresh or a second tab cannot stack holds.
   */
  private clientKeyHeader(): Record<string, string> {
    const key = this.clientKey();
    return key ? { "X-Client-Key": key } : {};
  }

  private clientKey(): string | null {
    try {
      let key = localStorage.getItem(CLIENT_KEY_STORAGE);
      if (!key || key.length < 8) {
        key = crypto.randomUUID();
        localStorage.setItem(CLIENT_KEY_STORAGE, key);
      }
      return key;
    } catch {
      return null;
    }
  }

  // ── Allocated seating: the seat map, full screen ───────────────────────────
  //
  // A frame on our API origin (/embed/seatmap/...) runs the shared seat map; this
  // widget keeps holds and checkout and talks to it through seatmap-bridge.ts,
  // only with that frame's window on that origin.

  private seatOverlay: {
    el: HTMLElement;
    seriesId: string;
    onMessage: (e: MessageEvent) => void;
    onKey: (e: KeyboardEvent) => void;
    overflow: string;
  } | null = null;

  private openSeatmap(seriesId: string) {
    if (this.seatOverlay) return;
    const apiOrigin = originOf(this.apiUrl);
    const host = originOf(location.href);
    if (!apiOrigin || !host) return;
    // Inside our own frame page (the iframe embed) an overlay could only fill that
    // frame: the seat map opens in the app instead.
    if (host === apiOrigin && window.parent !== window) {
      window.open(`${WOCO_APP_ORIGIN}/#/event/${encodeURIComponent(this.eventId)}/seats/${encodeURIComponent(seriesId)}`, "_blank", "noopener");
      return;
    }
    const el = document.createElement("div");
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", "Choose your seats");
    el.style.cssText = "position:fixed;inset:0;z-index:2147483647;margin:0;padding:0;background:#000;";
    const frame = document.createElement("iframe");
    frame.title = "Choose your seats";
    frame.src = seatmapFrameUrl(this.apiUrl, this.eventId, seriesId, host, this.theme);
    frame.style.cssText = "display:block;width:100%;height:100%;border:0;";
    el.appendChild(frame);

    const toFrame = (m: WidgetMessage) => frame.contentWindow?.postMessage(m, apiOrigin);
    const onMessage = (e: MessageEvent) => {
      if (!fromFrame(e, frame.contentWindow, apiOrigin)) return;
      const m = parseFrameMessage(e.data, MAX_QTY);
      if (!m) return;
      if (m.type === "ready") {
        toFrame({ v: 1, type: "open", max: MAX_QTY, canHold: true });
      } else if (m.type === "cancel") {
        this.closeSeatmap();
      } else if (m.type === "picked") {
        void this.holdSeats(seriesId, m, toFrame);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") this.closeSeatmap(); };
    window.addEventListener("message", onMessage);
    document.addEventListener("keydown", onKey);
    const overflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    this.seatOverlay = { el, seriesId, onMessage, onKey, overflow };
    document.body.appendChild(el);
    frame.focus();
  }

  /**
   * The map's Hold press: hold those seats, tell the frame, then leave the map for this
   * widget's own card checkout, at the prices the server gave the hold. The frame's
   * seats are only the buyer's intent: the server checks them on its own pinned plan.
   */
  private async holdSeats(seriesId: string, req: { seats: number[]; planDigest: string }, toFrame: (m: WidgetMessage) => void) {
    const st = this.seriesStates.get(seriesId);
    if (!st || !this.api) return;
    const resp = await this.api.post(
      `/api/events/${this.eventId}/series/${seriesId}/reserve`,
      { seats: req.seats, planDigest: req.planDigest },
      { headers: this.clientKeyHeader() },
    ).catch(() => null);
    const r = seatHoldResult(resp);
    if (r.kind !== "held") {
      toFrame({
        v: 1,
        type: "refused",
        seats: r.kind === "refused" ? r.conflicts.slice(0, MAX_QTY) : [],
        message: r.kind === "refused" ? r.message : "We couldn't hold your seats. Try again in a moment.",
      });
      return;
    }
    toFrame({ v: 1, type: "hold", expiresAt: r.hold.expiresAt });
    st.seated = r.seated;
    st.hold = r.hold;
    st.quantity = r.hold.quantity;
    st.holdError = null;
    st.holdExpired = false;
    st.error = null;
    st.buyOpen = true;
    this.closeSeatmap();
    this.updateSeries(seriesId);
    this.ensureHoldTimer();
    this.shadow.querySelector<HTMLElement>(`[data-order-form="${CSS.escape(seriesId)}"] input, [data-order-form="${CSS.escape(seriesId)}"] button`)?.focus();
  }

  private closeSeatmap() {
    const o = this.seatOverlay;
    if (!o) return;
    this.seatOverlay = null;
    window.removeEventListener("message", o.onMessage);
    document.removeEventListener("keydown", o.onKey);
    document.documentElement.style.overflow = o.overflow;
    o.el.remove();
    this.shadow.querySelector<HTMLElement>(`[data-seats="${CSS.escape(o.seriesId)}"]`)?.focus();
  }

  private ensureHoldTimer() {
    if (this.holdTimer !== null) return;
    for (const [, st] of this.seriesStates) {
      if (st.hold) {
        this.holdTimer = setInterval(() => this.tickHolds(), 1000);
        return;
      }
    }
  }

  private stopHoldTimer() {
    if (this.holdTimer === null) return;
    clearInterval(this.holdTimer);
    this.holdTimer = null;
  }

  /** Writes only the countdown text each second; the slot re-renders once, at expiry. */
  private tickHolds() {
    const now = Date.now();
    let live = false;
    for (const [sid, st] of this.seriesStates) {
      if (!st.hold) continue;
      const secs = secondsUntil(st.hold.expiresAt, now);
      if (secs > 0) {
        live = true;
        const el = this.shadow.querySelector(`[data-hold-countdown="${CSS.escape(sid)}"]`);
        if (el) el.textContent = formatCountdown(secs);
      } else {
        st.hold = null;
        st.holdExpired = true;
        this.refreshHold(sid);
      }
    }
    if (!live) this.stopHoldTimer();
  }

  /**
   * Validate required order fields and encrypt the buyer's answers (plus the
   * email, mirroring the main checkout's inline seal) to the organiser's
   * verified X-Wing key, bound to this event and series (#642). The fields never
   * leave this page unencrypted — the server stores the box and only the
   * organiser's dashboard can open it.
   *
   * Returns undefined when there is nothing to seal or sealing failed (the
   * server builds a minimal fallback record at fulfilment — same trade the
   * main checkout makes: a lost form answer must not lose the sale). The
   * fields were validated before this runs (validateBuyPanel).
   */
  private async encryptOrderData(seriesId: string, st: SeriesState, email: string): Promise<SealedBoxV2 | undefined> {
    const key = this.orderKey;
    if (!key) return undefined;

    try {
      return await sealBoxJson(
        key,
        buildOrderPayload(st.orderFormData, seriesId, email),
        orderSealContext(this.eventId, seriesId),
      );
    } catch {
      return undefined;
    }
  }

  /**
   * The v2 purchase path: optionally hold seats, create a guest Stripe
   * checkout session, and hand the buyer to Stripe. The ticket itself is
   * minted by the webhook at payment and delivered by email — nothing is
   * claimed in-page, so there is no signing ceremony and no account here.
   */
  private async handleCheckout(seriesId: string, staleRetry = false) {
    const st = this.seriesStates.get(seriesId);
    if (!st || this.paying() || !this.api) return;

    // An order form the organiser asked for, whose key is not verified yet: no
    // form is on screen and nothing could be sealed. Try once more; if the key
    // arrives, show the form for the buyer to fill in — never take the order
    // without it (#642).
    if (this.event?.orderFields?.length && this.event.encryptionKeyRef && !this.orderKey) {
      const key = await this.ensureOrderKey();
      if (key) {
        st.error = null;
        this.render();
        return;
      }
      st.error = "We couldn't load this event's order form securely. Check your connection and try again.";
      this.updateSeries(seriesId);
      return;
    }

    // One top-to-bottom pass over what the buyer can see; the address comes
    // from the order form's email field when it shows one (#597).
    const verdict = validateBuyPanel({
      fields: this.event?.orderFields,
      verifiedKey: this.orderKey ?? undefined,
      formData: st.orderFormData,
      inlineEmail: st.email,
      emailConfirm: st.emailConfirm,
    });
    if (!verdict.ok) {
      st.error = verdict.error;
      this.updateSeries(seriesId);
      return;
    }
    const email = verdict.email;

    // From here every ticket type is locked (`paying`): the order is what was on screen at the press.
    st.busy = true;
    st.error = null;
    this.updateSeries(seriesId);

    try {
      // The ref of the key the box is sealed to - declared with it (#186).
      const sealedTo = this.orderKey ? this.orderKeyFor : null;
      const encryptedOrder = await this.encryptOrderData(seriesId, st, email);
      // The panel's hold carries into checkout while it still covers this
      // quantity. Otherwise hold at the click, as before — see reserveOutcome
      // for why every failure short of "Insufficient seats" proceeds without one.
      this.holdSeq.set(seriesId, (this.holdSeq.get(seriesId) ?? 0) + 1);
      let reservationId = usableHold(st.hold, st.quantity, Date.now())?.reservationId;
      if (!reservationId && st.seated) {
        // Seats sell only from their hold: never a fresh count hold at the click.
        st.error = "Your hold on these seats ran out. Choose your seats again.";
        st.busy = false;
        this.updateSeries(seriesId);
        return;
      }
      if (!reservationId) {
        const rsv = await this.api.post<{ reservationId: string }>(
          `/api/events/${this.eventId}/series/${seriesId}/reserve`,
          { quantity: st.quantity, ...(st.hold ? { replaceReservationId: st.hold.reservationId } : {}) },
          { headers: this.clientKeyHeader() },
        ).catch(() => null);
        const outcome = reserveOutcome(rsv);
        if (outcome.kind === "blocked") {
          st.hold = null;
          st.error = outcome.message;
          st.busy = false;
          this.updateSeries(seriesId);
          return;
        }
        const fresh = holdResult(rsv);
        if (fresh.kind === "held") {
          st.hold = fresh.hold;
          this.ensureHoldTimer();
        }
        reservationId = outcome.kind === "reserved" ? outcome.reservationId : undefined;
      }

      const body = buildCheckoutBody({
        eventId: this.eventId,
        seriesId,
        claimerEmail: email,
        quantity: st.quantity,
        marketing: marketingChoice(st.marketing.mode, st.marketing.ticked, "embed", st.marketing.wording),
        pageUrl: this.pageUrl,
        encryptedOrder,
        ...(encryptedOrder && sealedTo ? { encryptionKeyRef: sealedTo } : {}),
        reservationId,
        clientKey: this.clientKey() ?? undefined,
      });

      const resp = await this.api.post<never>("/api/stripe/create-checkout", body);
      const url = (resp as Record<string, unknown>).url;
      // Sealed to a key the organiser has since replaced (#186): take the key the server
      // names - verified against its ref before use - re-seal, and try ONCE more.
      const fresh = !resp.ok && !staleRetry && this.event ? staleOrderKeyRef(resp as Record<string, unknown>, sealedTo) : null;
      if (fresh && this.event) {
        this.event.encryptionKeyRef = fresh;
        if (await this.ensureOrderKey()) {
          // Only now, with no wait before the retry locks again: another ticket type cannot be paid in between.
          st.busy = false;
          await this.handleCheckout(seriesId, true);
          return;
        }
      }
      if (!resp.ok && isMarketingRefusal(resp as Record<string, unknown>)) {
        // The organiser's notice now sets the other control, or the control's
        // words changed. Nothing was charged: show the current one and let the
        // buyer choose again.
        await this.refreshStatus(seriesId);
        st.error = (resp.error as string) || "The organiser's email options have changed. Check them below and continue.";
        st.busy = false;
        this.updateSeries(seriesId);
        return;
      }
      if (!resp.ok && st.seated && isSeatHoldLost((resp as Record<string, unknown>).code)) {
        // The seats are not lost, only this hold: back to the map, the server makes a fresh one.
        st.hold = null;
        st.holdExpired = true;
        st.holdError = typeof resp.error === "string" ? resp.error.slice(0, 300) : null;
        st.busy = false;
        this.updateSeries(seriesId);
        return;
      }
      if (!resp.ok || typeof url !== "string") {
        st.error = (resp.error as string) || "Failed to start checkout";
        st.busy = false;
        this.updateSeries(seriesId);
        return;
      }

      // The webhook consumes the hold now; stop counting it down so a Back
      // from Stripe does not show a timer for a hold that is spoken for.
      st.hold = null;
      this.refreshHold(seriesId);

      this.dispatchEvent(new CustomEvent("woco-checkout", {
        detail: { seriesId, quantity: st.quantity },
        bubbles: true,
      }));

      // Navigate the TOP window: Stripe Checkout refuses to render framed, so
      // inside the /embed/frame iframe the frame itself must not navigate.
      // Cross-origin top navigation is permitted under the click's transient
      // user activation; the fallback covers a sandboxed host page without
      // allow-top-navigation. href assignment (not replace) keeps the
      // organiser's page in history so Back from Stripe returns to it.
      try {
        (window.top ?? window).location.href = url;
      } catch {
        window.location.href = url;
      }
      // Deliberately leave st.busy = true — we are navigating away.
      clearTimeout(this.leaveTimer);
      this.leaveTimer = setTimeout(() => this.unlockPanels(), WocoTickets.LEAVE_MS);
    } catch {
      st.error = "Network error";
      st.busy = false;
      this.updateSeries(seriesId);
    }
  }

  /**
   * Escape for interpolation into HTML — including into a double-quoted
   * ATTRIBUTE, which is how most call sites here use it (`data-series="..."`,
   * `data-buy="..."`). `textContent`→`innerHTML` alone escapes only
   * `& < >`, so a value containing a double quote could close the attribute and
   * open a new one; that is enough to inject an event handler without ever
   * needing a `<`. The strings interpolated are event/series fields fetched from
   * the API, so they are attacker-controlled by whoever authored the event —
   * not necessarily the organiser whose page hosts the widget. Escape the quotes
   * too, so attribute and text contexts are both safe.
   *
   * NOT a URL sanitiser and NOT a substitute for validation, and it does nothing
   * for values interpolated WITHOUT it. The other two contexts in this file are
   * therefore handled at their own call sites, not here: `appUrl` is scheme-
   * checked in its getter (escaping cannot stop `javascript:` — it contains no
   * character this touches), and numeric API fields are coerced, because the
   * contract to enforce there is "is a number", not "is inert text".
   */
  private esc(s: string): string {
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
}
