<script lang="ts">
  import type { EventFeed, Hex0x } from "@woco/shared";
  import { socialEventSubject, socialProfileSubject, subEnsWebUrl, headlinePrice } from "@woco/shared";
  import { rememberLabel } from "../../profile/label-cache.js";
  import { nameIsVerified, verifyName } from "../../sub-ens/verify-name.js";
  import { getEvent } from "../../api/events.js";
  import { apiBase } from "../../api/http.js";
  import { EVENT_REMOVED_TEXT, FEATURES } from "@woco/shared";
  import CheckoutNoticeLinks from "./claim/CheckoutNoticeLinks.svelte";
  import ClaimButton from "./ClaimButton.svelte";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { navigate, routeHref } from "../../router/router.svelte.js";
  import { REPORT_LINK_LABEL, reportPath } from "../../report/report-link.js";
  import { cacheGet, cacheSet, cacheKey, TTL } from "../../cache/cache.js";
  import { getExternalEventApi, getEventFeedSigner } from "../../api/event-api-registry.js";
  import { readContentFeed } from "../../swarm/content-feed.js";
  import { FEED_ROUTES } from "../../swarm/gateways.js";
  import { eventContentTopic } from "@woco/shared";
  import { getProfile } from "../../api/profiles.js";
  import type { UserProfile } from "@woco/shared";
  import UserAvatar from "../../components/profile/UserAvatar.svelte";
  import LikeButton from "../../components/likes/LikeButton.svelte";
  import { onMount, onDestroy } from "svelte";
  import { isPastEvent as checkPast } from "../../utils/events.js";
  import { seriesSaleStatus, formatSaleDate } from "../../utils/sale-window.js";
  import { forgetEvent, takenDown } from "../../takedown/taken-down.js";
  import { firstImageUrl, useNextImageUrl } from "../../components/site/image-fallback.js";
  import { buildEventJsonLd, eventMetaDescription } from "@woco/shared";
  import { setJsonLd, setMetaDescription, setTitle } from "../../seo/head.js";

  interface Props {
    eventId: string;
    onback?: () => void;
    /** Allocated seating: the series whose seat map the address opens (docs/SEATING.md). */
    seats?: string;
    /** Open a series' seat map (its id), or close it (null). */
    onseats?: (seriesId: string | null) => void;
  }

  let { eventId, onback, seats, onseats }: Props = $props();

  // Stripe post-purchase redirect — fires synchronously before children (ClaimButton)
  // mount, so the legacy in-page success banner never appears. We send buyers to the
  // dedicated /event/:id/purchased route which reads the same sessionStorage stash.
  const _redirectingPurchased = (() => {
    if (typeof window === "undefined") return false;
    const hash = window.location.hash;
    if (!hash.includes("stripe=success")) return false;
    // Against the page's own URL, never the <base href> gateway (#605).
    window.location.replace(new URL(`#/event/${eventId}/purchased`, window.location.href).href);
    return true;
  })();

  // External API URL — set by home page when navigating to an externally-listed event.
  // eventId is per-mount stable ONLY because AttendeeApp keys the event route on it;
  // this file reads its feed in onMount and captures `_KEY`/`_cached` at instance
  // init, so without that key an event-to-event hash change reused the instance and
  // left the previous event rendered here (#242).
  // svelte-ignore state_referenced_locally
  const externalApiUrl = getExternalEventApi(eventId);

  /**
   * Load the event feed. Phase B: for a CLIENT-OWNED event (we hold the organiser's
   * content-feed signer, from the listing carrier or a cached feed) on OUR server,
   * read the SOC straight from the gateway — self-authenticating, computed-address,
   * no server hop (the server's own read would hit the same gateway). The server
   * path remains only for legacy platform feeds, federated events, and carrier-less
   * deep links (where the server resolves the directory carrier).
   */
  async function loadEventFeed(): Promise<EventFeed | null> {
    const signer = getEventFeedSigner(eventId) ?? _cached?.creatorFeedSigner;
    if (signer && !externalApiUrl) {
      const direct = await readContentFeed<EventFeed>(signer, eventContentTopic(eventId), { route: FEED_ROUTES.event })
        .catch(() => null);
      if (direct) return direct;
    }
    return getEvent(eventId, externalApiUrl, signer);
  }

  // Synchronous cache read — before first render, so no loading flash on return visits
  // svelte-ignore state_referenced_locally
  const _KEY = cacheKey.event(eventId);
  const _cached = cacheGet<EventFeed>(_KEY);

  let event = $state<EventFeed | null>(_cached ?? null);
  let loading = $state(_cached === null);
  let error = $state<string | null>(null);
  let removed = $state(false);
  let creatorProfile = $state<UserProfile | null>(null);
  // Point F. A feed's claimed name is rendered only once its on-chain owner is
  // confirmed to be the address the feed belongs to. Seeded synchronously from
  // the cache so a name the viewer has seen before paints without a round trip;
  // an unverified or unchecked name renders as nothing at all.
  let eventNameVerified = $state(false);
  $effect(() => {
    const label = event?.subEnsLabel;
    const creator = event?.creatorAddress;
    if (!label || !creator) { eventNameVerified = false; return; }
    eventNameVerified = nameIsVerified(label, creator);
    void verifyName(label, creator).then((ok) => { eventNameVerified = ok; });
  });
  // The organiser's profile name, under the same rule: most organisers claim a
  // name and never set a display name, and "Hosted by 0x…" hid the name they chose.
  let creatorNameVerified = $state(false);
  $effect(() => {
    const label = creatorProfile?.subEnsLabel;
    const creator = event?.creatorAddress;
    if (!label || !creator) { creatorNameVerified = false; return; }
    creatorNameVerified = nameIsVerified(label, creator);
    void verifyName(label, creator).then((ok) => { creatorNameVerified = ok; });
  });
  const creatorName = $derived(
    creatorProfile?.displayName ||
      (creatorProfile?.subEnsLabel && creatorNameVerified ? `${creatorProfile.subEnsLabel}.woco.eth` : ""),
  );
  let ticketQty = $state<Record<string, number>>({});
  let now = $state(Date.now());
  /** The ticket type whose Pay was pressed: every ticket choice stays as it is until Stripe opens or the press comes to nothing. */
  let payingSeries = $state<string | null>(null);
  function setPaying(seriesId: string, paying: boolean) {
    if (paying) payingSeries = seriesId;
    else if (payingSeries === seriesId) payingSeries = null;
  }
  let clockTimer: ReturnType<typeof setInterval>;

  const BEE_GATEWAY = import.meta.env.VITE_GATEWAY_URL || "https://gateway.woco-net.com";

  const eventSubject = $derived((() => {
    const eid = event?.series.find(s => s.onChainEventId)?.onChainEventId;
    if (!eid) return null;
    // Through the canonical derivation rather than a local lowercase: it also
    // trims and rejects anything that is not a bytes32. A wrong-width id used
    // to become a plausible-looking topic nobody would ever read back.
    try {
      return socialEventSubject(eid);
    } catch {
      return null;
    }
  })());

  const isPastEvent = $derived(!!event && checkPast(event, now));
  /**
   * #644: display only — sales are refused server-side whatever this says. The
   * organiser's own feed may not carry `cancelledAt` yet; claim-status does.
   */
  let serverSaysCancelled = $state(false);
  const isCancelled = $derived(!!event?.cancelledAt || serverSaysCancelled);

  function formatDate(iso: string): string {
    return new Date(iso).toLocaleDateString(undefined, {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  onMount(() => {
    clockTimer = setInterval(() => { now = Date.now(); }, 60_000);
    void takenDown("event", eventId).then((yes) => {
      if (!yes) return;
      forgetEvent(eventId);
      event = null;
      removed = true;
      setTitle("Event removed", "WoCo");
      setJsonLd("event", null);
      setMetaDescription(null);
    });
    // Always fetch fresh — gateway-direct for client-owned feeds (see loadEventFeed).
    loadEventFeed()
      .then((fresh) => {
        if (removed) return;
        if (!fresh) {
          if (_cached === null) error = "Event not found";
          loading = false;
          return;
        }
        cacheSet(_KEY, fresh, TTL.EVENT);
        event = fresh;
        loading = false;
        error = null;
        // Fetch creator profile
        getProfile(fresh.creatorAddress, fresh.creatorFeedSigner).then((p) => {
          creatorProfile = p;
          rememberLabel(fresh.creatorAddress, p?.subEnsLabel); // feed the name cache
        });
      })
      .catch((e) => {
        if (_cached === null) {
          error = e instanceof Error ? e.message : "Failed to load event";
          loading = false;
        }
      });
  });

  // ── SEO (#55) ────────────────────────────────────────────────────────────────
  // Runtime injection: this page's content is only known after the feed loads, so
  // deploy-time injection (the rule for static organiser sites) can't apply here.
  // Google renders JS, so Event rich results still work; non-rendering crawlers get
  // the shell. Deployed organiser event pages are the stronger surface — see #71.
  $effect(() => {
    if (!event) return;
    const ev = event;

    setTitle(ev.title, "WoCo");
    setMetaDescription(eventMetaDescription(ev));
    setJsonLd(
      "event",
      buildEventJsonLd(ev, {
        url: window.location.href,
        imageUrl: ev.imageHash ? firstImageUrl(ev.imageHash, BEE_GATEWAY, ev.gatewayUrl) : undefined,
        organiserName: creatorProfile?.displayName || undefined,
      }),
    );
  });

  onDestroy(() => {
    clearInterval(clockTimer);
    // Leaving the route must drop the markup — a stale Event block on the next
    // page describes content that isn't there.
    setJsonLd("event", null);
    setMetaDescription(null);
  });
</script>

<div class="event-detail">
  {#if _redirectingPurchased}
    <!-- About to swap to /event/:id/purchased; render nothing to avoid mounting ClaimButton. -->
  {:else}
  <button class="back-link" onclick={onback}>&larr; Back to events</button>

  {#if removed}
    <p class="status">{EVENT_REMOVED_TEXT}</p>
  {:else if loading}
    <p class="status">Loading event...</p>
  {:else if error}
    <p class="error">{error}</p>
  {:else if event}
    {#if event.imageHash}
      <img
        src={firstImageUrl(event.imageHash, BEE_GATEWAY, event.gatewayUrl)}
        alt={event.title}
        class="hero-image"
        data-image-gateway-index="0"
        onerror={(e) => useNextImageUrl(e, event?.imageHash, BEE_GATEWAY, event?.gatewayUrl)}
      />
    {/if}

    <h1>
      {event.title}
      {#if isCancelled}<span class="cancelled-pill">Cancelled</span>{:else if isPastEvent}<span class="past-pill">Past event</span>{/if}
    </h1>

    {#if event.tagline}
      <p class="tagline">{event.tagline}</p>
    {/if}

    {#if isCancelled}
      <div class="cancelled-banner">
        This event has been cancelled. Everyone who bought a ticket is being refunded in full, to the card they
        paid with.
      </div>
    {:else if isPastEvent}
      <div class="past-banner">
        This event has ended. Tickets are no longer available — this page is here for reference.
      </div>
    {/if}

    <div class="meta">
      <p class="dates">{formatDate(event.startDate)} &mdash; {formatDate(event.endDate)}</p>
      {#if event.location}
        <p class="location">{event.location}</p>
      {/if}
    </div>

    <!-- Creator profile chip -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      class="creator-section"
      role="button"
      onclick={() => navigate(`/profile/${event!.creatorAddress.toLowerCase()}`)}
    >
      <UserAvatar address={event.creatorAddress} size={40} profile={creatorProfile} />
      <div class="creator-info">
        <span class="creator-label">Hosted by</span>
        <span class="creator-name">
          {creatorName || `${event.creatorAddress.slice(0, 6)}...${event.creatorAddress.slice(-4)}`}
        </span>
      </div>
      <!-- Follow the ORGANISER'S ACCOUNT, not their name: the audience belongs
           to the person, so it survives a rename, a sale and a release. Your own
           event shows the follower count read-only instead of an actionable
           follow. -->
      {#if event.creatorAddress}
        <div class="creator-follow">
          <LikeButton
            subject={socialProfileSubject(event.creatorAddress)}
            variant="follow"
            readonly={auth.parent?.toLowerCase() === event.creatorAddress.toLowerCase()}
          />
        </div>
      {/if}
    </div>

    {#if eventSubject || (event.subEnsLabel && eventNameVerified)}
      <!-- Social row: the event's .woco.eth identity (display — ownership lives
           on-chain) + Interested on the HAPPENING (a like statement keyed to the
           immutable on-chain event id, so interest survives a name repoint). -->
      <div class="social-actions">
        {#if event.subEnsLabel && eventNameVerified}
          <!-- The name belongs to the event's brand, not to this one event: an
               organiser repoints it at each new event, and older events keep the
               stamp (owner, 2026-09-26, #708). The chain decides which page opens,
               so the copy names the address and claims nothing about what it
               shows. -->
          <a
            class="ens-plate"
            href={subEnsWebUrl(event.subEnsLabel)}
            target="_blank"
            rel="noopener"
            title="Open {event.subEnsLabel}.woco.eth"
          >
            <svg class="ens-mark" width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 0.5L7.6 4.4L11.5 6L7.6 7.6L6 11.5L4.4 7.6L0.5 6L4.4 4.4Z"
                    fill="currentColor" opacity="0.85"/>
            </svg>
            <span class="ens-label">{event.subEnsLabel}</span><span class="ens-tld">.woco.eth</span>
          </a>
        {/if}
        {#if eventSubject}
          <LikeButton subject={eventSubject} />
        {/if}
      </div>
    {/if}

    {#if event.description}
      <p class="description">{event.description}</p>
    {/if}

    {#if auth.parent?.toLowerCase() === event.creatorAddress.toLowerCase()}
      <div class="organizer-banner">
        <div class="organizer-banner-text">
          <span class="organizer-label">You are the organizer</span>
          <span class="organizer-hint">View attendee order data and export to CSV</span>
        </div>
        <button class="organizer-dashboard-btn" onclick={() => navigate(`/creator/events/${event!.eventId}`)}>
          Orders Dashboard
        </button>
      </div>
    {/if}

    <h2>Tickets</h2>
    {#if isPastEvent || isCancelled}
      <div class="past-tickets-block">
        <div class="past-tickets-list">
          {#each event.series as s}
            {@const headline = headlinePrice(s.payment)}
            <div class="past-series-row">
              <span class="past-series-name">{s.name}</span>
              {#if headline}
                <span class="past-series-price">{headline.label}</span>
              {:else}
                <span class="past-series-price past-series-price--free">Free</span>
              {/if}
            </div>
          {/each}
        </div>
        <p class="past-tickets-note">
          {isCancelled ? "Ticket sales have stopped - this event has been cancelled." : "Ticket sales have closed."}
        </p>
      </div>
    {:else}
      <fieldset class="pay-lock" disabled={payingSeries !== null}>
      <div class="series-list">
        {#each event.series as s}
          {@const isPaid = !!(s.payment && parseFloat(s.payment.price) > 0)}
          {@const sale = seriesSaleStatus(s, now)}
          {@const headline = headlinePrice(s.payment)}
          <div class="series-card" class:series-card--paid={isPaid}>
            <div class="series-top">
              <div class="series-info">
                <div class="series-header">
                  <h3>{s.name}</h3>
                  {#if headline}
                    <span class="series-price">{headline.label}</span>
                  {:else}
                    <span class="series-price series-price--free">Free</span>
                  {/if}
                </div>
                {#if headline?.feeLabel}
                  <p class="series-fee-note">incl. {headline.feeLabel} booking fee</p>
                {/if}
                {#if s.description}
                  <p class="series-desc">{s.description}</p>
                {/if}
              </div>
              {#if isPaid && sale === "active" && !(FEATURES.seatedEventsAllowed && s.seating)}
                <div class="series-qty">
                  <span class="qty-label">Qty</span>
                  <select
                    value={ticketQty[s.seriesId] ?? 1}
                    onchange={(e) => { ticketQty = { ...ticketQty, [s.seriesId]: parseInt((e.target as HTMLSelectElement).value) }; }}
                  >
                    {#each Array.from({ length: 10 }, (_, i) => i + 1) as n}
                      <option value={n}>{n}</option>
                    {/each}
                  </select>
                </div>
              {/if}
            </div>
            <!-- The server enforces the same window on create-checkout and
                 reserve (#295) — this keeps the page from offering a button
                 those endpoints would 409. -->
            {#if sale === "future"}
              <div class="series-sale-status">Opens {formatSaleDate(s.saleStart!)}</div>
            {:else if sale === "past"}
              <div class="series-sale-status">Sales for this ticket have closed</div>
            {:else if FEATURES.seatedEventsAllowed && s.seating}
              <!-- Allocated seating: chosen on the plan, not by quantity. Loaded only here. -->
              {#await import("../../components/seating/SeatedSeries.svelte") then { default: SeatedSeries }}
                <SeatedSeries
                  eventId={event.eventId}
                  eventTitle={event.title}
                  series={s}
                  apiUrl={externalApiUrl ?? apiBase}
                  open={onseats ? seats === s.seriesId : undefined}
                  onopen={onseats ? () => onseats(s.seriesId) : undefined}
                  onclose={onseats ? () => onseats(null) : undefined}
                >
                  {#snippet checkout(h, lost)}
                    <ClaimButton
                      eventId={event!.eventId}
                      seriesId={s.seriesId}
                      encryptionKeyRef={event!.encryptionKeyRef}
                      orderFields={event!.orderFields}
                      apiUrl={externalApiUrl}
                      payment={s.payment}
                      quantity={h.quantity}
                      hold={h}
                      onholdlost={lost}
                      organiserName={creatorProfile?.displayName || undefined}
                      oncancelled={() => (serverSaysCancelled = true)}
                      onpaying={(p) => setPaying(s.seriesId, p)}
                    />
                  {/snippet}
                </SeatedSeries>
              {/await}
            {:else}
              <ClaimButton
                eventId={event.eventId}
                seriesId={s.seriesId}
                encryptionKeyRef={event.encryptionKeyRef}
                orderFields={event.orderFields}
                apiUrl={externalApiUrl}
                payment={s.payment}
                quantity={ticketQty[s.seriesId] ?? 1}
                organiserName={creatorProfile?.displayName || undefined}
                oncancelled={() => (serverSaysCancelled = true)}
                onpaying={(p) => setPaying(s.seriesId, p)}
              />
            {/if}
          </div>
        {/each}
      </div>
      </fieldset>
    {/if}

    <div class="actions-cta">
      <button class="embed-btn" onclick={() => navigate(`/event/${event!.eventId}/embed`)}>
        Embed on your site
      </button>
    </div>

    <!-- The organiser is the controller for what buyers enter here: their notice
         sits with the event, not only inside the checkout. -->
    <footer class="event-legal">
      <CheckoutNoticeLinks eventId={event.eventId} organiserName={creatorProfile?.displayName || undefined} />
      <a class="report-link" href={routeHref(reportPath("event", event.eventId))}>{REPORT_LINK_LABEL}</a>
    </footer>
  {/if}
  {/if}
</div>

<style>
  .event-legal {
    margin-top: 2rem;
    padding-top: 0.875rem;
    border-top: 1px solid var(--border);
    font-size: 0.8125rem;
    color: var(--text-muted);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.375rem 1rem;
  }
  .report-link { color: var(--text-muted); text-decoration: underline; }
  .report-link:hover { color: var(--text); }

  .event-detail {
    max-width: 640px;
    margin: 0 auto;
  }

  .back-link {
    color: var(--text-muted);
    font-size: 0.875rem;
    margin-bottom: 1.5rem;
    display: inline-block;
    transition: color var(--transition);
  }

  .back-link:hover {
    color: var(--accent-text);
  }

  .hero-image {
    width: 100%;
    max-height: 340px;
    object-fit: cover;
    border-radius: var(--radius-md);
    margin-bottom: 1.5rem;
  }

  h1 {
    color: var(--text);
    margin: 0 0 0.5rem;
    font-size: 1.75rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.625rem;
  }

  .tagline {
    margin: 0 0 0.875rem;
    color: var(--text-secondary);
    font-size: 1.0625rem;
    font-weight: 500;
    line-height: 1.4;
  }

  .past-pill {
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 600;
    padding: 0.125rem 0.5rem;
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--warning) 18%, transparent);
    color: var(--warning);
    border: 1px solid color-mix(in srgb, var(--warning) 40%, transparent);
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .cancelled-banner {
    margin: 0 0 1.25rem;
    padding: 0.75rem 1rem;
    font-size: 0.875rem;
    color: var(--text-secondary);
    background: var(--error-subtle);
    border: 1px solid color-mix(in srgb, var(--error) 30%, var(--border));
    border-left: 3px solid var(--error);
    border-radius: var(--radius-sm);
    line-height: 1.5;
  }

  .cancelled-pill {
    display: inline-block;
    margin-left: 0.5rem;
    padding: 0.15rem 0.5rem;
    font-size: 0.625rem;
    font-weight: 600;
    vertical-align: middle;
    color: var(--error);
    border: 1px solid var(--error);
    border-radius: var(--radius-sm);
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .past-banner {
    margin: 0 0 1.25rem;
    padding: 0.75rem 1rem;
    font-size: 0.875rem;
    color: var(--text-secondary);
    background: color-mix(in srgb, var(--warning) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--warning) 25%, var(--border));
    border-left: 3px solid var(--warning);
    border-radius: var(--radius-sm);
    line-height: 1.5;
  }

  .meta {
    color: var(--text-secondary);
    font-size: 0.875rem;
    margin-bottom: 1.5rem;
    font-family: var(--font-mono);
    letter-spacing: 0.02em;
  }

  .meta p {
    margin: 0.125rem 0;
  }

  .location {
    color: var(--text-muted);
  }

  .creator-section {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 0;
    margin-bottom: 0.75rem;
    cursor: pointer;
    transition: opacity var(--transition);
  }

  .creator-section:hover {
    opacity: 0.8;
  }

  .creator-info {
    display: flex;
    flex-direction: column;
    gap: 0.0625rem;
  }

  .creator-label {
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 500;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.12em;
  }

  .creator-name {
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--text);
  }

  .creator-section:hover .creator-name {
    color: var(--accent-text);
  }

  .creator-follow {
    margin-left: auto;
    flex-shrink: 0;
  }

  .social-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin: 0.25rem 0 1rem;
  }

  /* The event's claimed .woco.eth name — a mono plate with an acid spark.
     Display only: the like alongside it is keyed to the on-chain event id. */
  .ens-plate {
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.3125rem 0.625rem 0.3125rem 0.5rem;
    font-family: var(--font-mono);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    line-height: 1;
    color: var(--accent-text);
    background: color-mix(in srgb, var(--accent) 7%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: var(--radius-sm);
    white-space: nowrap;
    transition: border-color 120ms;
  }
  .ens-plate:hover { border-color: color-mix(in srgb, var(--accent) 55%, transparent); }

  .ens-mark { color: var(--accent); flex-shrink: 0; }

  .ens-tld { color: var(--text-muted); font-weight: 500; }

  .description {
    color: var(--text-secondary);
    line-height: 1.7;
    margin-bottom: 2rem;
    overflow-wrap: break-word;
    word-break: break-word;
  }

  h2 {
    color: var(--text);
    font-size: 1.125rem;
    font-weight: 600;
    margin: 0 0 0.75rem;
  }

  .past-tickets-block {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
    opacity: 0.7;
  }

  .past-tickets-list {
    display: flex;
    flex-direction: column;
  }

  .past-series-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid var(--border);
    gap: 0.5rem;
  }

  .past-series-row:last-child { border-bottom: none; }

  .past-series-name {
    font-size: 0.9375rem;
    font-weight: 500;
    color: var(--text-secondary);
  }

  .past-series-price {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--text-muted);
    background: var(--bg-surface-hover);
    padding: 0.125rem 0.5rem;
    border-radius: var(--radius-sm);
    white-space: nowrap;
  }

  .past-series-price--free { background: transparent; }

  .past-tickets-note {
    margin: 0;
    padding: 0.625rem 1rem;
    font-size: 0.8125rem;
    color: var(--text-dim);
    background: var(--bg-surface);
    border-top: 1px solid var(--border);
    font-style: italic;
  }

  .series-list {
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
  }

  .series-card {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 1rem 1.125rem;
    display: flex;
    justify-content: space-between;
    align-items: center;
    transition: border-color var(--transition);
  }

  .series-card--paid {
    flex-direction: column;
    align-items: stretch;
    gap: 0.875rem;
  }

  .series-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
  }

  .series-qty {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  .qty-label {
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-muted);
  }

  .series-qty select {
    padding: 0.35rem 1.75rem 0.35rem 0.6rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    -webkit-appearance: none;
    appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 4.5l3.5 3 3.5-3' stroke='%23888' stroke-width='1.5' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 0.375rem center;
    cursor: pointer;
    font-family: inherit;
    min-width: 3.5rem;
  }

  /* Locks the ticket choice while Pay is on its way; no box of its own. */
  .pay-lock { display: contents; }
  .pay-lock:disabled .series-qty select {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .series-qty select:focus {
    outline: none;
    border-color: var(--accent);
  }

  .series-sale-status {
    padding: 0.6rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-muted);
    background: var(--bg-elevated);
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    text-align: center;
  }

  .series-card:hover {
    border-color: var(--border-hover);
  }

  .series-card h3 {
    margin: 0;
    color: var(--text);
    font-size: 0.9375rem;
    font-weight: 500;
  }

  .series-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .series-price {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--accent-text);
    background: var(--accent-subtle);
    padding: 0.125rem 0.5rem;
    border-radius: var(--radius-sm);
    white-space: nowrap;
  }

  .series-price--free {
    color: var(--success);
    background: transparent;
  }

  .series-fee-note {
    margin: 0.125rem 0 0;
    font-size: 0.75rem;
    color: var(--text-muted);
  }

  .series-desc {
    color: var(--text-muted);
    font-size: 0.8125rem;
    margin: 0.125rem 0 0;
  }

  .organizer-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.875rem 1.125rem;
    margin-bottom: 1.5rem;
    border: 1px solid var(--accent);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }

  .organizer-banner-text {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }

  .organizer-label {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--accent-text);
  }

  .organizer-hint {
    font-size: 0.75rem;
    color: var(--text-muted);
  }

  .organizer-dashboard-btn {
    padding: 0.5rem 1rem;
    font-size: 0.8125rem;
    font-weight: 600;
    background: var(--accent);
    border-radius: var(--radius-sm);
    color: var(--accent-ink);
    white-space: nowrap;
    transition: opacity var(--transition);
  }

  .organizer-dashboard-btn:hover {
    opacity: 0.85;
  }

  .actions-cta {
    margin-top: 2rem;
    padding-top: 1.5rem;
    border-top: 1px solid var(--border);
  }

  .embed-btn {
    padding: 0.5rem 1rem;
    font-size: 0.8125rem;
    font-weight: 500;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-secondary);
    transition: all var(--transition);
  }

  .embed-btn:hover {
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .status {
    text-align: center;
    color: var(--text-muted);
    padding: 3rem 0;
  }

  .error {
    text-align: center;
    color: var(--error);
    padding: 3rem 0;
  }
</style>
