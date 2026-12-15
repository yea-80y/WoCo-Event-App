/**
 * One JSON-RPC call over plain `fetch`, bounded: a timeout, a body cap read before parsing, and
 * errors that never carry the URL (Phase 4 rule 29). Pimlico's endpoint holds its API key in the
 * query string, so any error that printed the URL would print the key; viem's transport does,
 * which is why the sponsorship never goes through it.
 */

export class JsonRpcError extends Error {
  constructor(
    message: string,
    /** "network" (no answer), "http" (a status), "rpc" (a JSON-RPC error), "shape" (an answer we cannot use). */
    readonly kind: "network" | "http" | "rpc" | "shape",
    readonly code?: number,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export interface JsonRpcOptions {
  timeoutMs: number;
  maxBytes: number;
  /** Removed from every message this call throws (a key in the URL or an echoed body). */
  secret?: string;
  doFetch?: typeof fetch;
  /** Cloudflare refuses some library defaults (403 "error code: 1010"): always say who we are. */
  userAgent?: string;
}

let nextId = 0;

function scrub(text: string, secret?: string): string {
  return secret ? text.split(secret).join("<key>") : text;
}

async function readCapped(resp: Response, maxBytes: number): Promise<string> {
  if (Number(resp.headers.get("content-length") ?? 0) > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    throw new JsonRpcError("answer larger than allowed", "shape");
  }
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new JsonRpcError("answer larger than allowed", "shape");
    }
    parts.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function jsonRpc(url: string, method: string, params: unknown[], opts: JsonRpcOptions): Promise<unknown> {
  const doFetch = opts.doFetch ?? fetch;
  let resp: Response;
  try {
    resp = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": opts.userAgent ?? "woco-server/1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
      signal: AbortSignal.timeout(opts.timeoutMs),
      // A redirect would carry the key's URL somewhere we did not choose (Fable 12-03).
      redirect: "error",
    });
  } catch (err) {
    const name = (err as Error)?.name;
    throw new JsonRpcError(`${method}: ${name === "TimeoutError" ? "timed out" : "no answer"}`, "network");
  }
  let text: string;
  try {
    text = await readCapped(resp, opts.maxBytes);
  } catch (err) {
    if (err instanceof JsonRpcError) throw new JsonRpcError(`${method}: ${err.message}`, err.kind);
    throw new JsonRpcError(`${method}: the answer broke off`, "network");
  }
  // Scrub BEFORE cutting: a cut through the key would leave part of it (Fable 12-03).
  if (!resp.ok) throw new JsonRpcError(`${method}: HTTP ${resp.status} ${scrub(text, opts.secret).slice(0, 200)}`, "http", resp.status);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new JsonRpcError(`${method}: not JSON`, "shape");
  }
  const r = body as { result?: unknown; error?: { code?: unknown; message?: unknown } };
  if (r && typeof r === "object" && r.error) {
    const code = typeof r.error.code === "number" ? r.error.code : undefined;
    const msg = typeof r.error.message === "string" ? r.error.message : "error";
    throw new JsonRpcError(`${method}: ${scrub(msg, opts.secret).slice(0, 300)}`, "rpc", code);
  }
  if (!r || typeof r !== "object" || !("result" in r)) throw new JsonRpcError(`${method}: no result`, "shape");
  return r.result;
}
