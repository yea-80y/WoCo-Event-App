/**
 * Sending a finished website to somebody else, and opening one (`@woco/shared/site/sent-site`).
 * The pictures go along: one kept on this device from here, one already stored from where it is.
 */
import { eachSiteImage, type ApiResponse, type Site } from "@woco/shared";
import { readSentSite, SENT_SITE_DAYS, SENT_SITE_LIMITS, SENT_SITE_ROUTE, sentPhoto, type SentDesign, type SentSite } from "@woco/shared/site/sent-site";
import { sentSiteKeys } from "@woco/shared/site/sent-site-keys";
import { buildEnv } from "../../build-env.js";
import { heldPhoto, holdBlob, isHeld, loadHeldPhotos } from "./held-photos.svelte.js";

/** What reaches the network (`sent-live.ts`). */
export interface SentCarrier {
  send: (id: string, n: number, box: string) => Promise<ApiResponse<{ until: number | null }>>;
  fetch: (id: string, n: number) => Promise<ApiResponse<{ box: string }>>;
  /** Takes back what was sent of one that will not be finished. */
  drop: (id: string) => Promise<unknown>;
  /** A photo already stored under its Swarm address. */
  stored: (ref: string) => Promise<Blob>;
}
type Said = (done: number, of: number) => void;

const AT_ONCE = 3;
const TRIES = 3;

/** Its message is for the person. `final`: trying the same again cannot help. */
export class SentSiteError extends Error {
  constructor(message: string, readonly final = false) { super(message); }
}

/** Runs `work` for 1..count, a few at a time; the first failure ends it. */
async function each(count: number, work: (n: number) => Promise<void>): Promise<void> {
  let next = 1;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, count) }, async () => {
    while (next <= count && !failed) {
      const n = next++;
      try { await work(n); } catch (err) { failed = true; throw err; }
    }
  }));
}

/** A dropped connection is tried again; an answer is an answer. */
async function patiently<T>(ask: () => Promise<T & { status?: number }>): Promise<T & { status?: number }> {
  for (let tried = 1; ; tried++) {
    try {
      const res = await ask();
      if (res.status !== undefined || tried >= TRIES) return res;
    } catch (err) {
      if (tried >= TRIES) throw err;
    }
    await new Promise((r) => setTimeout(r, tried * 1_000));
  }
}

/** What goes, with its pictures numbered, and which they are. */
export function packSite(site: Site): { packed: SentSite; refs: string[] } {
  const copy = JSON.parse(JSON.stringify(site)) as Site;
  const refs: string[] = [];
  eachSiteImage(copy, (ref) => {
    if (!refs.includes(ref)) refs.push(ref);
    return sentPhoto(refs.indexOf(ref) + 1);
  });
  if (refs.length > SENT_SITE_LIMITS.photos) throw new SentSiteError(`A link can carry ${SENT_SITE_LIMITS.photos} photos and this website has ${refs.length}. Take some out, and add them after it is published.`);
  // Read as the other side will, so what is sent is what they get, and nothing else leaves this device.
  const packed = readSentSite({ v: 1, photos: refs.length, templateId: copy.templateId, theme: copy.theme, nav: copy.nav, pages: copy.pages, outsideEvents: copy.outsideEvents });
  if (!packed) throw new SentSiteError("This website can't be sent: it has no home page, or its colours could not be read.");
  return { packed, refs };
}

async function photoBytes(ref: string, carrier: SentCarrier): Promise<Uint8Array> {
  const blob = isHeld(ref) ? heldPhoto(ref) : await carrier.stored(ref).catch(() => {
    throw new SentSiteError("One of the photos could not be read just now. Please try again in a moment.");
  });
  if (!blob) throw new SentSiteError("A photo on this website is no longer on this device. Remove it, add it again, then make the link.");
  if (blob.size > SENT_SITE_LIMITS.photoBytes) throw new SentSiteError("One of the photos is too big to send. Add a smaller copy of it, then make the link.");
  return new Uint8Array(await blob.arrayBuffer());
}

export interface Sent { link: string; id: string; until: number }

/** Seals and stores it piece by piece, the design last. `said` hears how many pictures are on their way, of how many. */
export async function sendSite(site: Site, carrier: SentCarrier, said: Said = () => {}): Promise<Sent> {
  const { packed, refs } = packSite(site);
  const { sealPiece } = await import("./sent-box.js");
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  const { id, key } = sentSiteKeys(secret);
  await loadHeldPhotos(site);

  const send = async (n: number, bytes: Uint8Array): Promise<number | null> => {
    const box = await sealPiece(key, n, bytes);
    const res = await patiently(() => carrier.send(id, n, box));
    // Already there: the answer to an earlier try was lost on the way.
    if (!res.ok && res.code !== "SENT_ALREADY") throw new SentSiteError(res.error ?? "This website could not be sent. Please try again.");
    return res.data?.until ?? null;
  };
  const design = new TextEncoder().encode(JSON.stringify({ v: 1, photos: packed.photos, ...packed.design }));
  if (design.length > SENT_SITE_LIMITS.designChars) throw new SentSiteError("This website is too long to send as one link.");
  let done = 0, total = 0;
  said(0, refs.length);
  try {
    await each(refs.length, async (n) => {
      const bytes = await photoBytes(refs[n - 1]!, carrier);
      total += bytes.length;
      if (total > SENT_SITE_LIMITS.bytes * 0.95) throw new SentSiteError("This website's photos are too big to send as one link. Take some out, and add them after it is published.");
      await send(n, bytes);
      said(++done, refs.length);
    });
    const until = (await send(0, design)) ?? Date.now() + SENT_SITE_DAYS * 24 * 60 * 60_000;
    const app = buildEnv(() => import.meta.env.VITE_APP_URL as string | undefined) ?? "https://woco.eth.limo";
    return { link: `${app}/#${SENT_SITE_ROUTE}/${secret}`, id, until };
  } catch (err) {
    if (total > 0) void carrier.drop(id).catch(() => undefined);
    throw err;
  }
}

/** What a picture is, from its first bytes; null for anything else, an SVG included: that one can hold a program. */
export function pictureTypeOf(b: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length < 16) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return /^ftypavi[fs]$/.test(ascii(4, 12)) ? "image/avif" : null;
}

const GONE = "This link has run out, or was turned off. Ask the person who sent it for a new one.";
const BROKEN = "This link is not whole. Ask the person who sent it to send it again.";

/** Fetches a sent website and keeps its pictures on this device. Publishes, signs and stores nothing anywhere else. */
export async function openSent(secret: string, carrier: SentCarrier, said: Said = () => {}): Promise<{ design: SentDesign; partial: boolean }> {
  const { id, key } = sentSiteKeys(secret);
  const { openPiece } = await import("./sent-box.js");
  const piece = async (n: number): Promise<Uint8Array<ArrayBuffer>> => {
    const res = await patiently(() => carrier.fetch(id, n)).catch(() => null);
    if (res?.code === "SENT_GONE") throw new SentSiteError(GONE, true);
    if (!res?.ok || typeof res.data?.box !== "string") throw new SentSiteError("The website could not be loaded. Check your connection and try again.");
    const bytes = await openPiece(key, n, res.data.box);
    if (!bytes) throw new SentSiteError(BROKEN, true);
    return bytes;
  };
  const text = new TextDecoder().decode(await piece(0));
  let raw: unknown = null;
  // Held to the sender's own limit: a longer one would take the room every design on this device shares.
  if (text.length <= SENT_SITE_LIMITS.designChars) try { raw = JSON.parse(text); } catch { /* not whole */ }
  const read = readSentSite(raw);
  if (!read) throw new SentSiteError(BROKEN, true);

  const came = new Map<string, Blob>();
  let done = 0;
  said(0, read.photos);
  await each(read.photos, async (n) => {
    const bytes = await piece(n);
    const type = bytes.length <= SENT_SITE_LIMITS.photoBytes ? pictureTypeOf(bytes) : null;
    if (type) came.set(sentPhoto(n), new Blob([bytes], { type }));
    said(++done, read.photos);
  });
  // Kept all at once, when everything is here: a photo that waits for the rest belongs to no design
  // yet, and the builder opened in another tab clears those away.
  const held = new Map<string, string>();
  await Promise.all([...came].map(async ([n, blob]) => {
    held.set(n, await holdBlob(blob).catch((err: Error) => { throw new SentSiteError(err.message); }));
  }));
  eachSiteImage(read.design as Site, (ref) => held.get(ref) ?? "");
  return { design: withoutEmpty(read.design), partial: read.partial || came.size < read.photos };
}

/** A gallery photo or a logo that was not a picture leaves no hole. */
function withoutEmpty(design: SentDesign): SentDesign {
  if (!design.theme.logoSwarmRef) delete design.theme.logoSwarmRef;
  for (const page of design.pages) for (const s of page.sections) if (s.type === "gallery") s.images = s.images.filter((i) => i.ref);
  return design;
}
