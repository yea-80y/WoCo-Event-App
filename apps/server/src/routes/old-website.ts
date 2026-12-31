/**
 * Pages and pictures of a website an organiser already has, fetched for their browser, which may not
 * read another site itself. Nothing is read, kept or logged here: the page goes back as text and the
 * browser finds the events in it.
 */
import { Hono, type Context } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuth } from "../middleware/auth.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { fetchPublicPage, PAGE_HEADERS, PageAddressError, PageTimeoutError, type PageFetchDeps, type PageRequest, type PublicPage } from "../lib/url/public-page-fetch.js";
import { pictureType } from "../lib/url/picture-type.js";

const ADDRESS_MAX = 2048;
/** A site builder's page is a megabyte or more, most of it the data its events are in. */
const PAGE_MAX_BYTES = 4 * 1024 * 1024;
const PICTURE_MAX_BYTES = 8 * 1024 * 1024;
/** At once, for everybody, and for one account and one internet address (accounts cost nothing): what bounds the memory these take. A place is held until its answer is taken. */
const AT_ONCE = 9;
const AT_ONCE_EACH = 3;
/** A reader slower than this is given up on. */
const SEND_MS = 20_000;
/** Divides by three, so that pieces of base64 join up. */
const PIECE = 48 * 1024;

/** Since the server started. Turned away: found every place taken, which one person cannot do. */
const counts = { open: 0, turnedAway: 0 };
export const oldWebsitesHealth = (): { open: number; turnedAway: number } => ({ ...counts });

/** The page's own say, in its header or its first kilobyte; else UTF-8. */
export function decodePage(body: Uint8Array, contentType: string): string {
  const said = /charset=["']?([\w-]{2,40})/i;
  const label = said.exec(contentType)?.[1] ?? said.exec(new TextDecoder("latin1").decode(body.subarray(0, 1024)))?.[1] ?? "utf-8";
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

/** JSON whose last field is long, written out as it is taken: a slow reader holds what was fetched, not two more copies of it. */
function* answerOf(data: Record<string, string>, field: string, length: number, piece: (from: number, to: number) => string): Generator<string> {
  yield `{"ok":true,"data":${JSON.stringify(data).slice(0, -1)},"${field}":"`;
  for (let i = 0; i < length; i += PIECE) yield piece(i, Math.min(i + PIECE, length));
  yield '"}}';
}

function sendHeld(pieces: Iterator<string>, release: () => void, sendMs: number): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout>;
  const end = () => { clearTimeout(timer); release(); };
  const body = new ReadableStream<Uint8Array>({
    start(out) { timer = setTimeout(() => { release(); out.error(new Error("not taken in time")); }, sendMs); },
    pull(out) {
      const next = pieces.next();
      if (!next.done) return out.enqueue(encoder.encode(next.value));
      end();
      out.close();
    },
    cancel: end,
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { "Content-Type": "application/json" } });
}

export function oldWebsiteRoutes(deps?: PageFetchDeps, sendMs = SEND_MS): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const pages = new SlidingWindowLimiter([{ limit: 20, windowMs: 60_000 }, { limit: 120, windowMs: 3_600_000 }]);
  const pictures = new SlidingWindowLimiter([{ limit: 120, windowMs: 60_000 }, { limit: 600, windowMs: 3_600_000 }]);
  let open = 0;
  const openFor = new Map<string, number>();
  const change = (keys: readonly string[], by: 1 | -1): void => {
    open += by;
    counts.open += by;
    for (const key of keys) {
      const now = (openFor.get(key) ?? 0) + by;
      if (now > 0) openFor.set(key, now); else openFor.delete(key);
    }
  };
  function hold(keys: readonly string[]): () => void {
    change(keys, 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      change(keys, -1);
    };
  }

  type Fetched = { page: PublicPage; release: () => void } | { refused: Response };
  async function get(c: Context<AppEnv>, limiter: SlidingWindowLimiter, request: PageRequest): Promise<Fetched> {
    const refuse = (error: string, status: 400 | 422 | 429 | 503): Fetched => ({ refused: c.json({ ok: false, error }, status) });
    let raw: unknown;
    try { raw = ((await c.req.json()) as { url?: unknown } | null)?.url; } catch { return refuse("Invalid JSON", 400); }
    if (typeof raw !== "string" || raw.length > ADDRESS_MAX || !URL.canParse(raw)) return refuse("Invalid URL", 400);
    const account = (c.get("parentAddress") as string).toLowerCase();
    const keys = [`account:${account}`, `from:${clientIp(c)}`];
    if (keys.some((key) => (openFor.get(key) ?? 0) >= AT_ONCE_EACH)) return refuse("Too many at once - try again in a little while", 429);
    if (open >= AT_ONCE) {
      counts.turnedAway++;
      return refuse("Busy - try again in a moment", 503);
    }
    if (!limiter.allow(account)) return refuse("Too many at once - try again in a little while", 429);
    const release = hold(keys);
    let kept = false;
    try {
      const page = await fetchPublicPage(new URL(raw), request, deps);
      if (page.status < 200 || page.status > 299) return refuse(`That website answered ${page.status}`, 422);
      if (!request.wantsType(page.contentType)) return refuse("That address is not the kind of page we can read", 422);
      kept = true;
      return { page, release };
    } catch (err) {
      if (err instanceof PageAddressError) return refuse(err.message, 400);
      return refuse(err instanceof PageTimeoutError ? "That website took too long to answer" : "That website could not be reached", 422);
    } finally {
      if (!kept) release();
    }
  }

  /** From here the answer gives the place back; until it is made, whatever goes wrong must. */
  function sent(got: { release: () => void }, make: () => Response): Response {
    try { return make(); } catch (err) { got.release(); throw err; }
  }

  routes.post("/page", requireAuth, async (c) => {
    const got = await get(c, pages, {
      timeoutMs: 12_000,
      maxBytes: PAGE_MAX_BYTES,
      wantsType: (type) => /^\s*(?:text\/html|application\/xhtml\+xml)/i.test(type),
      headers: PAGE_HEADERS,
    });
    if ("refused" in got) return got.refused;
    return sent(got, () => {
      const html = decodePage(got.page.body, got.page.contentType);
      return sendHeld(answerOf({ url: got.page.url }, "html", html.length, (from, to) => JSON.stringify(html.slice(from, to)).slice(1, -1)), got.release, sendMs);
    });
  });

  routes.post("/picture", requireAuth, async (c) => {
    const got = await get(c, pictures, {
      timeoutMs: 12_000,
      maxBytes: PICTURE_MAX_BYTES + 1,
      // What it is, its first bytes say; some hosts call every file a stream.
      wantsType: (type) => /^\s*(?:image\/|application\/octet-stream|binary\/)/i.test(type),
      headers: { ...PAGE_HEADERS, Accept: "image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1" },
    });
    if ("refused" in got) return got.refused;
    return sent(got, () => {
      const { body } = got.page;
      const type = body.length > PICTURE_MAX_BYTES ? null : pictureType(body);
      if (!type) {
        got.release();
        return c.json({ ok: false, error: body.length > PICTURE_MAX_BYTES ? "That picture is too large" : "That is not a picture we can use" }, 422);
      }
      // As text inside JSON, so nothing a stranger's server sends is ever served from our address as a file.
      const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
      return sendHeld(answerOf({ type }, "base64", bytes.length, (from, to) => bytes.toString("base64", from, to)), got.release, sendMs);
    });
  });

  return routes;
}
