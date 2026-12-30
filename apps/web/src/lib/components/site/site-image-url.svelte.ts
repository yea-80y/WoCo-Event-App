import { safeSwarmRef } from "@woco/shared";
import { ownNodeUrl } from "../../swarm/own-node.js";

/**
 * Where a site draws its images from. A published site holds only Swarm references. In the
 * builder's preview a photo not uploaded yet stands as a `held:` reference, and the builder
 * sends the picture itself beside the site: an address made on the builder's page would not
 * open here, because the live app frames its preview from the gateway, another origin.
 */
const sent = $state<Record<string, string>>({});

/** Takes the pictures sent with a preview. One already held keeps its address, so it does not flicker. */
export function takePreviewPhotos(photos: unknown): void {
  if (!photos || typeof photos !== "object") return;
  for (const [ref, picture] of Object.entries(photos)) {
    if (ref.startsWith("held:") && picture instanceof Blob) sent[ref] ??= URL.createObjectURL(picture);
  }
}

/** The visitor's own node, asked for every picture until it fails to give one. */
const own = $state({ node: ownNodeUrl() });

/**
 * From the first picture that node could not give, all of them come from the site's gateway, the
 * CSS ones too, whose failures nobody is told of. Heard before the picture's own handler, which
 * would take it off the page.
 */
export function watchOwnNodePictures(target: Pick<Document, "addEventListener"> = document): void {
  if (!own.node) return;
  target.addEventListener("error", (e) => {
    const src = (e.target as Partial<HTMLImageElement> | null)?.src;
    if (!own.node || typeof src !== "string" || !src.startsWith(`${own.node}/bytes/`)) return;
    e.stopImmediatePropagation();
    own.node = null;
  }, true);
}

/** A site image's address; empty when its picture has not arrived. */
export function siteImageUrl(gatewayUrl: string, ref: string): string {
  if (ref.startsWith("held:")) return Object.hasOwn(sent, ref) ? sent[ref] : "";
  return `${own.node ?? gatewayUrl}/bytes/${ref}`;
}

/** The same, safe inside a CSS url() too: only a Swarm reference or a picture the builder sent. */
export const safeImageUrl = (gatewayUrl: string, ref: string | undefined): string =>
  ref?.startsWith("held:") || safeSwarmRef(ref) ? siteImageUrl(gatewayUrl, ref!) : "";
