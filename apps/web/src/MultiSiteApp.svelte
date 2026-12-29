<script lang="ts">
  import { eventCodeAtAddress, eventsPageSlug, hasPageAddresses, isSiteAddress, pageFile, pageUrl, siteLink, slugAtAddress } from './lib/components/site/site-links.js';
  import { knownEvent } from './lib/components/site/event-at-address.js';
  import EventAtAddress from './lib/components/site/EventAtAddress.svelte';
  import { onMount } from 'svelte';
  import type { Site, SiteRuntimeConfig, NavStyleId } from '@woco/shared';
  import { FEATURES, pageExcerpt } from '@woco/shared';
  import SectionRenderer from './lib/components/site/sections/SectionRenderer.svelte';
  import EventPage from './lib/components/site/EventPage.svelte';
  import ShopOrderScreen from './lib/attendee/shop/ShopOrderScreen.svelte';
  import OrganiserNotice from './lib/legal/OrganiserNotice.svelte';
  import { addFontFaces, fontStack } from './lib/components/site/layout/fonts.js';
  import type { SiteEdit } from './lib/components/site/layout/site-edit.js';
  import { accentInk } from './lib/utils/accent-ink.js';
  import { setTitle } from './lib/seo/head.js';
  import { siteImageUrl, takePreviewPhotos } from './lib/components/site/site-image-url.svelte.js';
  // True when config arrives from the builder by postMessage rather than the
  // baked-at-deploy SITE_CONFIG. Only preview contexts keep listening for config
  // messages — a deployed site must never let another window rewrite its content.
  let previewMode = false;

  // Hand editing: only a preview the builder framed for it (`?edit`), never a published site.
  let editing = $state(false);
  let layer: ReturnType<typeof import('./lib/components/site/layout/edit-layer.js').startEditLayer> | null = null;
  async function startEditing(builder: Window, origin: string): Promise<void> {
    if (editing || builder !== window.parent || !new URLSearchParams(location.search).has('edit')) return;
    editing = true;
    const { startEditLayer } = await import('./lib/components/site/layout/edit-layer.js');
    layer = startEditLayer((edit: SiteEdit) => builder.postMessage({ type: 'woco-edit', edit }, origin));
    builder.postMessage({ type: 'woco-edit-ready' }, origin);
  }

  /**
   * A preview is drawn by whichever page opened it, so only the design is taken from that page:
   * which server to call and where the app lives stay this build's own.
   */
  function previewConfig(c: SiteRuntimeConfig): SiteRuntimeConfig {
    const { apiUrl: _api, wocoAppUrl: _app, gatewayUrl: from, ...rest } = c;
    const known = typeof from === 'string' && /^https?:\/\/[\w.:-]+$/.test(from);
    return { ...rest, ...(known ? { gatewayUrl: from } : {}) } as SiteRuntimeConfig;
  }

  /**
   * A published page draws the config baked into it and nothing else. Never storage: a site on a
   * path gateway shares its origin with every other page that gateway serves, and any of them
   * can write this origin's storage. The builder's preview page has no baked config and waits
   * for the design from the window that framed or opened it (the handshake in onMount).
   */
  function getInitialConfig(): SiteRuntimeConfig | null {
    if (typeof window === 'undefined') return null;
    if (window.SITE_CONFIG?.site) return window.SITE_CONFIG as SiteRuntimeConfig;
    previewMode = true;
    return null;
  }

  let config = $state<SiteRuntimeConfig | null>(getInitialConfig());
  const site       = $derived(config?.site as Site | undefined);
  const gatewayUrl = $derived(config?.gatewayUrl ?? (import.meta.env.VITE_GATEWAY_URL ?? 'https://gateway.woco-net.com'));
  const apiUrl     = $derived(config?.apiUrl ?? (import.meta.env.VITE_API_URL ?? 'http://localhost:3001'));
  const navStyle   = $derived<NavStyleId>((site?.theme?.navStyle as NavStyleId) ?? 'topbar');
  // Deployed sites run standalone off Swarm — legal pages live back on the app.
  const wocoAppUrl = $derived(config?.wocoAppUrl ?? 'https://woco.eth.limo');

  function logoUrl(): string | null {
    const ref = site?.theme?.logoSwarmRef;
    if (!ref || /^0+$/.test(ref)) return null;
    return siteImageUrl(gatewayUrl, ref) || null;
  }

  type Route =
    | { type: 'page'; slug: string }
    | { type: 'event'; eventId: string; seats?: string }
    | { type: 'find-event'; code: string }
    | { type: 'privacy'; eventId?: string }
    | { type: 'shop-order'; shopId: string; code: string };

  let route      = $state<Route>({ type: 'page', slug: '/' });
  let menuOpen   = $state(false);
  let logoFailed = $state(false);
  let showIntro  = $state(false);
  let configReady = $state(false);

  /** The route the address names. A page reached by another address (`#/about`, `/about/`) gets its own. */
  function readRoute(): Route {
    if (!hasPageAddresses()) return parseHash();
    let slug: string | null;
    let anchor = window.location.hash;
    // What is after the # wins: old links, a seat map, the privacy notice and the way back from Stripe.
    if (window.location.hash.startsWith('#/')) {
      const r = parseHash();
      if (r.type !== 'page') return r;
      slug = r.slug;
      anchor = '';
    } else {
      const code = eventCodeAtAddress();
      if (code) {
        const eventId = knownEvent(code, site!.siteId);
        return eventId ? { type: 'event', eventId } : { type: 'find-event', code };
      }
      slug = slugAtAddress();
    }
    const file = slug === null ? null : pageFile(slug);
    if (file !== null) {
      const to = pageUrl(file) + window.location.search + anchor;
      if (to !== window.location.href) history.replaceState(history.state, '', new URL(to, window.location.href).href);
    }
    return { type: 'page', slug: slug ?? '/' };
  }

  /** Go to one of this site's own addresses. The entry is marked, so Back on an event knows there is a page of ours behind it. */
  function openAddress(to: string): void {
    if (to !== window.location.href) history.pushState({ wocoFrom: 'site' }, '', new URL(to, window.location.href).href);
    route = readRoute();
    menuOpen = false;
    window.scrollTo({ top: 0 });
  }

  /** Back from an event: to where the visitor was on this site, or to its events when they came from elsewhere. */
  function leaveEvent(): void {
    if (!hasPageAddresses() || history.state?.wocoFrom === 'site') history.back();
    else openAddress(siteLink('#' + eventsPageSlug()));
  }

  /** A link to another page of this site is drawn here, without loading it again. */
  function followPageLink(e: MouseEvent): void {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a');
    if (!a || a.target || typeof a.href !== 'string' || !isSiteAddress(a.href)) return;
    e.preventDefault();
    openAddress(a.href);
  }

  function parseHash(): Route {
    const raw = window.location.hash.replace(/^#/, '') || '/';
    const h = raw.split('?')[0];
    const eventM = h.match(/^\/events\/([^/]+)$/);
    if (eventM) return { type: 'event', eventId: eventM[1] };
    // A seated ticket type's seat map, over its event page (docs/SEATING.md).
    const seatsM = h.match(/^\/events\/([^/]+)\/seats\/([^/]+)$/);
    if (seatsM) return { type: 'event', eventId: seatsM[1], seats: seatsM[2] };
    // The organiser's privacy notice: site-wide, or for one event (its footer link).
    if (h === '/privacy-notice') return { type: 'privacy' };
    const noticeM = h.match(/^\/privacy-notice\/([^/]+)$/);
    if (noticeM) {
      try { return { type: 'privacy', eventId: decodeURIComponent(noticeM[1]) }; }
      catch { return { type: 'privacy' }; }
    }
    const orderM = h.match(/^\/shop\/([^/]+)\/order\/([^/]+)$/);
    if (orderM) return { type: 'shop-order', shopId: orderM[1], code: orderM[2] };
    return { type: 'page', slug: h || '/' };
  }

  const siteHasContactForm = $derived(
    (site?.pages ?? []).some((p) => p.sections.some((s) => s.type === 'contactForm'))
  );

  function currentPage(slug: string) {
    return site?.pages.find(p => p.slug === slug) ?? site?.pages.find(p => p.slug === '/');
  }

  function applyTheme() {
    if (!site) return;
    const root = document.documentElement;
    const { palette, fontFamily, radius } = site.theme;
    root.style.setProperty('--bg', palette.bg);
    root.style.setProperty('--text', palette.text);
    root.style.setProperty('--muted', palette.muted);
    root.style.setProperty('--accent', palette.accent);
    root.style.setProperty('--accent-hover', palette.accentHover);
    root.style.setProperty('--accent-ink', accentInk(palette.accent, palette.accentHover));
    root.style.setProperty('--border', palette.border);
    root.style.setProperty('--card-bg', palette.cardBg);
    root.style.setProperty('--bg-base', palette.bg);
    root.style.setProperty('--bg-surface', palette.cardBg);
    root.style.setProperty('--bg-elevated', palette.cardBg);
    root.style.setProperty('--text-primary', palette.text);
    root.style.setProperty('--text-secondary', palette.muted);
    root.style.setProperty('--text-muted', palette.muted);
    root.style.setProperty('--border-hover', palette.accent);
    root.style.setProperty('--accent-text', palette.accent);
    root.style.setProperty('--success', '#4ade80');
    root.style.setProperty('--error', '#ef4444');
    root.style.setProperty('--transition', '0.15s ease');

    addFontFaces();
    root.style.setProperty('--font-family', fontStack(fontFamily));
    root.style.setProperty('--font-heading', fontStack(site.theme.headingFont ?? fontFamily));

    const radiusMap: Record<string, string> = { sm: '4px', md: '8px', lg: '12px' };
    const r = radiusMap[radius] ?? '4px';
    root.style.setProperty('--radius-sm', r);
    root.style.setProperty('--radius-md', radius === 'lg' ? '12px' : radius === 'md' ? '8px' : '6px');
    root.style.setProperty('--radius-lg', radius === 'lg' ? '18px' : radius === 'md' ? '12px' : '8px');

    const logoNavH: Record<string, string> = { sm: '28px', md: '44px', lg: '68px', xl: '100px' };
    const logoIntroH: Record<string, string> = {
      sm: 'clamp(80px,  15vh, 180px)',
      md: 'clamp(160px, 32vh, 360px)',
      lg: 'clamp(220px, 48vh, 560px)',
      xl: 'clamp(300px, 65vh, 780px)',
    };
    root.style.setProperty('--logo-nav-h',   logoNavH[site.theme.logoSize   ?? 'md'] ?? '44px');
    root.style.setProperty('--logo-intro-h', logoIntroH[site.theme.introLogoSize ?? 'lg'] ?? logoIntroH.lg);
  }

  function activateSite() {
    if (configReady) return;
    configReady = true;
    window.SITE_CONFIG = config!;
    route = readRoute();
    const intro = navStyle === 'center-logo' && (site?.theme?.introAnimation !== false);
    applyTheme(); // must run before showIntro so CSS vars are set before the intro renders
    showIntro = intro;
    if (intro) setTimeout(() => { showIntro = false; }, 2400);
    window.addEventListener('hashchange', () => {
      const prev = route;
      route = readRoute();
      menuOpen = false;
      // Opening or closing a seat map stays where the buyer was on the event page.
      const sameEvent = prev.type === 'event' && route.type === 'event' && prev.eventId === route.eventId;
      if (!sameEvent) window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    // Back and Forward between page addresses; the browser puts the scroll back itself.
    window.addEventListener('popstate', () => { if (hasPageAddresses()) { route = readRoute(); menuOpen = false; } });
    window.addEventListener('click', followPageLink);
  }

  /** Seat map open (a series id) or closed (null): Back if this page opened it, else replace. */
  let seatsOpenedHere = false;
  function openSeats(eventId: string, seriesId: string | null): void {
    if (seriesId) {
      seatsOpenedHere = true;
      window.location.hash = `/events/${eventId}/seats/${encodeURIComponent(seriesId)}`;
    } else if (seatsOpenedHere) {
      seatsOpenedHere = false;
      history.back();
    } else {
      history.replaceState(history.state, '', new URL(`#/events/${eventId}`, window.location.href).href);
      route = parseHash();
    }
  }

  onMount(() => {
    if (site && !previewMode) {
      activateSite();
      return;
    }
    // Preview context: listen for config for the whole session — the builder
    // re-pushes on every edit, which is what makes the inline canvas live.
    let pollId: ReturnType<typeof setInterval> | null = null;
    const handler = (e: MessageEvent) => {
      // Only the builder that framed or opened this preview says what it draws.
      if (!e.source || (e.source !== window.parent && e.source !== window.opener)) return;
      if (e.data?.type === 'woco-edit-view') { layer?.view(e.data); return; }
      if (e.data?.type === 'woco-edit-note') { layer?.say(String(e.data.text ?? '')); return; }
      if (e.data?.type === 'woco-preview' && e.data.data) {
        try {
          const c = previewConfig(JSON.parse(e.data.data) as SiteRuntimeConfig);
          if (c?.site) {
            takePreviewPhotos(e.data.photos);
            window.SITE_CONFIG = c; // sections read it as they mount, before the effect below
            config = c;
            void startEditing(e.source as Window, e.origin);
            requestAnimationFrame(() => layer?.redrawn());
            logoFailed = false; // a new/replaced logo deserves a fresh try
            if (pollId) { clearInterval(pollId); pollId = null; }
          }
        } catch {}
      }
    };
    window.addEventListener('message', handler);

    {
      // Handshake with whichever window owns us: the builder tab that opened us, or the
      // builder page framing us. Its reply carries the site and the pictures that are still
      // only on this device.
      const requestConfig = () => {
        const target = window.opener && !window.opener.closed
          ? window.opener as Window
          : window.parent !== window ? window.parent : null;
        if (target) {
          try { target.postMessage({ type: 'woco-preview-request' }, '*'); } catch {}
        }
      };
      requestConfig();
      if (site) return () => window.removeEventListener('message', handler);
      // Retry a few times in case the opener was navigating; give up after ~6s.
      let tries = 0;
      pollId = setInterval(() => {
        if (config || ++tries > 12) {
          if (pollId) clearInterval(pollId);
          pollId = null;
          return;
        }
        requestConfig();
      }, 500);
    }

    return () => {
      window.removeEventListener('message', handler);
      if (pollId) clearInterval(pollId);
    };
  });

  // Fires when config arrives asynchronously via postMessage
  $effect(() => {
    if (site && !configReady) activateSite();
  });

  // Live edits: each re-pushed config re-applies the theme and refreshes the
  // baked ref sections read (previewEvents etc.). Idempotent after activate.
  $effect(() => {
    if (!site || !configReady) return;
    window.SITE_CONFIG = config!;
    applyTheme();
  });

  // Adding/removing site events must remount event-driven sections (they fetch
  // once on mount). Only ever non-empty in builder preview.
  const previewEventsKey = $derived(
    config?.previewEvents?.map((e) => `${e.eventId}${e.featured ? '*' : ''}`).join(',') ?? ''
  );

  // Lock body scroll when overlay/drawer menu is open
  $effect(() => {
    if (typeof document !== 'undefined') {
      document.body.style.overflow = menuOpen ? 'hidden' : '';
    }
  });

  $effect(() => {
    if (!site || route.type !== 'page') return;
    const page = currentPage(route.slug);
    if (page) {
      // The home page is the site itself; any other is "{page} | {brand}" (#70). The
      // published HTML already carries the brand name for crawlers that run no script.
      const brand = site.theme.brandName;
      setTitle(page.slug === '/' || !page.title ? brand : page.title, brand);
      const desc = page.metaDescription || (page.slug === '/' ? site.theme.siteDescription : '') || pageExcerpt(site, page);
      let metaDesc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
      if (!metaDesc) {
        metaDesc = document.createElement('meta');
        metaDesc.name = 'description';
        document.head.appendChild(metaDesc);
      }
      metaDesc.content = desc;
    }
  });
</script>

{#if site}

<!-- ── Logo-split intro curtain (center-logo nav only) ──────────────── -->
{#if showIntro}
  <div class="intro-curtain" aria-hidden="true">
    <div class="intro-half intro-left">
      {#if logoUrl() && !logoFailed}
        <img class="intro-split-logo intro-split-left" src={logoUrl()!} alt="" onerror={() => { logoFailed = true; }} />
      {:else}
        <span class="intro-split-text intro-split-text-left">{site.theme.brandName}</span>
      {/if}
    </div>
    <div class="intro-half intro-right">
      {#if logoUrl() && !logoFailed}
        <img class="intro-split-logo intro-split-right" src={logoUrl()!} alt={site.theme.brandName} />
      {:else}
        <span class="intro-split-text intro-split-text-right">{site.theme.brandName}</span>
      {/if}
    </div>
  </div>
{/if}

<div class="site">

  <!-- ── Top-bar nav (default) ─────────────────────────────────────── -->
  {#if navStyle === 'topbar'}
    <nav class="site-nav nav-topbar">
      <div class="nav-inner">
        <a class="brand" href={siteLink('#/')}>
          {#if logoUrl() && !logoFailed}
            <img class="brand-logo" src={logoUrl()!} alt={site.theme.brandName} onerror={() => { logoFailed = true; }} />
          {:else}
            {site.theme.brandName}
          {/if}
        </a>

        <button class="hamburger" aria-label={menuOpen ? 'Close menu' : 'Open menu'} onclick={() => (menuOpen = !menuOpen)}>
          <span class:bar-open={menuOpen}></span>
          <span class:bar-open={menuOpen}></span>
          <span class:bar-open={menuOpen}></span>
        </button>

        <ul class="nav-links" class:open={menuOpen}>
          {#each site.nav as item}
            <li>
              <a
                href={siteLink('#' + item.pageSlug)}
                class:active={route.type === 'page' && route.slug === item.pageSlug}
                onclick={() => { menuOpen = false; }}
              >{item.label}</a>
            </li>
          {/each}
        </ul>
      </div>
    </nav>

  <!-- ── Center-logo nav with fullscreen overlay ───────────────────── -->
  {:else if navStyle === 'center-logo'}
    <nav class="site-nav nav-center">
      <div class="nav-inner-center">
        <button
          class="hamburger hamburger-center"
          aria-label={menuOpen ? 'Close menu' : 'Open menu'}
          onclick={() => (menuOpen = !menuOpen)}
        >
          <span class:bar-open={menuOpen}></span>
          <span class:bar-open={menuOpen}></span>
          <span class:bar-open={menuOpen}></span>
        </button>

        <a class="brand brand-center" href={siteLink('#/')} onclick={() => { menuOpen = false; }}>
          {#if logoUrl() && !logoFailed}
            <img class="brand-logo" src={logoUrl()!} alt={site.theme.brandName} onerror={() => { logoFailed = true; }} />
          {:else}
            {site.theme.brandName}
          {/if}
        </a>

        <div class="nav-spacer" aria-hidden="true"></div>
      </div>

      <!-- Fullscreen overlay menu (slides from left). The hamburger morphs to an
           X via .bar-open and sits above the overlay (z-index 200 > 150), so it
           is the single close affordance — no duplicate close button here. -->
      <div class="overlay-menu" class:overlay-open={menuOpen} aria-hidden={!menuOpen}>
        <ul class="overlay-links">
          {#each site.nav as item, i}
            <li style="--i: {i}">
              <a
                href={siteLink('#' + item.pageSlug)}
                class:active={route.type === 'page' && route.slug === item.pageSlug}
                onclick={() => { menuOpen = false; }}
              >{item.label}</a>
            </li>
          {/each}
        </ul>
      </div>
    </nav>

  <!-- ── Overlay-drawer nav (hamburger only, consistent on all sizes) ─ -->
  {:else}
    <nav class="site-nav nav-drawer">
      <div class="nav-inner-drawer">
        <a class="brand" href={siteLink('#/')} onclick={() => { menuOpen = false; }}>
          {#if logoUrl() && !logoFailed}
            <img class="brand-logo" src={logoUrl()!} alt={site.theme.brandName} onerror={() => { logoFailed = true; }} />
          {:else}
            {site.theme.brandName}
          {/if}
        </a>

        <button
          class="hamburger hamburger-drawer"
          aria-label={menuOpen ? 'Close menu' : 'Open menu'}
          onclick={() => (menuOpen = !menuOpen)}
        >
          <span class:bar-open={menuOpen}></span>
          <span class:bar-open={menuOpen}></span>
          <span class:bar-open={menuOpen}></span>
        </button>
      </div>

      <!-- Full-screen drawer (slides from right). Same single-affordance rule:
           the morphed hamburger is the only close button. -->
      <div class="drawer-menu" class:drawer-open={menuOpen} aria-hidden={!menuOpen}>
        <ul class="drawer-links">
          {#each site.nav as item, i}
            <li style="--i: {i}">
              <a
                href={siteLink('#' + item.pageSlug)}
                class:active={route.type === 'page' && route.slug === item.pageSlug}
                onclick={() => { menuOpen = false; }}
              >{item.label}</a>
            </li>
          {/each}
        </ul>
      </div>
    </nav>
  {/if}

  <!-- ── Page / event / shop-order content ───────────────────────── -->
  {#if route.type === 'shop-order'}
    <main>
      <!-- A deployed site carries the flag value baked in at publish time, so an
           older site keeps rendering this screen after a flip. That is fine: the
           screen's own calls to /api/shops/* are refused by the server gate,
           which is the authoritative one for published sites (#124). -->
      {#if FEATURES.shopAllowed}
        <ShopOrderScreen shopId={route.shopId} code={route.code} />
      {:else}
        <p class="shop-off">Shop orders are not available on this site yet.</p>
      {/if}
    </main>
  {:else if route.type === 'privacy'}
    <!-- The organiser's own notice, on their own site (DATA_INVENTORY §8 item 8). -->
    {#key route.eventId ?? ''}
      <main class="notice-main">
        <OrganiserNotice
          eventId={route.eventId}
          siteId={route.eventId ? undefined : site.siteId}
          {apiUrl}
          name={site.theme.brandName}
          contactForm={siteHasContactForm}
        />
      </main>
    {/key}
  {:else if route.type === 'find-event'}
    {#key route.code}
      <EventAtAddress
        code={route.code}
        siteId={site.siteId}
        {apiUrl}
        eventsHref={siteLink('#' + eventsPageSlug())}
        onfound={(code, eventId) => { if (route.type === 'find-event' && route.code === code) route = { type: 'event', eventId }; }}
      />
    {/key}
  {:else if route.type === 'event'}
    <!-- Keyed for the same reason the page branch below is: EventPage reads its
         feed in onMount and captures its cache key at instance init, so moving
         between two event hashes reused the instance and left the previous
         event rendered at the new event's URL. -->
    {#key route.eventId}
      <main>
        <EventPage
          eventId={route.eventId}
          {apiUrl}
          onback={leaveEvent}
          seats={route.seats}
          onseats={(seriesId) => openSeats(route.type === 'event' ? route.eventId : '', seriesId)}
        />
      </main>
    {/key}
  {:else}
    {#key route.slug + '|' + previewEventsKey}
      {@const page = currentPage(route.slug)}
      {#if page}
        <main>
          {#each page.sections as section (section.id)}
            {#if editing}
              <div data-section={section.id} data-section-type={section.type}>
                <SectionRenderer {section} {site} {gatewayUrl} {apiUrl} editing />
              </div>
            {:else}
              <SectionRenderer {section} {site} {gatewayUrl} {apiUrl} />
            {/if}
          {/each}
        </main>
      {:else}
        <main class="not-found">
          <h1>Page not found</h1>
          <a href={siteLink('#/')}>← Home</a>
        </main>
      {/if}
    {/key}
  {/if}

  <footer class="site-footer">
    <div class="footer-inner">
      <span class="footer-brand">{site.theme.brandName}</span>
      {#if site.contact.address}
        <span class="footer-address">{site.contact.address}</span>
      {/if}
      {#if site.contact.email}
        <a class="footer-link" href="mailto:{site.contact.email}">{site.contact.email}</a>
      {/if}
      <a class="footer-link" href={siteLink('#/privacy-notice')}>Privacy notice</a>
      <a class="footer-link" href="{wocoAppUrl}/#/legal/privacy" target="_blank" rel="noopener noreferrer">WoCo Privacy Policy</a>
      <a class="footer-link" href="{wocoAppUrl}/#/legal/terms" target="_blank" rel="noopener noreferrer">Terms</a>
      <span class="footer-powered">Powered by <a href={wocoAppUrl} target="_blank" rel="noopener">WoCo</a></span>
    </div>
  </footer>
</div>

{:else}
  <div class="preview-waiting">
    <p>Preparing preview…</p>
  </div>
{/if}

<style>
  /* ── Logo-split intro curtain ──────────────────────────────────────── */
  .intro-curtain {
    position: fixed;
    inset: 0;
    z-index: 9999;
    pointer-events: none;
  }

  .intro-half {
    position: fixed;
    top: 0;
    bottom: 0;
    overflow: hidden;
    background: var(--bg);
    animation-duration: 0.85s;
    animation-timing-function: cubic-bezier(0.76, 0, 0.24, 1);
    animation-delay: 1.2s;
    animation-fill-mode: forwards;
  }

  .intro-left  { left: 0; width: 50%; animation-name: curtain-left; }
  .intro-right { left: 50%; right: 0; animation-name: curtain-right; }

  /* Same logo image in both panels — each panel clips its respective half.
     Logo center sits at the boundary (50vw) so halves separate cleanly. */
  .intro-split-logo {
    position: absolute;
    top: 50%;
    height: var(--logo-intro-h, clamp(220px, 48vh, 560px));
    width: auto;
    max-width: min(780px, 80vw);
    object-fit: contain;
    animation: intro-logo-appear 0.7s cubic-bezier(0.22, 1, 0.36, 1) 0.15s both;
  }

  .intro-split-left  { right: 0; transform: translate(50%, -50%); }
  .intro-split-right { left: 0;  transform: translate(-50%, -50%); }

  .intro-split-text {
    position: absolute;
    top: 50%;
    font-size: clamp(2rem, 6vw, 4.5rem);
    font-weight: 900;
    color: var(--text);
    letter-spacing: -0.03em;
    font-family: var(--font-family);
    white-space: nowrap;
    animation: intro-logo-appear 0.7s cubic-bezier(0.22, 1, 0.36, 1) 0.15s both;
  }

  .intro-split-text-left  { right: 0; transform: translate(50%, -50%); }
  .intro-split-text-right { left: 0;  transform: translate(-50%, -50%); }

  @keyframes curtain-left {
    from { transform: translateX(0); }
    to   { transform: translateX(-100%); }
  }
  @keyframes curtain-right {
    from { transform: translateX(0); }
    to   { transform: translateX(100%); }
  }
  @keyframes intro-logo-appear {
    from { opacity: 0; filter: blur(8px); }
    to   { opacity: 1; filter: blur(0px); }
  }

  /* ── Shared site shell ─────────────────────────────────────────────── */
  .site {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    overflow-x: hidden;
  }

  /* ── Shared nav chrome ─────────────────────────────────────────────── */
  .site-nav {
    position: sticky;
    top: 0;
    z-index: 100;
    background: var(--bg);
  }

  .brand {
    font-size: 1.125rem;
    font-weight: 700;
    color: var(--text);
    white-space: nowrap;
    flex-shrink: 0;
    text-decoration: none;
  }
  .brand:hover { color: var(--accent); }

  .brand-logo {
    height: var(--logo-nav-h, 44px);
    width: auto;
    max-width: 240px;
    object-fit: contain;
    display: block;
  }

  /* Hamburger (shared across nav styles) */
  .hamburger {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 0.5rem;
    cursor: pointer;
    flex-shrink: 0;
    background: none;
    border: none;
  }

  .hamburger span {
    display: block;
    width: 22px;
    height: 2px;
    background: var(--text);
    border-radius: 2px;
    transition: transform 0.25s ease, opacity 0.2s ease;
    transform-origin: center;
  }

  /* Hamburger → X animation */
  .hamburger span:nth-child(1).bar-open { transform: translateY(7px) rotate(45deg); }
  .hamburger span:nth-child(2).bar-open { opacity: 0; transform: scaleX(0); }
  .hamburger span:nth-child(3).bar-open { transform: translateY(-7px) rotate(-45deg); }

  /* ── TOP-BAR nav ───────────────────────────────────────────────────── */
  .nav-topbar {
    border-bottom: 1px solid var(--border);
  }

  .nav-inner {
    max-width: 1100px;
    margin: 0 auto;
    padding: 0 1.5rem;
    height: 60px;
    display: flex;
    align-items: center;
    gap: 2rem;
  }

  .nav-links {
    display: flex;
    gap: 0;
    list-style: none;
    margin: 0 0 0 auto;
    padding: 0;
  }

  .nav-links a {
    display: block;
    padding: 0.375rem 0.875rem;
    font-size: 0.9rem;
    color: var(--muted);
    transition: color var(--transition);
    text-decoration: none;
    border-radius: var(--radius-sm);
  }

  .nav-links a:hover,
  .nav-links a.active { color: var(--text); }
  .nav-links a.active  { color: var(--accent); }

  .hamburger {
    display: none;
  }

  @media (max-width: 640px) {
    .hamburger { display: flex; margin-left: auto; margin-right: -0.5rem; }

    .nav-links {
      display: none;
      position: absolute;
      top: 60px;
      left: 0;
      right: 0;
      background: var(--bg);
      border-bottom: 1px solid var(--border);
      flex-direction: column;
      padding: 0.75rem 1.5rem;
      gap: 0;
      margin-left: 0;
    }

    .nav-links.open { display: flex; }

    .nav-links li { width: 100%; }

    .nav-links a {
      padding: 0.75rem 0;
      border-radius: 0;
      border-bottom: 1px solid var(--border);
    }

    .nav-links li:last-child a { border-bottom: none; }
  }

  /* ── CENTER-LOGO nav ───────────────────────────────────────────────── */
  .nav-center {
    border-bottom: 1px solid var(--border);
  }

  .nav-inner-center {
    max-width: 1100px;
    margin: 0 auto;
    padding: 0 1.5rem;
    height: 64px;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .hamburger-center {
    display: flex;
    z-index: 200;
    position: relative;
    margin-left: -0.5rem; /* offset hamburger's own padding so bars sit at the content gutter, not indented past it */
  }

  .brand-center {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
  }

  .nav-spacer {
    width: 38px; /* mirrors hamburger width for centering */
    flex-shrink: 0;
  }

  /* Fullscreen overlay from left */
  .overlay-menu {
    position: fixed;
    inset: 0;
    z-index: 150;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 4rem 3rem;
    transform: translateX(-100%);
    transition: transform 0.55s cubic-bezier(0.76, 0, 0.24, 1),
                visibility 0s linear 0.55s;
    visibility: hidden;
  }

  .overlay-menu.overlay-open {
    transform: translateX(0);
    visibility: visible;
    transition: transform 0.55s cubic-bezier(0.76, 0, 0.24, 1),
                visibility 0s;
  }

  .overlay-links {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .overlay-links li {
    transform: translateX(-40px);
    opacity: 0;
    transition: transform 0.45s cubic-bezier(0.34, 1.36, 0.64, 1),
                opacity 0.35s ease;
    transition-delay: calc(var(--i) * 0.07s);
  }

  .overlay-menu.overlay-open .overlay-links li {
    transform: translateX(0);
    opacity: 1;
    transition-delay: calc(var(--i) * 0.07s + 0.2s);
  }

  .overlay-links a {
    display: block;
    font-size: clamp(2rem, 6vw, 3.5rem);
    font-weight: 900;
    color: var(--text);
    text-decoration: none;
    letter-spacing: -0.04em;
    line-height: 1.1;
    transition: color 0.15s ease;
    padding: 0.15em 0;
  }
  .overlay-links a:hover  { color: var(--accent); }
  .overlay-links a.active { color: var(--accent); }

  /* ── OVERLAY-DRAWER nav ────────────────────────────────────────────── */
  .nav-drawer {
    border-bottom: 1px solid var(--border);
  }

  .nav-inner-drawer {
    max-width: 1100px;
    margin: 0 auto;
    padding: 0 1.5rem;
    height: 60px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    position: relative;
    z-index: 200;
  }

  .hamburger-drawer {
    display: flex;
    margin-right: -0.5rem; /* mirror of hamburger-center: bars sit at the content gutter on the right edge */
  }

  /* Full-screen drawer from right */
  .drawer-menu {
    position: fixed;
    inset: 0;
    z-index: 150;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    transform: translateX(100%);
    transition: transform 0.55s cubic-bezier(0.76, 0, 0.24, 1),
                visibility 0s linear 0.55s;
    visibility: hidden;
  }

  .drawer-menu.drawer-open {
    transform: translateX(0);
    visibility: visible;
    transition: transform 0.55s cubic-bezier(0.76, 0, 0.24, 1),
                visibility 0s;
  }

  .drawer-links {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.25rem;
  }

  .drawer-links li {
    transform: translateX(40px);
    opacity: 0;
    transition: transform 0.45s cubic-bezier(0.34, 1.36, 0.64, 1),
                opacity 0.35s ease;
    transition-delay: calc(var(--i) * 0.07s);
  }

  .drawer-menu.drawer-open .drawer-links li {
    transform: translateX(0);
    opacity: 1;
    transition-delay: calc(var(--i) * 0.07s + 0.2s);
  }

  .drawer-links a {
    display: block;
    font-size: clamp(2rem, 6vw, 3.5rem);
    font-weight: 900;
    color: var(--text);
    text-decoration: none;
    letter-spacing: -0.04em;
    line-height: 1.1;
    transition: color 0.15s ease;
    padding: 0.15em 0;
    text-align: center;
  }
  .drawer-links a:hover  { color: var(--accent); }
  .drawer-links a.active { color: var(--accent); }

  /* ── Main ─────────────────────────────────────────────────────────── */
  main { flex: 1; }

  .shop-off {
    max-width: 40rem;
    margin: 0 auto;
    padding: 4rem 1.5rem;
    text-align: center;
    color: var(--muted);
  }

  .not-found {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 6rem 1.5rem;
    gap: 1rem;
    text-align: center;
  }

  .not-found h1 {
    font-size: 2rem;
    color: var(--text);
    margin: 0;
  }

  /* ── Footer ───────────────────────────────────────────────────────── */
  .notice-main {
    max-width: 760px;
    margin: 0 auto;
    padding: 2rem 1.25rem 3rem;
  }

  .site-footer {
    border-top: 1px solid var(--border);
    padding: 2rem 1.5rem;
    margin-top: auto;
  }

  .footer-inner {
    max-width: 1100px;
    margin: 0 auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 1.25rem;
    font-size: 0.875rem;
    color: var(--muted);
  }

  .footer-brand {
    font-weight: 700;
    color: var(--text);
  }

  .footer-address { white-space: pre-line; }

  .footer-link { color: var(--muted); }
  .footer-link:hover { color: var(--accent); }

  .footer-powered { margin-left: auto; }
  .footer-powered a { color: var(--accent); }

  .preview-waiting {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100vh;
    color: #888;
    font-family: system-ui, sans-serif;
  }
</style>
