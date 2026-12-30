/**
 * Pictures on a page opened from the visitor's own Bee node (own-node.ts): that node is asked for each one at the moment
 * the page asks a gateway, and whichever has it first is shown. One watcher for the whole page, so no screen knows of it.
 */
import { ETHERNA_GATEWAY_URL, WOCO_GATEWAY_URL } from "@woco/shared";

const PICTURE = /^(.*)\/bytes\/([0-9a-f]{64})$/i;

/** The Swarm address in a picture's URL, when one of the two gateways is asked for it. */
export function pictureRef(url: string | null | undefined): string | null {
  const [, gateway, ref] = PICTURE.exec(url ?? "") ?? [];
  return gateway === WOCO_GATEWAY_URL || gateway === ETHERNA_GATEWAY_URL ? ref : null;
}

const cssUrl = (background: string): string | undefined => /url\(["']?([^"')]+)/.exec(background)?.[1];

export function watchPictures(node: string, doc: Document = document): void {
  const asked = new WeakMap<Element, string>();
  /** Pictures the own node is still to answer for: not asked yet (off screen), being asked, or `failed` on the page meanwhile. */
  const open = new WeakMap<Element, { ask: () => void; failed?: true }>();

  /** `stop` ends the search when the gateway's copy arrived first. */
  const load = (ref: string, done: (url: string | null) => void): (() => void) => {
    const copy = new Image();
    const url = `${node}/bytes/${ref}`;
    copy.onload = () => done(url);
    copy.onerror = () => done(null);
    copy.src = url;
    return () => { copy.onload = copy.onerror = null; copy.removeAttribute("src"); };
  };

  const picture = (img: HTMLImageElement): void => {
    const ref = pictureRef(img.getAttribute("src"));
    if (!ref || asked.get(img) === ref) return;
    asked.set(img, ref);
    if (img.complete && img.naturalWidth > 0) return;
    let near: IntersectionObserver | undefined, stop: (() => void) | undefined, started = false;
    const end = () => {
      near?.disconnect();
      stop?.();
      img.removeEventListener("load", end);
      if (open.get(img) === mine) open.delete(img);
    };
    const mine: { ask: () => void; failed?: true } = { ask() {
      if (started) return;
      started = true;
      stop = load(ref, (url) => {
        const current = open.get(img) === mine && pictureRef(img.getAttribute("src")) === ref;
        stop = undefined;
        end();
        if (!current) return;
        if (url) { img.src = url; return; }
        asked.delete(img);
        if (mine.failed) img.dispatchEvent(new Event("error"));
      });
    } };
    open.set(img, mine);
    img.addEventListener("load", end);
    if (img.loading !== "lazy") return mine.ask();
    near = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) mine.ask(); }, { rootMargin: "200px" });
    near.observe(img);
  };

  /** A background keeps the gateway's copy underneath, so whichever arrives first is seen. */
  const background = (el: HTMLElement): void => {
    const ref = pictureRef(cssUrl(el.style.backgroundImage));
    if (!ref || asked.get(el) === ref) return;
    asked.set(el, ref);
    load(ref, (url) => {
      const now = el.style.backgroundImage;
      if (url && pictureRef(cssUrl(now)) === ref) el.style.backgroundImage = `url("${url}"), ${now}`;
    });
  };

  const look = (el: Element): void => {
    if (el instanceof HTMLImageElement) picture(el);
    else if (el instanceof HTMLElement && el.style.backgroundImage) background(el);
  };
  const lookIn = (el: Element | Document): void => {
    if (el instanceof Element) look(el);
    for (const inside of el.querySelectorAll("img, [style*='background']")) look(inside);
  };

  // A gateway's failure is no reason to wait any longer. A picture that names no second address (`data-only-address`) would
  // be taken off the page by its own handler, so that one hears of the failure only when the own node has none either.
  doc.addEventListener("error", (e) => {
    const img = e.target as HTMLImageElement | null;
    const mine = img && open.get(img);
    if (!mine) return;
    mine.ask();
    if (!("onlyAddress" in img.dataset)) return;
    mine.failed = true;
    e.stopImmediatePropagation();
  }, true);

  new MutationObserver((changes) => {
    for (const c of changes) {
      if (c.type === "attributes") look(c.target as Element);
      else for (const added of c.addedNodes) if (added instanceof Element) lookIn(added);
    }
  }).observe(doc, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "style"] });
  lookIn(doc);
}
