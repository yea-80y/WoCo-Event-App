<script lang="ts">
  import { onMount } from 'svelte';
  import type { SiteEdit } from '../../components/site/layout/site-edit.js';
  import { EDIT_PAGE, previewOrigin } from './preview-windows.js';
  /**
   * Live site canvas — renders the real multisite runtime (multi-site.html) in
   * an iframe and re-pushes the builder's config snapshot on every (debounced)
   * edit. The iframe handshakes for its first config via `woco-preview-request`
   * (answered by MultiSiteBuilder's global responder), so `data` only needs to
   * cover subsequent edits.
   */
  interface Props {
    /** JSON SiteRuntimeConfig snapshot — debounced upstream. */
    data: string;
    /** Pictures still only on this device, by the reference standing for each. */
    photos?: Record<string, Blob>;
    /** A change made by hand on the page. */
    onedit?: (edit: SiteEdit, say: (text: string) => void) => void;
    /** The page open in the editor; the preview goes to it. */
    page?: string;
    /** A part to bring into view and mark, once. */
    show?: { page: string; item: string } | null;
    onshown?: () => void;
    /** Fullscreen overlay (small screens) instead of a docked panel. */
    overlay?: boolean;
    onclose?: () => void;
    /** Things the design still waits for; the overlay hides the list of them. */
    left?: number;
    onleft?: () => void;
    /** Open the full-tab preview (existing openPreview flow). */
    onopenfull?: () => void;
    /** Collapse the docked pane (desktop split view only). */
    onminimize?: () => void;
  }
  let { data, photos = {}, onedit, page, show = null, onshown, overlay = false, onclose, left = 0, onleft, onopenfull, onminimize }: Props = $props();

  let iframeEl = $state<HTMLIFrameElement | undefined>();
  let loaded = $state(false);
  let device = $state<'desktop' | 'mobile'>('desktop');
  let stageW = $state(0);
  let stageH = $state(0);

  const DEVICE_W: Record<'desktop' | 'mobile', number> = { desktop: 1280, mobile: 390 };
  const GUTTER = 28; // stage padding around the frame

  const frameW = $derived(DEVICE_W[device]);
  const scale = $derived(
    stageW > 0 ? Math.min(1, (stageW - GUTTER * 2) / frameW) : 1
  );
  const frameH = $derived(
    stageH > 0 ? Math.max(240, Math.round((stageH - GUTTER * 2) / scale)) : 800
  );

  const post = (message: Record<string, unknown>) => iframeEl?.contentWindow?.postMessage(message, previewOrigin());
  let ready = $state(false); // the frame's editing controls are up

  onMount(() => {
    const handler = (e: MessageEvent) => {
      if (!iframeEl || e.source !== iframeEl.contentWindow || e.origin !== previewOrigin()) return;
      if (e.data?.type === 'woco-edit-ready') ready = true;
      if (e.data?.type === 'woco-edit' && e.data.edit) onedit?.(e.data.edit as SiteEdit, (text) => post({ type: 'woco-edit-note', text }));
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  });
  $effect(() => { if (ready) post({ type: 'woco-edit-view', scale: overlay ? 1 : scale }); });
  $effect(() => { if (ready && page) post({ type: 'woco-edit-view', page }); });
  $effect(() => {
    if (!ready || !show) return;
    post({ type: 'woco-edit-view', ...show });
    onshown?.();
  });
  let pane = $state<HTMLElement | undefined>();
  onMount(() => { if (overlay) pane?.focus(); });

  // Push the latest snapshot whenever it changes, once the iframe is ready.
  $effect(() => {
    if (!loaded || !data) return;
    iframeEl?.contentWindow?.postMessage({ type: 'woco-preview', data, photos }, previewOrigin());
  });
</script>

<svelte:window onkeydown={(e) => { if (overlay && e.key === 'Escape') onclose?.(); }} />

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="preview-pane" class:overlay bind:this={pane} role={overlay ? 'dialog' : undefined} aria-modal={overlay || undefined} aria-label={overlay ? 'Your website' : undefined} tabindex={overlay ? -1 : undefined}>
  <div class="pane-bar">
    <span class="live-tag">
      <span class="live-dot" aria-hidden="true"></span>
      Live preview
    </span>

    <div class="pane-controls">
      {#if !overlay}
        <div class="device-toggle" role="group" aria-label="Preview device">
          <button
            class="device-btn"
            class:active={device === 'desktop'}
            onclick={() => (device = 'desktop')}
            title="Desktop preview"
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true"><rect x="1" y="2" width="12" height="8" rx="1" stroke="currentColor" stroke-width="1.3"/><path d="M5 12.5h4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
            Desktop
          </button>
          <button
            class="device-btn"
            class:active={device === 'mobile'}
            onclick={() => (device = 'mobile')}
            title="Mobile preview"
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true"><rect x="3.5" y="1" width="7" height="12" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M6 11h2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
            Mobile
          </button>
        </div>
      {/if}

      {#if onopenfull}
        <button class="pane-action" onclick={onopenfull} title="Open full preview in a new tab">
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M6 2H2v10h10V8M9 2h3v3M8 6l4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span class="pane-action-label">Full tab</span>
        </button>
      {/if}

      {#if !overlay && onminimize}
        <button class="pane-action" onclick={onminimize} title="Hide the preview panel — the editor gets the full width">
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M5 3l4 4-4 4M12 2v10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span class="pane-action-label">Hide</span>
        </button>
      {/if}

      {#if overlay && onclose}
        <button class="pane-action pane-close" onclick={onclose} title="Back to editing">
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
          Close
        </button>
      {/if}
    </div>
  </div>

  <div class="stage" bind:clientWidth={stageW} bind:clientHeight={stageH}>
    {#if !ready}<p class="wait" role="status">Loading your website…</p>{/if}
    {#if overlay}
      <iframe
        class="frame frame-fill"
        bind:this={iframeEl}
        src={EDIT_PAGE}
        title="Live site preview"
        onload={() => (loaded = true)}
      ></iframe>
    {:else}
      <div class="frame-box" style="width: {Math.round(frameW * scale)}px;">
        <iframe
          class="frame"
          bind:this={iframeEl}
          src={EDIT_PAGE}
          title="Live site preview"
          style="width: {frameW}px; height: {frameH}px; transform: scale({scale});"
          onload={() => (loaded = true)}
        ></iframe>
      </div>
    {/if}
  </div>

  {#if overlay && left > 0 && onleft}
    <div class="left">
      <span>{left === 1 ? '1 thing' : `${left} things`} to add or check</span>
      <button type="button" onclick={onleft}>See the list</button>
    </div>
  {/if}
</div>

<style>
  .preview-pane {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: #080807;
  }

  .preview-pane:focus { outline: none; }
  .preview-pane.overlay {
    position: fixed;
    inset: 0;
    z-index: 400;
    height: 100dvh;
  }

  /* ── Caption bar ── */
  .pane-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.4375rem 0.875rem;
    border-bottom: 1px solid var(--border);
    background: var(--bg);
    flex-shrink: 0;
  }

  .live-tag {
    display: flex;
    align-items: center;
    gap: 0.4375rem;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .live-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    flex-shrink: 0;
  }

  .pane-controls {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .device-toggle {
    display: flex;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
  }

  .device-btn {
    display: flex;
    align-items: center;
    gap: 0.3125rem;
    padding: 0.3125rem 0.625rem;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
    background: transparent;
    transition: all var(--transition);
    white-space: nowrap;
  }

  .device-btn + .device-btn {
    border-left: 1px solid var(--border);
  }

  .device-btn:hover { color: var(--text); }

  .device-btn.active {
    color: var(--accent-text);
    background: var(--accent-subtle);
  }

  .pane-action {
    display: flex;
    align-items: center;
    gap: 0.3125rem;
    padding: 0.3125rem 0.625rem;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    transition: all var(--transition);
    white-space: nowrap;
  }

  .pane-action:hover {
    color: var(--text);
    border-color: var(--border-hover);
  }

  .pane-close {
    color: var(--text);
    border-color: var(--border-hover);
  }

  /* ── Stage: the worktable the site frame sits on ── */
  .stage {
    flex: 1;
    min-height: 0;
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding: 28px;
    overflow: hidden;
    background-color: #080807;
    background-image: radial-gradient(rgba(242, 235, 224, 0.05) 1px, transparent 1px);
    background-size: 22px 22px;
  }

  .stage { position: relative; }
  .wait {
    position: absolute;
    inset: 0;
    z-index: 1;
    display: grid;
    place-items: center;
    margin: 0;
    font-size: 0.875rem;
    color: var(--text-secondary);
    pointer-events: none;
  }

  .left {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-shrink: 0;
    padding: 0.625rem 0.875rem calc(0.625rem + env(safe-area-inset-bottom));
    font-size: 0.875rem;
    color: var(--text);
    background: var(--bg-elevated);
    border-top: 1px solid var(--border-hover);
  }
  .left button {
    flex: none;
    padding: 0.5rem 0.875rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--accent-ink);
    background: var(--accent);
    border-radius: var(--radius-sm);
  }

  .overlay .stage {
    padding: 0;
    background-image: none;
  }

  .frame-box {
    height: 100%;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 6px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
    background: #000;
  }

  .frame {
    display: block;
    border: 0;
    transform-origin: top left;
    background: #000;
  }

  .frame-fill {
    width: 100%;
    height: 100%;
  }
</style>
