<script lang="ts">
  import type { ImageSection } from '@woco/shared';
  import { siteImageUrl } from '../site-image-url.svelte.js';

  interface Props {
    section: ImageSection;
    gatewayUrl: string;
  }

  let { section, gatewayUrl }: Props = $props();

  const src = $derived(
    section.ref ? siteImageUrl(gatewayUrl, section.ref) : ''
  );

  /** Hidden, not removed: the visitor's own node may still give the picture (swarm/own-node-pictures.ts). */
  let loadFailed = $state(false);
</script>

{#if src}
  <div class="image-section" class:contained={section.layout === 'contained'} hidden={loadFailed}>
    <figure class="figure">
      <img
        class="img"
        {src}
        alt={section.alt || ''}
        loading="lazy"
        onload={() => { loadFailed = false; }}
        onerror={() => { loadFailed = true; }}
      />
      {#if section.caption}
        <figcaption class="caption">{section.caption}</figcaption>
      {/if}
    </figure>
  </div>
{/if}

<style>
  .image-section {
    width: 100%;
    /* Full-bleed: flush horizontally, vertical rhythm via CSS vars */
    padding: var(--sec-pt, 1.5rem) 0 var(--sec-pb, 0);
  }

  .image-section.contained {
    padding: var(--sec-pt, 2rem) 1.5rem var(--sec-pb, 1.5rem);
    max-width: 920px;
    margin: 0 auto;
    box-sizing: border-box;
  }

  .figure {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
  }

  .img {
    width: 100%;
    height: auto;
    display: block;
    object-fit: cover;
  }

  .contained .img {
    border-radius: var(--radius-sm, 4px);
  }

  .caption {
    text-align: center;
    font-size: 0.8125rem;
    color: var(--muted, #a0a0a0);
    font-style: italic;
    line-height: 1.4;
    padding: 0.25rem 1rem 0;
  }
</style>
