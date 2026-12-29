import type { Site } from "@woco/shared";

/**
 * Photos added to a website before they can be uploaded. The server takes a site photo only
 * from a Stripe-verified organiser, so until then the picture waits in this browser under a
 * `held:` reference that stands where its Swarm reference will go. Publish uploads each one
 * and puts the real reference in (`uploadHeldPhotos`); a held reference never leaves the
 * device except inside the builder's own preview.
 */
const PREFIX = "held:";
const DB = "woco-held-photos";
const STORE = "photos";

export const isHeld = (ref: string | null | undefined): ref is string => typeof ref === "string" && ref.startsWith(PREFIX);

/** Held reference -> an address this page can draw. */
const urls = $state<Record<string, string>>({});
const blobs = new Map<string, Blob>();

function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      // Resolved on the commit: a full disk fails the transaction after the request succeeded.
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = () => { db.close(); reject(tx.error ?? req.error); };
    };
  });
}

function show(ref: string, blob: Blob): void {
  blobs.set(ref, blob);
  urls[ref] ??= URL.createObjectURL(blob);
}

function toBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  const type = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? "image/jpeg";
  return new Blob([Uint8Array.from(atob(dataUrl.slice(comma + 1)), (c) => c.charCodeAt(0))], { type });
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Keeps a photo on this device and returns the reference to put in the site. */
export async function holdPhoto(dataUrl: string): Promise<string> {
  const ref = `${PREFIX}${crypto.randomUUID()}`;
  const blob = toBlob(dataUrl);
  try {
    await store("readwrite", (s) => s.put(blob, ref));
  } catch {
    throw new Error("This browser couldn't keep the photo. Free up some space and try again.");
  }
  show(ref, blob);
  return ref;
}

/** Calls `visit` with every image reference in the site; a returned string replaces it. */
function eachRef(site: Site, visit: (ref: string) => string | void): void {
  const swap = <K extends string>(o: { [k in K]?: string }, k: K) => {
    const ref = o[k];
    const put = ref ? visit(ref) : undefined;
    // Written only when replaced: a read inside a $derived must not write to the site.
    if (put !== undefined) o[k] = put as (typeof o)[K];
  };
  swap(site.theme, "logoSwarmRef");
  for (const page of site.pages) {
    for (const s of page.sections) {
      if (s.type === "hero") swap(s, "bgImageRef");
      else if (s.type === "image") swap(s, "ref");
      else if (s.type === "gallery") for (const img of s.images) swap(img, "ref");
    }
  }
}

export function heldRefs(site: Site): string[] {
  const out = new Set<string>();
  eachRef(site, (ref) => { if (isHeld(ref)) out.add(ref); });
  return [...out];
}

/** Reads an opened draft's photos back, so they draw. */
export async function loadHeldPhotos(site: Site): Promise<void> {
  await Promise.all(heldRefs(site).filter((r) => !blobs.has(r)).map(async (ref) => {
    const blob = await store<Blob | undefined>("readonly", (s) => s.get(ref)).catch(() => undefined);
    if (blob) show(ref, blob);
  }));
}

/** Where to draw an image from in the builder: the held copy, or its stored one. */
export const builderImageUrl = (gatewayUrl: string, ref: string): string =>
  isHeld(ref) ? (urls[ref] ?? "") : `${gatewayUrl}/bytes/${ref}`;

/** The pictures a preview needs sent beside the site. Read through `urls`, so one that loads later is sent too. */
export function previewPhotos(site: Site): Record<string, Blob> {
  return Object.fromEntries(heldRefs(site).filter((ref) => urls[ref]).map((ref) => [ref, blobs.get(ref)!]));
}

/**
 * Uploads every held photo in the site and puts the real references in. Each is swapped as it
 * lands, so a retry after a failure sends only what is left.
 */
export async function uploadHeldPhotos(site: Site, upload: (dataUrl: string) => Promise<string>): Promise<void> {
  await loadHeldPhotos(site);
  for (const held of heldRefs(site)) {
    const blob = blobs.get(held);
    if (!blob) throw new Error("A photo on this site is no longer on this device. Remove it, add it again, then publish.");
    const ref = await upload(await toDataUrl(blob));
    eachRef(site, (r) => (r === held ? ref : undefined));
  }
}

/** Deletes photos no draft uses any more. `draftText` null = drafts unreadable, so nothing is deleted. */
export async function forgetUnusedPhotos(draftText: string | null): Promise<void> {
  if (draftText === null) return;
  const all = await store("readonly", (s) => s.getAllKeys()).catch(() => []);
  for (const key of all) {
    if (typeof key === "string" && !draftText.includes(key)) await store("readwrite", (s) => s.delete(key)).catch(() => undefined);
  }
}
