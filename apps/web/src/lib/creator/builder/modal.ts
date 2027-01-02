/**
 * `use:modal` on a `<dialog>`: it opens over the page, and when it goes, the keyboard is back where
 * it was. While `busy` nothing closes it: not Escape, nor the browser itself, which after a second
 * Escape or Android's back closes one without asking.
 */
export function modal(node: HTMLDialogElement, { busy, leave }: { busy: () => boolean; leave: () => void }) {
  const from = document.activeElement;
  const cancel = (e: Event) => { e.preventDefault(); if (!busy()) leave(); };
  const closed = () => { if (busy()) node.showModal(); else leave(); };
  node.addEventListener("cancel", cancel);
  node.addEventListener("close", closed);
  node.showModal();
  return {
    destroy() {
      node.removeEventListener("cancel", cancel);
      node.removeEventListener("close", closed);
      node.close();
      if (from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true });
    },
  };
}
