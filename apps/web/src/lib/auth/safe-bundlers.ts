/**
 * The public ERC-4337 bundlers a self-paid account change can go through (Phase 4c rules 4-5, Q8).
 * None is WoCo's: the two defaults are keyless public endpoints that served Base + EntryPoint v0.7
 * with open CORS when probed (2026-12-03). The person may reorder or remove them and add their own.
 *
 * A custom URL is the person's own secret (it may carry their API key in its path), so it is shown
 * by host only, never written to an error, a console line or anything sent to WoCo, and it is
 * removed at sign-out. It is only ever ADDED by the person typing it in settings - never from a
 * link, a query string, a QR code, a site's config or any server answer: a planted endpoint would
 * see every change and could hold them all back.
 */

export interface SafeBundler {
  url: string;
  /** Typed in by the person on this device (cleared at sign-out); false = one of the defaults. */
  custom: boolean;
}

export const DEFAULT_SAFE_BUNDLERS: readonly SafeBundler[] = Object.freeze([
  Object.freeze({ url: "https://public.pimlico.io/v2/8453/rpc", custom: false }),
  Object.freeze({ url: "https://api.candide.dev/public/v3/8453", custom: false }),
]);

export const SAFE_BUNDLERS_MAX = 5;
export const SAFE_BUNDLER_URL_MAX = 300;
const STORAGE_KEY = "woco:safe:8453:bundlers";

export const BUNDLER_URL_MESSAGE = "That isn't a service address WoCo can use. It must start with https:// and have no password or # in it.";
export const BUNDLER_LIST_FULL_MESSAGE = `You can list up to ${SAFE_BUNDLERS_MAX} services. Remove one first.`;

/** A typed URL this device will not use. */
export class BundlerUrlRefused extends Error {
  constructor(message: string = BUNDLER_URL_MESSAGE) {
    super(message);
    this.name = "BundlerUrlRefused";
  }
}

/** The URL as it will be used, or {@link BundlerUrlRefused}: https only, no userinfo, no fragment, short. */
export function checkBundlerUrl(raw: unknown): string {
  if (typeof raw !== "string") throw new BundlerUrlRefused();
  const typed = raw.trim();
  if (typed.length === 0 || typed.length > SAFE_BUNDLER_URL_MAX || /[\s\u0000-\u001f\u007f]/.test(typed)) throw new BundlerUrlRefused();
  let u: URL;
  try {
    u = new URL(typed);
  } catch {
    throw new BundlerUrlRefused();
  }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || typed.includes("#") || !u.hostname) throw new BundlerUrlRefused();
  const out = u.toString();
  if (out.length > SAFE_BUNDLER_URL_MAX) throw new BundlerUrlRefused();
  return out;
}

/** What the person sees for a bundler: its host only (a key in the path is never shown). */
export function bundlerHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
}

const isDefault = (url: string) => DEFAULT_SAFE_BUNDLERS.some((d) => d.url === url);

/** Add a typed URL to the end of `list` (refused when full, invalid, or already there). */
export function addCustomBundler(list: readonly SafeBundler[], typed: string): SafeBundler[] {
  const url = checkBundlerUrl(typed);
  if (list.length >= SAFE_BUNDLERS_MAX) throw new BundlerUrlRefused(BUNDLER_LIST_FULL_MESSAGE);
  if (list.some((b) => b.url === url)) return [...list];
  return [...list, { url, custom: !isDefault(url) }];
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * This device's list. Every stored entry is checked again (a foreign or old write is dropped,
 * never trusted); nothing usable stored = the defaults.
 */
export function loadSafeBundlers(store: Storage | null = storage()): SafeBundler[] {
  let raw: unknown = null;
  try {
    const s = store?.getItem(STORAGE_KEY);
    raw = s ? JSON.parse(s) : null;
  } catch {
    raw = null;
  }
  const out: SafeBundler[] = [];
  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (out.length >= SAFE_BUNDLERS_MAX) break;
      let url: string;
      try {
        url = checkBundlerUrl((e as { url?: unknown })?.url);
      } catch {
        continue;
      }
      if (out.some((b) => b.url === url)) continue;
      out.push({ url, custom: !isDefault(url) });
    }
  }
  return out.length > 0 ? out : DEFAULT_SAFE_BUNDLERS.map((b) => ({ ...b }));
}

export function saveSafeBundlers(list: readonly SafeBundler[], store: Storage | null = storage()): void {
  const kept = list.slice(0, SAFE_BUNDLERS_MAX).map((b) => ({ url: checkBundlerUrl(b.url), custom: !isDefault(b.url) }));
  try {
    store?.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    /* the tab still has its list */
  }
}

/** Sign-out: a shared device must not keep someone's own endpoint (it may hold their key). Defaults stay as ordered. */
export function clearCustomSafeBundlers(store: Storage | null = storage()): void {
  const left = loadSafeBundlers(store).filter((b) => !b.custom);
  try {
    if (left.length === 0) store?.removeItem(STORAGE_KEY);
    else store?.setItem(STORAGE_KEY, JSON.stringify(left));
  } catch {
    /* nothing more to do */
  }
}
