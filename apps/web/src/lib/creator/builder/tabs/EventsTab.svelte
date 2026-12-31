<script lang="ts">
  import type { SiteEventEntry, EventDirectoryEntry, OutsideEvent } from "@woco/shared";
  import { getMyEventsSWR } from "../../../api/creator-cache.js";
  import { addSiteEvent, removeSiteEvent } from "../../../api/sites.js";
  import { auth } from "../../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../../auth/login-request.svelte.js";
  import { navigate } from "../../../router/router.svelte.js";
  import ImportUrlPanel, { type ImportPreview } from "../../events/ImportUrlPanel.svelte";
  import PagesLine from "../../pages/PagesLine.svelte";
  import OutsideEvents from "./OutsideEvents.svelte";
  import { onMount } from "svelte";

  interface Props {
    siteId: string;
    siteEvents: SiteEventEntry[];
    /** True once the site exists on the server (has been published at least
     *  once). Only then can a toggle write the events feed live; a never-published
     *  site keeps toggles local and persists them on the first publish. */
    published: boolean;
    onsiteeventschange: (events: SiteEventEntry[]) => void;
    outsideEvents: OutsideEvent[];
    design: number;
    onoutsidechange: (events: OutsideEvent[], begunOn: number) => void;
    gateway: string;
    addPhoto: (file: File) => Promise<string>;
  }

  let { siteId, siteEvents, published, onsiteeventschange, outsideEvents, design, onoutsidechange, gateway, addPhoto }: Props = $props();

  type LoadState = "loading" | "ready" | "unauth" | "error";

  let loadState = $state<LoadState>("loading");
  let stateError = $state("");
  let myEvents = $state<EventDirectoryEntry[]>([]);
  // Per-event in-flight + error state for live feed writes (published sites only).
  let pendingIds = $state(new Set<string>());
  let toggleErrors = $state<Record<string, string>>({});
  /** The event changed last on a published site: its row says how the site gets on. */
  let lastSaved = $state("");

  // Derive which eventIds are currently in the site
  let inSite = $derived(new Set(siteEvents.map((e) => e.eventId)));
  let featured = $derived(new Set(siteEvents.filter((e) => e.featured).map((e) => e.eventId)));

  function applyEventList(list: EventDirectoryEntry[]) {
    const seen = new Set<string>();
    myEvents = list
      .filter(e => { if (seen.has(e.eventId)) return false; seen.add(e.eventId); return true; })
      .sort((a, b) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime());
  }

  async function loadEvents() {
    if (!auth.isConnected || !auth.parent) {
      loadState = "unauth";
      return;
    }

    // EIP-712 must be signed before painting per-address cached events: the
    // localStorage entry is scoped to the address but its contents are private,
    // so painting before the session is signed skips the wallet-control proof.
    if (!auth.hasSession) {
      const ok = await auth.ensureSession();
      if (!ok) { loadState = "unauth"; return; }
    }

    const addr = auth.parent.toLowerCase();
    const swr = getMyEventsSWR(addr);

    // Paint from cache instantly if we have it.
    if (swr.cached) {
      applyEventList(swr.cached);
      loadState = "ready";
    } else {
      loadState = "loading";
    }
    stateError = "";

    // Background refresh — patches the list in place. On error, keep cached.
    // An empty response is treated like a soft-fail when we already have cached
    // data, to avoid wiping the UI on a transient auth/identity mismatch.
    const fresh = await swr.refresh();
    if (fresh.data && (fresh.data.length > 0 || !swr.cached)) {
      applyEventList(fresh.data);
      loadState = "ready";
    } else if (!swr.cached && !fresh.ok) {
      // No cache to fall back on AND refresh failed.
      loadState = "error";
      stateError = fresh.error || "Could not load events";
    }
  }

  onMount(loadEvents);

  async function signIn(): Promise<boolean> {
    const ok = await loginRequest.request({ context: "creator" });
    if (ok) await loadEvents();
    return ok;
  }

  // ── URL import: stash to sessionStorage + navigate to the creator's new-event page ─
  function createFromImport(preview: ImportPreview) {
    try { sessionStorage.setItem("woco:import-prefill", JSON.stringify(preview)); } catch { /* ignore */ }
    navigate("/creator/events/new");
  }

  function setError(eventId: string, msg: string | null) {
    const next = { ...toggleErrors };
    if (msg) next[eventId] = msg; else delete next[eventId];
    toggleErrors = next;
  }

  /**
   * Persist an optimistic local change to the events feed. On a published site the
   * add/remove endpoint writes the index immediately (no republish, no gas) — the
   * same path the creation wizard uses — and the server's returned index becomes
   * authoritative (it carries the per-event creatorFeedSigner stamps). On a
   * never-published site (or a transient "Site not found") we keep the local edit;
   * the first publish writes the whole index. Any other failure reverts + surfaces.
   */
  async function persistToggle(
    eventId: string,
    optimistic: SiteEventEntry[],
    write: () => Promise<{ ok: boolean; data?: { events: SiteEventEntry[] }; error?: string }>,
  ) {
    if (pendingIds.has(eventId)) return;
    const prev = siteEvents;
    onsiteeventschange(optimistic);
    if (!published) return; // rides the first publish

    pendingIds = new Set([...pendingIds, eventId]);
    setError(eventId, null);
    lastSaved = "";
    try {
      await auth.ensureOrganiserUnlock();
      const r = await write();
      if (r.ok && r.data) {
        lastSaved = eventId;
        // Adopt the authoritative index (carries creatorFeedSigner stamps) only
        // when this is the sole in-flight write — otherwise a concurrent toggle's
        // optimistic change, absent from this older response, would flicker off.
        if (pendingIds.size <= 1) onsiteeventschange(r.data.events);
      } else if (/not found/i.test(r.error ?? "")) {
        // Site config not written yet — keep the optimistic edit; publish persists it.
      } else {
        onsiteeventschange(prev);
        setError(eventId, r.error || "Could not save — try again");
      }
    } catch (e) {
      onsiteeventschange(prev);
      setError(eventId, e instanceof Error ? e.message : "Could not save — try again");
    } finally {
      const next = new Set(pendingIds);
      next.delete(eventId);
      pendingIds = next;
    }
  }

  function toggleEvent(eventId: string) {
    if (inSite.has(eventId)) {
      persistToggle(
        eventId,
        siteEvents.filter((e) => e.eventId !== eventId),
        () => removeSiteEvent(siteId, eventId),
      );
    } else {
      persistToggle(
        eventId,
        [...siteEvents, { eventId, featured: false, addedAt: Date.now() }],
        () => addSiteEvent(siteId, eventId, false),
      );
    }
  }

  function toggleFeatured(eventId: string) {
    const entry = siteEvents.find((e) => e.eventId === eventId);
    if (!entry) return;
    const nextFeatured = !entry.featured;
    persistToggle(
      eventId,
      siteEvents.map((e) => (e.eventId === eventId ? { ...e, featured: nextFeatured } : e)),
      () => addSiteEvent(siteId, eventId, nextFeatured),
    );
  }

  function formatDate(iso: string): string {
    try {
      return new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  }

  function isPast(iso: string): boolean {
    return new Date(iso).getTime() < Date.now();
  }
</script>

<div class="events-tab">
  <div class="tab-header">
    <div class="header-text">
      <h2 class="tab-title">Site Events</h2>
      <p class="tab-desc">
        Choose which of your events show on this website. Press <span class="star-inline">★</span> on the ones to feature.
        {#if published}Changes go live on your site within a minute - no need to publish again.{/if}
      </p>
    </div>
    <div class="count-pill">
      {inSite.size} selected
    </div>
  </div>

  <!-- URL import: stashes preview + navigates to /creator/events/new -->
  <ImportUrlPanel applyLabel="Create event from this →" onapply={createFromImport} linkOnly={loadState === "unauth"} />

  {#if loadState === "loading"}
    <div class="state-box">
      <div class="spinner"></div>
      <p>Loading your events…</p>
    </div>

  {:else if loadState === "unauth"}
    <div class="state-box warn">
      <span class="state-icon">🔒</span>
      <p>Sign in to see your events and manage this site's event list.</p>
      <button class="retry-btn" onclick={signIn}>Sign in</button>
    </div>

  {:else if loadState === "error"}
    <div class="state-box warn">
      <span class="state-icon">⚠</span>
      <p>Failed to load events: {stateError}</p>
      <button class="retry-btn" onclick={loadEvents}>Retry</button>
    </div>

  {:else if myEvents.length === 0}
    <div class="state-box empty">
      <span class="state-icon">📅</span>
      <p class="state-title">No events yet</p>
      <p class="state-sub">Create an event from your dashboard, then come back to add it to this site.</p>
    </div>

  {:else}
    <ul class="event-list">
      {#each myEvents as ev (ev.eventId)}
        {@const active = inSite.has(ev.eventId)}
        {@const isFeatured = featured.has(ev.eventId)}
        {@const past = isPast(ev.startDate)}
        {@const pending = pendingIds.has(ev.eventId)}
        {@const err = toggleErrors[ev.eventId]}
        <li class="event-row" class:active class:past>
          <div class="event-row-left">
            <button
              class="toggle-btn"
              class:on={active}
              disabled={pending}
              onclick={() => toggleEvent(ev.eventId)}
              title={active ? "Remove from site" : "Add to site"}
              aria-label={active ? "Remove from site" : "Add to site"}
            >
              {#if pending}
                <span class="row-spinner"></span>
              {:else if active}
                <span class="check">✓</span>
              {:else}
                <span class="plus">+</span>
              {/if}
            </button>

            <div class="event-info">
              <span class="event-title">{ev.title}</span>
              <span class="event-meta">
                {formatDate(ev.startDate)}
                {#if ev.location} · {ev.location}{/if}
                {#if past}<span class="past-badge">Past</span>{/if}
              </span>
              {#if err}<span class="row-error">{err}</span>{/if}
              {#if lastSaved === ev.eventId}<PagesLine said="Saved." />{/if}
            </div>
          </div>

          {#if active}
            <button
              class="featured-btn"
              class:starred={isFeatured}
              disabled={pending}
              onclick={() => toggleFeatured(ev.eventId)}
              title={isFeatured ? "Unmark as featured" : "Mark as featured"}
              aria-label={isFeatured ? "Unmark as featured" : "Mark as featured"}
            >
              ★
            </button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if inSite.size > 0}
    <div class="selection-summary">
      <span class="summary-label">Selected ({inSite.size})</span>
      <div class="selected-chips">
        {#each siteEvents as entry}
          {@const ev = myEvents.find((e) => e.eventId === entry.eventId)}
          {#if ev}
            <span class="chip" class:featured={entry.featured}>
              {#if entry.featured}<span class="chip-star">★</span>{/if}
              {ev.title}
              <button
                class="chip-remove"
                onclick={() => toggleEvent(entry.eventId)}
                aria-label="Remove"
              >×</button>
            </span>
          {/if}
        {/each}
      </div>
    </div>
  {/if}

  <OutsideEvents {design} events={outsideEvents} own={myEvents.filter((e) => inSite.has(e.eventId))}
    onsell={(e) => createFromImport({ name: e.title, description: "", startDate: e.starts, location: e.place ?? "", imageUrl: "" })} canRead={auth.isConnected} {signIn} {gateway} {addPhoto} onchange={onoutsidechange} />
</div>

<style>
  .events-tab {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  /* ── Header ───────────────────────────────────────────────────────── */
  .tab-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
  }

  .header-text {
    flex: 1;
  }

  .tab-title {
    font-size: 1.125rem;
    font-weight: 700;
    color: var(--text);
    margin: 0 0 0.375rem;
  }

  .tab-desc {
    font-size: 0.8125rem;
    color: var(--text-muted);
    margin: 0;
    line-height: 1.5;
  }

  .tab-desc code {
    font-size: 0.75rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 0.1em 0.35em;
    color: var(--text-secondary);
  }

  .star-inline {
    color: #f59e0b;
  }

  .count-pill {
    flex-shrink: 0;
    padding: 0.25rem 0.75rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 9999px;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-muted);
    white-space: nowrap;
  }

  /* ── State boxes ──────────────────────────────────────────────────── */
  .state-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.625rem;
    padding: 3rem 2rem;
    background: var(--bg-surface);
    border: 1px dashed var(--border);
    border-radius: var(--radius-md);
    text-align: center;
  }

  .state-box p {
    margin: 0;
    font-size: 0.9rem;
    color: var(--text-muted);
  }

  .state-box.warn { border-color: #f59e0b33; }

  .retry-btn {
    margin-top: 0.5rem;
    padding: 0.375rem 1rem;
    font-size: 0.8125rem;
    font-weight: 600;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    color: var(--text);
    cursor: pointer;
  }
  .retry-btn:hover { border-color: var(--accent); color: var(--accent); }

  .state-icon {
    font-size: 2rem;
  }

  .state-title {
    font-size: 1rem !important;
    font-weight: 600;
    color: var(--text) !important;
  }

  .state-sub {
    font-size: 0.8125rem !important;
    opacity: 0.7;
  }

  /* Spinner */
  .spinner {
    width: 28px;
    height: 28px;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .row-spinner {
    width: 0.9rem;
    height: 0.9rem;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }

  .row-error {
    font-size: 0.75rem;
    color: var(--error, #ef4444);
  }

  /* ── Event list ───────────────────────────────────────────────────── */
  .event-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .event-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.625rem 0.875rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    transition: border-color var(--transition), background var(--transition);
  }

  .event-row.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 5%, var(--bg-surface));
  }

  .event-row.past {
    opacity: 0.6;
  }

  .event-row-left {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
  }

  /* Toggle button */
  .toggle-btn {
    width: 2rem;
    height: 2rem;
    border-radius: 50%;
    border: 2px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    font-size: 0.9rem;
    transition: all var(--transition);
    color: var(--text-muted);
  }

  .toggle-btn.on {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  .toggle-btn:hover:not(.on) {
    border-color: var(--accent);
    color: var(--accent);
  }

  .check { font-weight: 700; }
  .plus { font-weight: 300; font-size: 1.1rem; }

  /* Event info */
  .event-info {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    min-width: 0;
  }

  .event-title {
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .event-meta {
    font-size: 0.75rem;
    color: var(--text-muted);
    display: flex;
    align-items: center;
    gap: 0.375rem;
    flex-wrap: wrap;
  }

  .past-badge {
    font-size: 0.6875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 0.1em 0.4em;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 3px;
    color: var(--text-muted);
  }

  /* Featured star button */
  .featured-btn {
    font-size: 1.125rem;
    color: var(--border);
    transition: color var(--transition), transform var(--transition);
    padding: 0.25rem;
    flex-shrink: 0;
  }

  .featured-btn.starred {
    color: #f59e0b;
    transform: scale(1.15);
  }

  .featured-btn:hover:not(.starred):not(:disabled) {
    color: #f59e0b88;
  }

  .featured-btn:disabled,
  .toggle-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  /* ── Summary chips ────────────────────────────────────────────────── */
  .selection-summary {
    padding: 1rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
  }

  .summary-label {
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
  }

  .selected-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.25rem 0.5rem 0.25rem 0.625rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9999px;
    font-size: 0.8125rem;
    color: var(--text);
  }

  .chip.featured {
    border-color: #f59e0b66;
    background: color-mix(in srgb, #f59e0b 8%, var(--bg));
  }

  .chip-star {
    color: #f59e0b;
    font-size: 0.75rem;
  }

  .chip-remove {
    font-size: 0.875rem;
    color: var(--text-muted);
    padding: 0 0.125rem;
    line-height: 1;
    transition: color var(--transition);
  }

  .chip-remove:hover {
    color: var(--error, #ef4444);
  }
</style>
