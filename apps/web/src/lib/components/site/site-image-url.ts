/**
 * Where a site draws one of its images from. In the builder's preview a photo not uploaded yet
 * arrives as the builder page's own blob: address, drawn as it is; a published site holds only
 * Swarm references.
 */
export function siteImageUrl(gatewayUrl: string, ref: string): string {
  return ref.startsWith("blob:") ? ref : `${gatewayUrl}/bytes/${ref}`;
}
