/**
 * Fetch a web page whose address a caller chose, without letting that address
 * point the server at its own network.
 *
 * `fetch()` cannot do this: it resolves the name itself, so a check made before the
 * call says nothing about the address it then connects to, and it follows redirects
 * unchecked. Here the check sits in the connection's own `lookup`, so the address
 * judged IS the address used, and every redirect goes through it again.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable, pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { readPrefix } from "../http/read-capped.js";
import { isPublicAddress } from "./public-address.js";

const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * An address we will not read. One message for "not public" and "no such name":
 * telling them apart would let a caller map which internal names exist.
 */
export class PageAddressError extends Error {
  constructor(message = "No public web page was found at that address") {
    super(message);
    this.name = "PageAddressError";
  }
}

export class PageTimeoutError extends Error {
  constructor() {
    super("The page took too long to respond");
    this.name = "PageTimeoutError";
  }
}

type LookupAll = (
  hostname: string,
  options: { all: true; family?: number | "IPv4" | "IPv6"; hints?: number },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

/** Injected by tests only, to serve pages from a loopback server. */
export interface PageFetchDeps {
  lookup: LookupAll;
  permitsAddress(address: string): boolean;
  permitsPort(url: URL): boolean;
}

const LIVE: PageFetchDeps = {
  lookup: dnsLookup,
  permitsAddress: isPublicAddress,
  // URL drops a scheme's default port, so "" is 80 or 443. Any other port is a service, not a page.
  permitsPort: (url) => url.port === "",
};

/** Browser-like: some hosts (Eventbrite, Fatsoma) leave an event's data out for anything else. */
export const PAGE_HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
};

export interface PublicPage {
  /** Where the redirects ended: what the page's own links are relative to. */
  url: string;
  status: number;
  contentType: string;
  /** Empty unless the answer was a success of a wanted type. */
  body: Uint8Array;
}

export interface PageRequest {
  /** For the whole exchange: name lookup, every redirect and the body. */
  timeoutMs: number;
  /** The first this many bytes, after decompression; the rest is never read. */
  maxBytes: number;
  headers: Record<string, string>;
  wantsType(contentType: string): boolean;
}

export async function fetchPublicPage(target: URL, request: PageRequest, deps: PageFetchDeps = LIVE): Promise<PublicPage> {
  const signal = AbortSignal.timeout(request.timeoutMs);
  try {
    let url = target;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await open(url, request.headers, signal, deps);
      const status = res.statusCode ?? 0;
      const location = REDIRECTS.has(status) ? res.headers.location : undefined;
      if (location !== undefined) {
        res.destroy();
        if (!URL.canParse(location, url)) throw new PageAddressError();
        url = new URL(location, url);
        continue;
      }
      const contentType = res.headers["content-type"] ?? "";
      if (status < 200 || status > 299 || !request.wantsType(contentType)) {
        res.destroy();
        return { url: url.href, status, contentType, body: new Uint8Array(0) };
      }
      return { url: url.href, status, contentType, body: await readStart(res, request.maxBytes) };
    }
    throw new PageAddressError("That address redirects too many times");
  } catch (err) {
    if (signal.aborted) throw new PageTimeoutError();
    throw err;
  }
}

function open(url: URL, headers: Record<string, string>, signal: AbortSignal, deps: PageFetchDeps): Promise<IncomingMessage> {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new PageAddressError("Only http/https addresses are allowed");
  if (url.username || url.password || !deps.permitsPort(url)) throw new PageAddressError();
  // A literal address never reaches `lookup`, so it is judged here.
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal) && !deps.permitsAddress(literal)) throw new PageAddressError();

  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(url, {
      signal,
      // Never a pooled connection: one opened elsewhere in the process was not checked here.
      agent: false,
      headers: { ...headers, "Accept-Encoding": "gzip, deflate, br" },
      lookup: checkedLookup(deps),
    });
    req.on("response", (res) => {
      // The deadline can fire while nothing is reading; the reader reports it.
      res.on("error", () => {});
      resolve(res);
    });
    req.on("error", reject);
    // A 101 answer closes the request with neither a response nor an error. After either, this does nothing.
    req.on("close", () => reject(new Error("the connection closed before the page answered")));
    req.end();
  });
}

/** Resolves a name for one connection, refusing it when ANY of its addresses is not public. */
function checkedLookup(deps: PageFetchDeps): LookupFunction {
  return (hostname, options, callback) => {
    deps.lookup(hostname, { family: options.family, hints: options.hints, all: true }, (err, addresses) => {
      if (err || addresses.length === 0 || !addresses.every((a) => deps.permitsAddress(a.address))) {
        callback(new PageAddressError(), "", 0);
      } else if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0]!.address, addresses[0]!.family);
      }
    });
  };
}

/** The first `maxBytes` of a body, counted after decompression: a small file can unpack to gigabytes. */
async function readStart(res: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  try {
    return await readPrefix(new Response(Readable.toWeb(decompressed(res)) as ReadableStream<Uint8Array>), maxBytes);
  } finally {
    res.destroy();
  }
}

function decompressed(res: IncomingMessage): Readable {
  const encoding = (res.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding === "" || encoding === "identity") return res;
  const unpack =
    encoding === "gzip" || encoding === "x-gzip" ? createGunzip()
    : encoding === "br" ? createBrotliDecompress()
    : encoding === "deflate" ? createInflate()
    : null;
  if (!unpack) throw new Error(`Unsupported content encoding: ${encoding.slice(0, 40)}`);
  // The callback only stops a failure being unhandled: whoever reads `unpack` gets it.
  return pipeline(res, unpack, () => {});
}
