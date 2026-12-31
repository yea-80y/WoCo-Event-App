<script lang="ts">
  import { newPageSlug } from "@woco/shared";
  import PageSearchPanel from "../PageSearchPanel.svelte";
  import { tick, untrack } from "svelte";
  import type { Site, Section, SectionType, Page } from "@woco/shared";
  import { FEATURES } from "@woco/shared";
  import SectionEditor from "../SectionEditor.svelte";
  import { copySection, starterLayout } from "../../../components/site/layout/site-edit.js";

  interface Props {
    site: Site;
    gatewayUrl?: string;
    /** A Stripe-verified organiser's photos upload as they are added; anyone else's wait for Publish. */
    canUpload?: boolean;
    /** The page shown here, by address. */
    page?: string;
    /** A section picked on the preview: its settings open. */
    open?: { id: string } | null;
  }

  let { site = $bindable(), gatewayUrl, canUpload = false, page = $bindable(), open = null }: Props = $props();

  // ── State ─────────────────────────────────────────────────────────────────────
  let selectedPageIdx = $state(0);
  let addPageOpen = $state(false);
  let addPageTitle = $state('');
  let showSectionPicker = $state(false);
  let expandedSectionId = $state<string | null>(null);

  // The preview follows the page chosen here, and a section picked there opens here.
  $effect(() => { page = selectedPage?.slug; });
  $effect(() => {
    const id = open?.id;
    if (!id) return;
    untrack(() => {
      const at = site.pages.findIndex((p) => p.sections.some((s) => s.id === id));
      if (at < 0) return;
      selectedPageIdx = at;
      expandedSectionId = id;
      void tick().then(() => document.getElementById(`section-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    });
  });

  // ── Helpers ───────────────────────────────────────────────────────────────────
  function uid(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }

  const selectedPage = $derived(site.pages[selectedPageIdx] ?? site.pages[0]);
  const pi = $derived(site.pages.indexOf(selectedPage));

  // ── Page mutations ────────────────────────────────────────────────────────────
  function addPage() {
    if (!addPageTitle.trim()) return;
    const slug = newPageSlug(addPageTitle.trim(), site.pages.map((p) => p.slug));
    const title = addPageTitle.trim();
    site.pages.push({ slug, title, sections: [] });
    // Only auto-add nav item if the page isn't already in the nav
    if (!site.nav.some(n => n.pageSlug === slug)) {
      site.nav.push({ label: title, pageSlug: slug });
    }
    selectedPageIdx = site.pages.length - 1;
    addPageTitle = '';
    addPageOpen = false;
  }

  function deletePage(idx: number) {
    if (site.pages.length <= 1) return;
    if (!confirm(`Delete "${site.pages[idx].title}"? This cannot be undone.`)) return;
    site.pages.splice(idx, 1);
    if (selectedPageIdx >= site.pages.length) selectedPageIdx = site.pages.length - 1;
  }

  function movePage(idx: number, dir: 1 | -1) {
    const target = idx + dir;
    if (target < 0 || target >= site.pages.length) return;
    const tmp = site.pages[idx];
    site.pages[idx] = site.pages[target];
    site.pages[target] = tmp;
    selectedPageIdx = target;
  }

  // ── Section mutations ─────────────────────────────────────────────────────────
  function createDefaultSection(type: SectionType): Section {
    const id = uid();
    switch (type) {
      case 'layout':       return starterLayout(id);
      case 'hero':         return { id, type, heading: 'New section' };
      case 'richText':     return { id, type, markdown: '' };
      case 'gallery':      return { id, type, images: [] };
      case 'image':        return { id, type, ref: '', alt: '', layout: 'contained' };
      case 'eventsGrid':   return { id, type, mode: 'upcoming' };
      case 'featuredEvent':return { id, type, eventId: '' };
      case 'productGrid':  return { id, type, shopId: '' };
      case 'openingHours': return { id, type, rows: [{ day: 'Mon–Sun', hours: '12:00 – 23:00' }] };
      case 'map':          return { id, type, lat: 51.5074, lng: -0.1278 };
      case 'contactForm':  return { id, type, emailTo: '' };
      case 'embed':        return { id, type, html: '' };
    }
  }

  function addSection(type: SectionType) {
    const sec = createDefaultSection(type);
    site.pages[pi].sections.push(sec);
    expandedSectionId = sec.id;
    showSectionPicker = false;
  }

  function moveSection(i: number, dir: 1 | -1) {
    const target = i + dir;
    const secs = site.pages[pi].sections;
    if (target < 0 || target >= secs.length) return;
    const tmp = secs[i];
    secs[i] = secs[target];
    secs[target] = tmp;
  }

  function dupSection(i: number) {
    const secs = site.pages[pi].sections;
    const copy = copySection($state.snapshot(secs[i]) as Section, uid());
    secs.splice(i + 1, 0, copy);
    expandedSectionId = copy.id;
  }

  function deleteSection(i: number) {
    site.pages[pi].sections = site.pages[pi].sections.filter((_, k) => k !== i);
  }

  function patchSection(i: number, patch: Record<string, unknown>) {
    Object.assign(site.pages[pi].sections[i], patch);
  }
  /** A photo takes a while to be made ready: it goes to the gallery it was picked for, wherever that is by then. */
  function addToGallery(on: Site, id: string, ref: string) {
    const s = on.pages.flatMap((p) => p.sections).find((x) => x.id === id);
    if (s?.type === "gallery") s.images = [...s.images, { ref, alt: "" }];
  }

  function toggleExpand(id: string) {
    expandedSectionId = expandedSectionId === id ? null : id;
  }

  // ── Drag-to-reorder (arrows kept as the keyboard-accessible path) ──────────
  let dragIndex = $state<number | null>(null);
  let dropIndex = $state<number | null>(null);

  function handleDragStart(i: number, e: DragEvent) {
    dragIndex = i;
    expandedSectionId = null; // collapse while dragging — the card is the unit
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', String(i)); // Firefox needs data set
      e.dataTransfer.effectAllowed = 'move';
    }
  }

  function handleDragOver(i: number, e: DragEvent) {
    if (dragIndex === null) return;
    e.preventDefault();
    dropIndex = i;
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  }

  function handleDrop(i: number, e: DragEvent) {
    e.preventDefault();
    if (dragIndex !== null && dragIndex !== i) {
      const secs = site.pages[pi].sections;
      const [moved] = secs.splice(dragIndex, 1);
      secs.splice(i, 0, moved);
    }
    dragIndex = null;
    dropIndex = null;
  }

  function handleDragEnd() {
    dragIndex = null;
    dropIndex = null;
  }

  // ── Section type metadata ─────────────────────────────────────────────────────
  interface SectionTypeMeta {
    type: SectionType;
    icon: string;
    label: string;
    desc: string;
    color: string;
  }

  const SECTION_TYPES: SectionTypeMeta[] = [
    { type: 'layout',        icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1" y="2" width="8" height="12" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="11" y="2" width="4" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="11" y="9" width="4" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/></svg>', label: 'Your own layout', desc: 'Drag photos, words and buttons anywhere', color: '#3b82f6' },
    { type: 'hero',          icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1" y="3" width="14" height="10" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M3 8.5h5M3 11h3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><rect x="1" y="3" width="6" height="3.5" rx="1" fill="currentColor" opacity=".18"/></svg>', label: 'Hero banner',    desc: 'Full-width intro with heading + CTA',   color: '#7c6cf0' },
    { type: 'richText',      icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M2 4h12M2 7h12M2 10h8M2 13h5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>', label: 'Rich text',      desc: 'Markdown content block',               color: '#5c9e46' },
    { type: 'image',         icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1" y="2" width="14" height="12" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M1 10.5l4-3.5 3.5 2.5 2.5-2L15 10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" opacity=".6"/><circle cx="5.5" cy="6" r="1.5" fill="currentColor" opacity=".4"/></svg>', label: 'Single image',   desc: 'One photo — full width or contained',  color: '#2090c0' },
    { type: 'gallery',       icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1" y="1" width="6" height="6" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9" y="1" width="6" height="6" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="1" y="9" width="6" height="6" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9" y="9" width="6" height="6" rx="1" stroke="currentColor" stroke-width="1.3"/></svg>', label: 'Image gallery',  desc: 'Grid of images from Swarm',            color: '#5c7a9e' },
    { type: 'eventsGrid',    icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1" y="2" width="14" height="13" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M1 7h14" stroke="currentColor" stroke-width="1.2"/><path d="M5 1v3M11 1v3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="5.5" cy="11" r="1" fill="currentColor"/><circle cx="8" cy="11" r="1" fill="currentColor"/><circle cx="10.5" cy="11" r="1" fill="currentColor"/></svg>', label: 'Events grid',    desc: 'Grid of upcoming / all events',        color: '#c8860a' },
    { type: 'featuredEvent', icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 1.5l1.85 3.74L14 6.1l-3 2.93.71 4.12L8 11l-3.71 2.15.71-4.12L2 6.1l4.15-.86L8 1.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>', label: 'Featured event', desc: 'Single highlighted event card',        color: '#d04060' },
    { type: 'productGrid',   icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 5h10l-.8 9.2a1 1 0 01-1 .8H4.8a1 1 0 01-1-.8L3 5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M5.5 5V4a2.5 2.5 0 015 0v1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>', label: 'Product grid',   desc: 'Shop catalog from a WoCo shop',         color: '#8a9e2a' },
    { type: 'openingHours',  icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.3"/><path d="M8 4.5V8l2.5 1.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>', label: 'Opening hours',  desc: 'Weekly schedule table',                color: '#20b896' },
    { type: 'map',           icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 1C5.79 1 4 2.79 4 5c0 3.5 4 10 4 10s4-6.5 4-10c0-2.21-1.79-4-4-4z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><circle cx="8" cy="5" r="1.5" stroke="currentColor" stroke-width="1.2"/></svg>', label: 'Map',            desc: 'Embedded map with pin',                color: '#2090c0' },
    { type: 'contactForm',   icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1" y="3" width="14" height="10" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M1 5.5l7 4.5 7-4.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>', label: 'Contact form',   desc: 'Sends enquiries to your email',        color: '#9c6cf0' },
    { type: 'embed',         icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M6 4L2 8l4 4M10 4l4 4-4 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>', label: 'Embed',          desc: 'Raw HTML embed (iframes etc.)',        color: '#9a8f7c' },
  ];

  // A product grid can only be configured against a WoCo shop, so it is not
  // offered while the shop rail is off (#124). Filtered at the ADD point only:
  // SECTION_TYPES stays complete because sectionMeta() reads it for the label and
  // icon of sections a site ALREADY has, and dropping the entry there would
  // relabel existing shop sections as "Hero banner" — a display bug about data
  // this change is meant to leave alone.
  const ADDABLE_SECTION_TYPES = $derived(
    FEATURES.shopAllowed ? SECTION_TYPES : SECTION_TYPES.filter(t => t.type !== 'productGrid'),
  );

  function sectionMeta(type: SectionType): SectionTypeMeta {
    return SECTION_TYPES.find(t => t.type === type) ?? SECTION_TYPES[0];
  }

  function sectionSummary(sec: Section): string {
    switch (sec.type) {
      case 'layout':       { const n = sec.rows.flatMap((r) => r.columns).length; return `${n} column${n !== 1 ? 's' : ''}`; }
      case 'hero':         return sec.heading?.slice(0, 40) ?? '';
      case 'richText':     return sec.markdown?.slice(0, 40) ?? '';
      case 'image':        return sec.ref ? `${sec.layout} · ${sec.alt || '(no alt)'}` : '(no image yet)';
      case 'gallery':      return `${sec.images.length} image${sec.images.length !== 1 ? 's' : ''}`;
      case 'eventsGrid':   return `Mode: ${sec.mode}${sec.max ? `, max ${sec.max}` : ''}`;
      case 'featuredEvent':return sec.eventId ? `Event: ${sec.eventId.slice(0, 20)}` : '(no event set)';
      case 'productGrid':  return sec.shopId ? `Shop: ${sec.shopId.slice(0, 16)}${sec.max ? `, max ${sec.max}` : ''}` : '(no shop set)';
      case 'openingHours': return `${sec.rows.length} row${sec.rows.length !== 1 ? 's' : ''}`;
      case 'map':          return `${sec.lat.toFixed(4)}, ${sec.lng.toFixed(4)}`;
      case 'contactForm':  return sec.emailTo || '(no email set)';
      case 'embed':        return sec.html ? `${sec.html.slice(0, 40)}…` : '(empty)';
    }
  }
</script>

<div class="pages-tab">
  <!-- Left: pages list -->
  <aside class="pages-sidebar">
    <div class="sidebar-header">
      <span class="sidebar-title">Pages</span>
      <button class="btn-icon-sm" onclick={() => { addPageOpen = !addPageOpen; addPageTitle = ''; }} title="Add page">
        &#43;
      </button>
    </div>

    {#if addPageOpen}
      <div class="add-page-form">
        <!-- Form only appears on explicit "+" click — focusing it is the point. -->
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="input"
          type="text"
          placeholder="Page title"
          value={addPageTitle}
          oninput={(e) => { addPageTitle = (e.currentTarget as HTMLInputElement).value; }}
          onkeydown={(e) => { if (e.key === 'Enter') addPage(); if (e.key === 'Escape') addPageOpen = false; }}
          autofocus
        />
        <div class="add-page-actions">
          <button class="btn-ghost-sm" onclick={() => addPageOpen = false}>Cancel</button>
          <button class="btn-accent-sm" onclick={addPage} disabled={!addPageTitle.trim()}>Add</button>
        </div>
      </div>
    {/if}

    <ul class="page-list">
      {#each site.pages as page, idx}
        <li class="page-item" class:selected={idx === selectedPageIdx}>
          <button class="page-btn" onclick={() => selectedPageIdx = idx}>
            <span class="page-title">{page.title}</span>
            <span class="page-slug">{page.slug}</span>
          </button>
          <div class="page-actions">
            <button
              class="btn-icon-xs"
              disabled={idx === 0}
              onclick={() => movePage(idx, -1)}
              title="Move up"
            >&#8593;</button>
            <button
              class="btn-icon-xs"
              disabled={idx === site.pages.length - 1}
              onclick={() => movePage(idx, 1)}
              title="Move down"
            >&#8595;</button>
            <button
              class="btn-icon-xs danger"
              disabled={site.pages.length <= 1}
              onclick={() => deletePage(idx)}
              title="Delete page"
            >&#128465;</button>
          </div>
        </li>
      {/each}
    </ul>
  </aside>

  <!-- Right: sections panel -->
  <main class="sections-panel">
    {#if selectedPage}
      <div class="sections-header">
        <h3 class="sections-title">{selectedPage.title}</h3>
        <span class="sections-slug">{selectedPage.slug}</span>
      </div>
      {#key selectedPage.slug}<PageSearchPanel {site} bind:page={site.pages[pi]} />{/key}

      {#if selectedPage.sections.length === 0}
        <div class="empty-sections">
          <p>No sections yet. Add one below.</p>
        </div>
      {:else}
        <div class="section-list" role="list">
          {#each selectedPage.sections as sec, i (sec.id)}
            {@const meta = sectionMeta(sec.type)}
            <div
              class="section-card"
              id="section-{sec.id}"
              class:expanded={expandedSectionId === sec.id}
              class:dragging={dragIndex === i}
              class:drop-target={dropIndex === i && dragIndex !== null && dragIndex !== i}
              role="listitem"
              ondragover={(e) => handleDragOver(i, e)}
              ondrop={(e) => handleDrop(i, e)}
            >
              <div class="section-card-header">
                <button
                  class="drag-grip"
                  title="Drag to reorder (or use the arrow buttons)"
                  aria-label="Drag to reorder"
                  draggable="true"
                  ondragstart={(e) => handleDragStart(i, e)}
                  ondragend={handleDragEnd}
                >
                  <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true"><circle cx="2.5" cy="2.5" r="1.2"/><circle cx="7.5" cy="2.5" r="1.2"/><circle cx="2.5" cy="7" r="1.2"/><circle cx="7.5" cy="7" r="1.2"/><circle cx="2.5" cy="11.5" r="1.2"/><circle cx="7.5" cy="11.5" r="1.2"/></svg>
                </button>
                <button class="section-toggle" onclick={() => toggleExpand(sec.id)}>
                  <span class="type-badge" style="background: {meta.color}22; color: {meta.color}; border-color: {meta.color}44">
                    {@html meta.icon} {meta.label}
                  </span>
                  <span class="section-summary">{sectionSummary(sec)}</span>
                  <span class="expand-arrow" class:open={expandedSectionId === sec.id}>&#8250;</span>
                </button>
                <div class="section-controls">
                  <button class="btn-icon-xs" disabled={i === 0} onclick={() => moveSection(i, -1)} title="Move up">&#8593;</button>
                  <button class="btn-icon-xs" disabled={i === selectedPage.sections.length - 1} onclick={() => moveSection(i, 1)} title="Move down">&#8595;</button>
                  <button class="btn-icon-xs" onclick={() => dupSection(i)} title="Duplicate">&#10697;</button>
                  <button class="btn-icon-xs danger" onclick={() => deleteSection(i)} title="Delete">&#128465;</button>
                </div>
              </div>

              {#if expandedSectionId === sec.id}
                <SectionEditor
                  section={sec}
                  onpatch={(patch) => patchSection(i, patch)}
                  galleryAdder={() => { const on = site, id = sec.id; return (ref) => addToGallery(on, id, ref); }}
                  {gatewayUrl}
                  {canUpload}
                />
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      <!-- Section picker -->
      {#if showSectionPicker}
        <div class="section-picker">
          <div class="picker-header">
            <span class="picker-title">Choose section type</span>
            <button class="btn-icon-xs" onclick={() => showSectionPicker = false}>&#10005;</button>
          </div>
          <div class="picker-grid">
            {#each ADDABLE_SECTION_TYPES as meta}
              <button class="picker-item" onclick={() => addSection(meta.type)}>
                <span class="picker-icon">{@html meta.icon}</span>
                <span class="picker-label">{meta.label}</span>
                <span class="picker-desc">{meta.desc}</span>
              </button>
            {/each}
          </div>
        </div>
      {:else}
        <button class="add-section-btn" onclick={() => showSectionPicker = true}>
          &#43; Add section
        </button>
      {/if}
    {/if}
  </main>
</div>

<style>
  .pages-tab {
    display: grid;
    grid-template-columns: 220px 1fr;
    gap: 1.25rem;
    min-height: 60vh;
  }

  /* Collapse to one column when the surrounding container is narrow — a small
     viewport OR the builder's side rail next to the live canvas. */
  @media (max-width: 767px) {
    .pages-tab {
      grid-template-columns: 1fr;
    }
  }

  @container builder-rail (max-width: 767px) {
    .pages-tab {
      grid-template-columns: 1fr;
    }
  }

  /* ── Sidebar ── */
  .pages-sidebar {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    border-right: 1px solid var(--border);
    padding-right: 1.125rem;
  }

  @media (max-width: 767px) {
    .pages-sidebar {
      border-right: none;
      border-bottom: 1px solid var(--border);
      padding-right: 0;
      padding-bottom: 1rem;
    }
  }

  @container builder-rail (max-width: 767px) {
    .pages-sidebar {
      border-right: none;
      border-bottom: 1px solid var(--border);
      padding-right: 0;
      padding-bottom: 1rem;
    }
  }

  .sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 0.25rem;
  }

  .sidebar-title {
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
  }

  .page-list {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }

  .page-item {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    border-radius: var(--radius-sm);
    transition: background var(--transition);
  }

  .page-item.selected {
    background: var(--accent-subtle);
  }

  .page-item:hover:not(.selected) {
    background: var(--bg-elevated);
  }

  .page-btn {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.125rem;
    padding: 0.5rem 0.625rem;
    text-align: left;
    min-width: 0;
  }

  .page-title {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }

  .page-slug {
    font-size: 0.6875rem;
    color: var(--text-muted);
    font-family: monospace;
  }

  .page-actions {
    display: flex;
    gap: 0.125rem;
    flex-shrink: 0;
    padding-right: 0.375rem;
    opacity: 0;
    transition: opacity var(--transition);
  }

  .page-item:hover .page-actions,
  .page-item.selected .page-actions {
    opacity: 1;
  }

  /* ── Add page form ── */
  .add-page-form {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    padding: 0.625rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    margin-bottom: 0.375rem;
  }

  .add-page-actions {
    display: flex;
    gap: 0.375rem;
    justify-content: flex-end;
  }

  /* ── Sections panel ── */
  .sections-panel {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }

  .sections-header {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    padding-bottom: 0.625rem;
    border-bottom: 1px solid var(--border);
  }

  .sections-title {
    font-size: 1rem;
    font-weight: 700;
    color: var(--text);
    margin: 0;
  }

  .sections-slug {
    font-size: 0.75rem;
    color: var(--text-muted);
    font-family: monospace;
  }

  .empty-sections {
    padding: 2rem;
    text-align: center;
    color: var(--text-muted);
    font-size: 0.875rem;
    border: 1px dashed var(--border);
    border-radius: var(--radius-md);
  }

  .section-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  /* ── Section card ── */
  .section-card {
    /* Clear of the builder's own bar above and the app's below. */
    scroll-margin-block: calc(var(--tab-bar, 0px) + 0.5rem) 5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--bg-surface);
    transition: border-color var(--transition);
  }

  .section-card.expanded {
    border-color: var(--border-hover);
  }

  .section-card.dragging {
    opacity: 0.35;
  }

  /* Insert marker: the dragged card will land ABOVE this one. */
  .section-card.drop-target {
    box-shadow: 0 -2px 0 0 var(--accent);
  }

  .section-card-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.625rem;
  }

  .drag-grip {
    display: flex;
    align-items: center;
    color: var(--text-dim);
    cursor: grab;
    flex-shrink: 0;
    padding: 0.125rem;
  }

  .section-card-header:hover .drag-grip {
    color: var(--text-muted);
  }

  .drag-grip:active {
    cursor: grabbing;
  }

  .section-toggle {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex: 1;
    text-align: left;
    min-width: 0;
  }

  .type-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 0.1875rem 0.5rem;
    border: 1px solid;
    border-radius: 9999px;
    flex-shrink: 0;
    white-space: nowrap;
  }

  .section-summary {
    font-size: 0.8125rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
    min-width: 0;
  }

  .expand-arrow {
    font-size: 1.25rem;
    color: var(--text-muted);
    transition: transform var(--transition);
    flex-shrink: 0;
    line-height: 1;
  }

  .expand-arrow.open {
    transform: rotate(90deg);
  }

  .section-controls {
    display: flex;
    gap: 0.125rem;
    flex-shrink: 0;
  }

  /* ── Section picker ── */
  .section-picker {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    overflow: hidden;
  }

  .picker-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.625rem 0.875rem;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
  }

  .picker-title {
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text);
  }

  .picker-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 0;
  }

  .picker-item {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.125rem;
    padding: 0.75rem 0.875rem;
    border-right: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    text-align: left;
    transition: background var(--transition);
  }

  .picker-item:hover {
    background: var(--bg-elevated);
  }

  .picker-item:nth-child(3n) {
    border-right: none;
  }

  .picker-icon {
    font-size: 1.125rem;
    line-height: 1;
  }

  .picker-label {
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text);
  }

  .picker-desc {
    font-size: 0.6875rem;
    color: var(--text-muted);
    line-height: 1.3;
  }

  /* ── Add section button ── */
  .add-section-btn {
    padding: 0.625rem 1rem;
    font-size: 0.875rem;
    font-weight: 500;
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    transition: all var(--transition);
    text-align: center;
    width: 100%;
  }

  .add-section-btn:hover {
    border-color: var(--accent);
    color: var(--accent-text);
    border-style: solid;
    background: color-mix(in srgb, var(--accent) 4%, transparent);
  }

  /* ── Shared button micro-styles ── */
  .input {
    padding: 0.4375rem 0.625rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    font-size: 0.875rem;
    font-family: inherit;
    width: 100%;
    box-sizing: border-box;
    transition: border-color var(--transition);
  }

  .input:focus {
    outline: none;
    border-color: var(--accent);
  }

  .btn-icon-sm {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 1.625rem;
    height: 1.625rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: 0.875rem;
    color: var(--text-muted);
    transition: all var(--transition);
  }

  .btn-icon-sm:hover {
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .btn-icon-xs {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 1.375rem;
    height: 1.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: 0.6875rem;
    color: var(--text-muted);
    transition: all var(--transition);
    flex-shrink: 0;
  }

  .btn-icon-xs:hover:not(:disabled) {
    border-color: var(--border-hover);
    color: var(--text);
  }

  .btn-icon-xs.danger:hover:not(:disabled) {
    border-color: var(--error);
    color: var(--error);
    background: color-mix(in srgb, var(--error) 8%, transparent);
  }

  .btn-icon-xs:disabled {
    opacity: 0.3;
    cursor: not-allowed;
  }

  .btn-ghost-sm {
    padding: 0.3125rem 0.625rem;
    font-size: 0.8125rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    transition: all var(--transition);
  }

  .btn-ghost-sm:hover {
    border-color: var(--border-hover);
    color: var(--text);
  }

  .btn-accent-sm {
    padding: 0.3125rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 600;
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: var(--radius-sm);
    transition: background var(--transition);
  }

  .btn-accent-sm:hover:not(:disabled) {
    background: var(--accent-hover);
  }

  .btn-accent-sm:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
</style>
