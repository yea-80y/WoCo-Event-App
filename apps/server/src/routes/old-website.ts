/**
 * Pages and pictures of a website an organiser already has, fetched for their browser, which may not
 * read another site itself. Nothing is read, kept or logged here: the page goes back as text and the
 * browser finds the events in it.
 */
import { Hono, type Context } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuth } from "../middleware/auth.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { fetchPublicPage, PAGE_HEADERS, PageAddressError, PageTimeoutError, type PageFetchDeps, type PageRequest, type PublicPage } from "../lib/url/public-page-fetch.js";
import { pictureType } from "../lib/url/picture-type.js";

const ADDRESS_MAX = 2048;
/** A site builder's page is a megabyte or more, most of it the data its events are in. */
const PAGE_MAX_BYTES = 4 * 1024 * 1024;
const PICTURE_MAX_BYTES = 8 * 1024 * 1024;
/** At once, for everybody: what bounds the memory these take. */
const AT_ONCE = 6;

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

export function oldWebsiteRoutes(deps?: PageFetchDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const pages = new SlidingWindowLimiter([{ limit: 20, windowMs: 60_000 }, { limit: 120, windowMs: 3_600_000 }]);
  const pictures = new SlidingWindowLimiter([{ limit: 120, windowMs: 60_000 }, { limit: 600, windowMs: 3_600_000 }]);
  let open = 0;

  type Fetched = { page: PublicPage } | { refused: Response };
  async function get(c: Context<AppEnv>, limiter: SlidingWindowLimiter, request: PageRequest): Promise<Fetched> {
    const refuse = (error: string, status: 400 | 422 | 429 | 503): Fetched => ({ refused: c.json({ ok: false, error }, status) });
    let raw: unknown;
    try { raw = ((await c.req.json()) as { url?: unknown } | null)?.url; } catch { return refuse("Invalid JSON", 400); }
    if (typeof raw !== "string" || raw.length > ADDRESS_MAX || !URL.canParse(raw)) return refuse("Invalid URL", 400);
    if (!limiter.allow((c.get("parentAddress") as string).toLowerCase())) return refuse("Too many at once - try again in a little while", 429);
    if (open >= AT_ONCE) return refuse("Busy - try again in a moment", 503);
    open++;
    try {
      const page = await fetchPublicPage(new URL(raw), request, deps);
      if (page.status < 200 || page.status > 299) return refuse(`That website answered ${page.status}`, 422);
      if (!request.wantsType(page.contentType)) return refuse("That address is not the kind of page we can read", 422);
      return { page };
    } catch (err) {
      if (err instanceof PageAddressError) return refuse(err.message, 400);
      return refuse(err instanceof PageTimeoutError ? "That website took too long to answer" : "That website could not be reached", 422);
    } finally {
      open--;
    }
  }

  routes.post("/page", requireAuth, async (c) => {
    const got = await get(c, pages, {
      timeoutMs: 12_000,
      maxBytes: PAGE_MAX_BYTES,
      wantsType: (type) => /^\s*(?:text\/html|application\/xhtml\+xml)/i.test(type),
      headers: PAGE_HEADERS,
    });
    if ("refused" in got) return got.refused;
    return c.json({ ok: true, data: { url: got.page.url, html: decodePage(got.page.body, got.page.contentType) } });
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
    const { body } = got.page;
    if (body.length > PICTURE_MAX_BYTES) return c.json({ ok: false, error: "That picture is too large" }, 422);
    const type = pictureType(body);
    if (!type) return c.json({ ok: false, error: "That is not a picture we can use" }, 422);
    // As text inside JSON, so nothing a stranger's server sends is ever served from our address as a file.
    return c.json({ ok: true, data: { type, base64: Buffer.from(body).toString("base64") } });
  });

  return routes;
}
