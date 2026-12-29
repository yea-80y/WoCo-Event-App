<script module lang="ts">
  /** Module-scoped so multiple grids on one page get distinct JSON-LD ids. */
  let gridInstance = 0;
</script>

<script lang="ts">
  import type { EventsGridSection as EventsGridSectionType, Site, EventFeed, SiteEventEntry } from '@woco/shared';
  import type { SiteEventsFull } from '../../../api/sites.js';
  import { onMount, onDestroy } from 'svelte';
  import { cacheGet, cacheSet, cacheKey, TTL } from '../../../cache/cache.js';
  import { headlinePriceRange } from '@woco/shared';
  import { firstImageUrl, useNextImageUrl } from '../image-fallback.js';
  import { imageHeadStart } from '../image-head-start.js';
  import { siteLink } from '../site-links.js';
  import { buildEventJsonLd } from '@woco/shared';
  import { setJsonLd } from '../../../seo/head.js';

  interface Props {
    section: EventsGridSectionType;
    site: Site;
    apiUrl: string;
  }

  let { section, site, apiUrl }: Props = $props();

  type LoadState = 'loading' | 'ready' | 'empty' | 'error';

  let loadState = $state<LoadState>('loading');
  let events = $state<EventFeed[]>([]);

  function applyFilters(data: SiteEventsFull): EventFeed[] {
    const now = Date.now();
    const featuredSet = new Set(data.index.events.filter((e) => e.featured).map((e) => e.eventId));
    const orderedIds = data.index.events.map((e) => e.eventId);

    let out = [...data.events];

    if (section.mode === 'featured') {
      out = out.filter((ev) => featuredSet.has(ev.eventId));
    }

    if (section.mode === 'upcoming') {
      out = out.filter((ev) => new Date(ev.startDate).getTime() > now);
      out.sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime());
    } else {
      const sortMode = section.sortMode ?? "date";
      if (section.mode === 'featured' || sortMode === "manual") {
        out.sort((a, b) => orderedIds.indexOf(a.eventId) - orderedIds.indexOf(b.eventId));
      } else {
        const now = Date.now();
        out.sort((a, b) => {
          const ta = new Date(a.startDate).getTime();
          const tb = new Date(b.startDate).getTime();
          const af = !isNaN(ta) && ta > now;
          const bf = !isNaN(tb) && tb > now;
          if (af && !bf) return -1;
          if (!af && bf) return 1;
          if (isNaN(ta) && isNaN(tb)) return 0;
          if (isNaN(ta)) return 1;
          if (isNaN(tb)) return -1;
          return af ? ta - tb : tb - ta;
        });
      }
    }

    if (section.max && section.max > 0) {
      out = out.slice(0, section.max);
    }

    return out;
  }

  async function fetchFull(): Promise<SiteEventsFull | null> {
    // Builder preview: events index not yet on Swarm — fetch each event individually
    // using the injected previewEvents list as the index.
    if (window.SITE_CONFIG?.previewEvents) {
      const entries: SiteEventEntry[] = window.SITE_CONFIG.previewEvents;
      const results = await Promise.allSettled(
        entries.map((e) =>
          fetch(`${apiUrl}/api/events/${e.eventId}`)
            .then((r) => r.json()) as Promise<{ ok: boolean; data?: EventFeed }>
        )
      );
      const evs: EventFeed[] = results
        .filter((r): r is PromiseFulfilledResult<{ ok: boolean; data?: EventFeed }> =>
          r.status === 'fulfilled' && r.value.ok && !!r.value.data)
        .map((r) => r.value.data!);
      return {
        index: { siteId: site.siteId, events: entries, updatedAt: 0, schemaVersion: 1 },
        events: evs,
      };
    }

    // Deployed mode: single bundled request (N+1 → 1).
    const resp = await fetch(`${apiUrl}/api/sites/${site.siteId}/events-full`);
    const json = await resp.json() as { ok: boolean; data?: SiteEventsFull };
    if (!json.ok || !json.data) return null;
    return json.data;
  }

  onMount(async () => {
    const isPreview = !!window.SITE_CONFIG?.previewEvents;
    const ck = cacheKey.siteEvents(site.siteId);

    // Skip cache in preview mode — builder state changes frequently.
    if (!isPreview) {
      const cached = cacheGet<SiteEventsFull>(ck);
      if (cached && cached.events.length >= 0) {
        events = applyFilters(cached);
        loadState = events.length === 0 ? 'empty' : 'ready';

        // Always revalidate silently in background.
        fetchFull().then((fresh) => {
          if (!fresh) return;
          cacheSet(ck, fresh, TTL.SITE_EVENTS);
          events = applyFilters(fresh);
          if (loadState !== 'error') loadState = events.length === 0 ? 'empty' : 'ready';
        }).catch(() => {});
        return;
      }
    }

    // No cache or preview — blocking fetch.
    try {
      const data = await fetchFull();
      if (!data) { loadState = 'empty'; return; }
      if (!isPreview) cacheSet(ck, data, TTL.SITE_EVENTS);
      events = applyFilters(data);
      loadState = events.length === 0 ? 'empty' : 'ready';
    } catch {
      loadState = 'error';
    }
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

  function priceLabel(ev: EventFeed): string {
    if (!ev.series?.length) return '';
    const range = headlinePriceRange(ev.series);
    if (!range) return 'Free';
    return range.min.amount === range.max.amount ? range.min.label : `From ${range.min.label}`;
  }

  function gatewayImageUrl(imageHash: string | undefined, storedOn?: string): string | undefined {
    return firstImageUrl(imageHash, undefined, storedOn);
  }

  // ── SEO (#55) ────────────────────────────────────────────────────────────────
  // A listing page describes many events, so the correct shape is an ItemList of
  // Events rather than repeated top-level Event blocks. Instance-scoped id: a page
  // may hold more than one grid, and they must not overwrite each other.
  const jsonLdId = `events-grid-${gridInstance++}`;

  $effect(() => {
    if (loadState !== 'ready' || events.length === 0) {
      setJsonLd(jsonLdId, null);
      return;
    }

    const items = events
      .map((ev, i) => {
        const item = buildEventJsonLd(ev, {
          url: new URL(siteLink(`#/events/${ev.eventId}`), window.location.href).href,
          imageUrl: gatewayImageUrl(ev.imageHash, ev.gatewayUrl),
          organiserName: site.theme?.brandName,
        });
        return item ? { '@type': 'ListItem', position: i + 1, item } : null;
      })
      .filter((x): x is { '@type': string; position: number; item: Record<string, unknown> } => x !== null);

    setJsonLd(
      jsonLdId,
      items.length ? { '@context': 'https://schema.org', '@type': 'ItemList', itemListElement: items } : null,
    );
  });

  onDestroy(() => setJsonLd(jsonLdId, null));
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
        {#each events as ev (ev.eventId)}
          {@const imgUrl = gatewayImageUrl(ev.imageHash, ev.gatewayUrl)}
          <article class="event-card">
            <div class="card-image" class:has-img={!!imgUrl}>
              {#if imgUrl}
                <img
                  src={imgUrl}
                  alt={ev.title}
                  loading="lazy"
                  data-image-gateway-index="0"
                  use:imageHeadStart={{ imageHash: ev.imageHash, storedOn: ev.gatewayUrl }}
                  onerror={(e) => useNextImageUrl(e, ev.imageHash, undefined, ev.gatewayUrl)}
                />
              {:else}
                <div class="card-image-fallback" aria-hidden="true"></div>
              {/if}
            </div>
            <div class="card-body">
              <p class="card-date">{formatDate(ev.startDate)} · {formatTime(ev.startDate)}</p>
              <h3 class="card-title">{ev.title}</h3>
              {#if ev.location}
                <p class="card-location">
                  <span aria-hidden="true">📍</span> {ev.location}
                </p>
              {/if}
            </div>
            <div class="card-footer">
              <span class="card-price">{priceLabel(ev)}</span>
              <a
                class="card-cta"
                href={siteLink('#/events/' + ev.eventId)}
                aria-label="Get tickets for {ev.title}"
              >Tickets →</a>
            </div>
          </article>
        {/each}
      </div>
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
