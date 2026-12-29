/**
 * Which windows are this builder's own previews. The design and its photos are unpublished, so
 * they go to no other window: a page that opened WoCo in a tab can post to it too. The origin
 * alone is not proof - the live app's previews come from the gateway, which serves everyone's
 * sites - so the window must also be one this builder framed or opened.
 */
export const PREVIEW_PAGE = "./multi-site.html";
/** The preview beside the editor, which can be edited by hand. */
export const EDIT_PAGE = `${PREVIEW_PAGE}?edit=1`;

const opened = new Set<unknown>();

/** Resolved like the frame's own src: the live app's <base> puts it on the gateway. */
export const previewOrigin = (): string => new URL(PREVIEW_PAGE, document.baseURI).origin;

export function openPreviewTab(): void {
  const tab = window.open(PREVIEW_PAGE, "_blank");
  if (tab) opened.add(tab);
}

export function isOwnPreview(e: Pick<MessageEvent, "source" | "origin">): boolean {
  const from = e.source as Window | null;
  if (!from || from === window || e.origin !== previewOrigin()) return false;
  return opened.has(from) || from.parent === window;
}
