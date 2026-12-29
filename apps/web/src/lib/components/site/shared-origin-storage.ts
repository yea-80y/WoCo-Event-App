/**
 * A site page served at a path gateway (`https://{gateway}/bzz/{hash}/...`) shares its origin
 * with every other page that gateway serves, and so shares that origin's localStorage and
 * sessionStorage: any of those pages can read what the site writes there and plant what it
 * reads. There a site page gets storage of its own in memory instead, gone when the page goes,
 * as a private window would have it. Elsewhere (a site's own name, a custom domain, the app)
 * nothing changes.
 *
 * Imported first by each site entry point, so it runs before any module that touches storage.
 * It replaces the two properties without reading them, so it also works where reading them
 * throws (a sandboxed page has an opaque origin).
 */

/**
 * True on a path gateway: a `bzz` segment anywhere in the page's own path. A gateway may answer
 * the same page at a spelling of that path the browser keeps as typed (`/%62zz/`, `//bzz/`,
 * `/BZZ/`, a prefix before it), so the path is decoded until it stops changing and compared
 * without case, and one that cannot be decoded counts as shared: wrongly shared costs a site
 * its cache, wrongly not shared costs its visitors' privacy.
 */
export function onSharedOrigin(pathname: string): boolean {
  let path = pathname;
  for (let round = 0; round < 5; round++) {
    let next: string;
    try { next = decodeURIComponent(path); } catch { return true; }
    if (next === path) return path.toLowerCase().split(/[\\/]/).includes("bzz");
    path = next;
  }
  return true;
}

/** A Storage kept in memory. */
export class MemoryStorage implements Storage {
  #items = new Map<string, string>();
  get length(): number { return this.#items.size; }
  key(index: number): string | null { return [...this.#items.keys()][index] ?? null; }
  getItem(key: string): string | null { return this.#items.get(String(key)) ?? null; }
  setItem(key: string, value: string): void { this.#items.set(String(key), String(value)); }
  removeItem(key: string): void { this.#items.delete(String(key)); }
  clear(): void { this.#items.clear(); }
  [name: string]: unknown;
}

/** Puts memory storage in place of the origin's on a path gateway. Returns whether it did. */
export function keepStorageOffSharedOrigin(win: Window & typeof globalThis = window): boolean {
  if (!onSharedOrigin(win.location.pathname)) return false;
  for (const name of ["localStorage", "sessionStorage"] as const) {
    Object.defineProperty(win, name, { value: new MemoryStorage(), configurable: true, enumerable: true, writable: false });
  }
  return true;
}

if (typeof window !== "undefined") keepStorageOffSharedOrigin();
