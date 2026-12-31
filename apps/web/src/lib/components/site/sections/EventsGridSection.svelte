<script lang="ts">
  import { cardPrice, eventCard, listCards, outsideCards, type EventCard, type EventFeed, type EventsGridSection, type Site } from '@woco/shared';
  import { onMount } from 'svelte';
  import { firstImageUrl, retrySameImageUrl, useNextImageUrl } from '../image-fallback.js';
  import { imageHeadStart } from '../image-head-start.js';
  import { drawCards } from '../site-cards.js';
  import { safeImageUrl } from '../site-image-url.svelte.js';
  import { siteLink } from '../site-links.js';

  interface Props {
    section: EventsGridSection;
    site: Site;
    apiUrl: string;
    gatewayUrl: string;
  }

  let { section, site, apiUrl, gatewayUrl }: Props = $props();

  let own = $state.raw<EventCard[] | null>(null);
  let failed = $state(false);
  // Drawn from the site's own settings, so they are there even when ours cannot be read.
  const events = $derived(own || failed ? listCards(section, own ?? [], outsideCards(site), Date.now()) : []);
  const loadState = $derived(!own && !failed ? 'loading' : events.length > 0 ? 'ready' : failed ? 'error' : 'empty');

  function draw(cards: EventCard[]): void {
    own = cards;
  }

  /** The builder's preview: its events are not on the site yet, so each is read by itself, never from a kept list. */
  async function drawPreview(entries: { eventId: string; featured?: boolean }[]): Promise<void> {
    const cards = await Promise.all(entries.map(async (e) => {
      try {
        const json = (await (await fetch(`${apiUrl}/api/events/${e.eventId}`)).json()) as { ok: boolean; data?: EventFeed };
        return json.ok && json.data ? eventCard(json.data, e.featured) : null;
      } catch {
        return null;
      }
    }));
    draw(cards.filter((c) => c !== null));
  }

  onMount(async () => {
    const preview = window.SITE_CONFIG?.previewEvents;
    if (preview) return void drawPreview(preview);
    if (!(await drawCards(site.siteId, apiUrl, draw))) failed = true;
  });

  function formatDate(iso: string): string {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  }

  function formatTime(iso: string): string {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(iso));
    } catch {
      return '';
    }
  }
</script>

<section class="events-grid-section">
  <div class="inner">
    {#if section.title}
      <h2 class="section-heading">{section.title}</h2>
    {/if}
    {#if loadState === 'loading'}
      <div class="grid-placeholder">
        {#each Array(section.max ?? 3) as _, i}
          <div class="card-skeleton" style="animation-delay: {i * 0.1}s"></div>
        {/each}
      </div>

    {:else if loadState === 'error'}
      <p class="notice">Could not load events. Please try again.</p>

    {:else if loadState === 'empty'}
      <p class="notice">
        {section.mode === 'upcoming' ? 'No upcoming events right now.' : 'No events available.'}
      </p>

    {:else}
      <div class="events-grid">
        {#each events as ev ('outside' in ev ? ev.outside : ev.eventId)}
          <!-- The picture of one sold elsewhere is a photo of this site's, stored and previewed as those are. -->
          {@const imgUrl = 'outside' in ev ? safeImageUrl(gatewayUrl, site.outsideEvents?.[ev.outside]?.imageRef) : firstImageUrl(ev.imageHash, undefined, ev.storedOn)}
          <article class="event-card">
            <div class="card-image" class:has-img={!!imgUrl}>
              {#if imgUrl && 'outside' in ev}
                <img src={imgUrl} alt={ev.title} loading="lazy" onerror={retrySameImageUrl} />
              {:else if imgUrl && !('outside' in ev)}
                <img
                  src={imgUrl}
                  alt={ev.title}
                  loading="lazy"
                  data-image-gateway-index="0"
                  use:imageHeadStart={{ imageHash: ev.imageHash, storedOn: ev.storedOn }}
                  onerror={(e) => useNextImageUrl(e, ev.imageHash, undefined, ev.storedOn)}
                />
              {:else}
                <div class="card-image-fallback" aria-hidden="true"></div>
              {/if}
            </div>
            <div class="card-body">
              <p class="card-date">{'outside' in ev ? ev.when : `${formatDate(ev.startDate)} · ${formatTime(ev.startDate)}`}</p>
              <h3 class="card-title">{ev.title}</h3>
              {#if ev.location}
                <p class="card-location">
                  <span aria-hidden="true">📍</span> {ev.location}
                </p>
              {/if}
            </div>
            <div class="card-footer">
              {#if 'outside' in ev}
                <a class="card-cta outside" href={ev.href} target="_blank" rel="noopener noreferrer" aria-label="{ev.title} on {ev.host}">{ev.host} ↗</a>
              {:else}
                <span class="card-price">{cardPrice(ev.price, 'Free')}</span>
                <a
                  class="card-cta"
                  href={siteLink('#/events/' + ev.eventId)}
                  aria-label="Get tickets for {ev.title}"
                >Tickets →</a>
              {/if}
            </div>
          </article>
        {/each}
      </div>
      {#if failed}<p class="notice">Some events could not be loaded. Please try again.</p>{/if}
    {/if}
  </div>
</section>

<style>
  .events-grid-section {
    padding: var(--sec-pt, 2.5rem) 1.5rem var(--sec-pb, 1.5rem);
  }

  .inner {
    max-width: 1060px;
    margin: 0 auto;
  }

  .section-heading {
    font-size: 1.5rem;
    font-weight: 700;
    color: var(--text);
    margin: 0 0 1.5rem;
  }

  /* ── Grid ──────────────────────────────────────────────────────────── */
  .events-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 1.25rem;
  }

  /* ── Card ──────────────────────────────────────────────────────────── */
  .event-card {
    display: flex;
    flex-direction: column;
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
    transition: transform 200ms ease, box-shadow 200ms ease;
  }

  .event-card:hover {
    transform: translateY(-2px);
    box-shadow: 0 8px 24px rgba(0,0,0,0.18);
  }

  /* Card image */
  .card-image {
    height: 180px;
    overflow: hidden;
    background: var(--border);
  }

  .card-image img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .card-image-fallback {
    width: 100%;
    height: 100%;
    background: linear-gradient(
      135deg,
      color-mix(in srgb, var(--accent) 30%, transparent) 0%,
      color-mix(in srgb, var(--accent) 8%, transparent) 100%
    );
  }

  /* Card body */
  .card-body {
    flex: 1;
    padding: 1rem 1rem 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }

  .card-date {
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--accent);
    margin: 0;
  }

  .card-title {
    font-size: 1rem;
    font-weight: 700;
    color: var(--text);
    margin: 0;
    line-height: 1.3;
  }

  .card-location {
    font-size: 0.8125rem;
    color: var(--muted);
    margin: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Card footer */
  .card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.75rem 1rem;
    border-top: 1px solid var(--border);
    gap: 0.5rem;
  }

  .card-price {
    font-size: 0.9375rem;
    font-weight: 700;
    color: var(--text);
  }

  .card-cta {
    padding: 0.375rem 0.875rem;
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: var(--radius-sm);
    font-size: 0.8125rem;
    font-weight: 600;
    transition: background 150ms ease;
    text-decoration: none;
    white-space: nowrap;
  }

  /* Whose address it is shows at its end, so it is never cut. */
  .card-cta.outside { white-space: normal; overflow-wrap: anywhere; }

  .card-cta:hover {
    background: var(--accent-hover);
    text-decoration: none;
  }

  /* ── Skeleton loader ───────────────────────────────────────────────── */
  .grid-placeholder {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 1.25rem;
  }

  .card-skeleton {
    height: 320px;
    border-radius: var(--radius-md);
    background: linear-gradient(
      90deg,
      var(--bg-surface) 25%,
      color-mix(in srgb, var(--border) 60%, var(--bg-surface)) 50%,
      var(--bg-surface) 75%
    );
    background-size: 200% 100%;
    animation: shimmer 1.4s ease-in-out infinite;
  }

  @keyframes shimmer {
    0%   { background-position: 200% 0; }
    100% { background-position: -200% 0; }
  }

  /* ── Notice (empty / error) ────────────────────────────────────────── */
  .notice {
    text-align: center;
    padding: 3rem 0;
    color: var(--muted);
    font-size: 0.9375rem;
    margin: 0;
  }
</style>
