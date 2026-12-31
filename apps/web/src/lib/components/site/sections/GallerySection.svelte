<script lang="ts">
  import type { GallerySection as GallerySectionType } from '@woco/shared';
  import { siteImageUrl } from '../site-image-url.svelte.js';
  import { retrySameImageUrl } from '../image-fallback.js';

  interface Props {
    section: GallerySectionType;
    gatewayUrl: string;
    /** In the builder: a gallery without photos shows, so they can be added. */
    editing?: boolean;
  }

  let { section, gatewayUrl, editing = false }: Props = $props();
</script>

{#if section.images.length > 0 || editing}
  <div class="gallery-wrap">
    <div class="inner">
      {#if section.title}
        <h2 class="gallery-heading">{section.title}</h2>
      {/if}
      <div class="grid">
        {#each section.images as img}
          <img
            src={siteImageUrl(gatewayUrl, img.ref)}
            alt={img.alt}
            loading="lazy"
            onerror={retrySameImageUrl}
          />
        {:else}
          <button type="button" class="empty" data-empty-gallery>Add photos</button>
        {/each}
      </div>
    </div>
  </div>
{/if}

<style>
  .gallery-wrap {
    padding: var(--sec-pt, 2rem) 1.5rem var(--sec-pb, 1rem);
  }

  .inner {
    max-width: 1100px;
    margin: 0 auto;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 0.625rem;
  }

  .gallery-heading {
    font-size: 1.5rem;
    font-weight: 700;
    color: var(--text);
    margin: 0 0 1.25rem;
  }

  .empty {
    grid-column: 1 / -1;
    min-height: 9rem;
    color: var(--text);
    font: inherit;
    font-size: 0.875rem;
    background: none;
    border: 1.5px dashed currentColor;
    opacity: 0.7;
    cursor: pointer;
  }
  .empty:hover { opacity: 1; }

  img {
    width: 100%;
    aspect-ratio: 4 / 3;
    object-fit: cover;
    border-radius: var(--radius-sm);
    background: var(--card-bg);
  }
</style>
