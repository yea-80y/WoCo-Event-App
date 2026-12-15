/**
 * The browser's client for the Safe gas routes (`/api/safe-op/*`) and the refresh
 * (`/api/auth/safe-refresh`), Phase 5b2. DARK until the reset wires the live account env.
 *
 * The server only decides whether WoCo pays and relays the op (owner 12-04: nothing on the server that
 * needn't be there). So only two requests carry a session: the sponsor (who is asking WoCo to pay) and
 * the refresh (whose account to re-read). Send and receipt carry none: a device whose record was just
 * revoked - its own passkey's removal - can still hand over the op it signed and watch it land.
 *
 * Every request answers with an envelope, never a throw: a request that never reached the server has
 * no `status` and no `code`, and the transport reads that as "unavailable" (WoCo may be down). A
 * session that could not be made is the one throw that is not that: it answers SESSION_INVALID.
 */

import { AuthErrorCode, type ApiResponse } from "@woco/shared/types";
import { SAFE_REFRESH_REFUSALS, type SafeRefreshRefusal } from "@woco/shared/safe/op-codes";
import type { AuthRequestOptions, RequestSigningOptions } from "../auth/request-session.js";
import type { SafeRefreshAnswer } from "../auth/safe-co-owner-flows.js";
import type { SafeOpApi, SafeSponsorAnswer } from "../auth/safe-op-transport.js";
import { get, post } from "./http.js";
import { NotAuthenticatedError } from "./not-authenticated.js";

/** The server waits on the bundler for a send; past this the op's outcome is read from the chain instead. */
export const SAFE_SEND_TIMEOUT_MS = 30_000;
export const SAFE_RECEIPT_TIMEOUT_MS = 10_000;
/**
 * A sponsor ask gives up inside the server's 30 s repeat window (`SAFE_SPONSOR_LIMITS.repeatWindowMs`): the next ask
 * then gets the answer already signed, never a fresh signature after a hung one ran the op's minutes down.
 */
export const SAFE_SPONSOR_TIMEOUT_MS = 20_000;

const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const UNREACHED = "Couldn't reach WoCo - check your connection and try again.";

/** How the routes are reached: `authPost` signs with the session; `post` and `get` carry none. */
export interface SafeOpIo {
  authPost<T>(path: string, body: Record<string, unknown>, opts?: AuthRequestOptions): Promise<ApiResponse<T>>;
  post<T>(path: string, body: Record<string, unknown>, timeoutMs: number): Promise<ApiResponse<T>>;
  get<T>(path: string, timeoutMs: number): Promise<ApiResponse<T>>;
}

async function envelope<T>(request: () => Promise<ApiResponse<T>>): Promise<ApiResponse<T>> {
  try {
    return await request();
  } catch (e) {
    // No session could be made (client.ts), answered as client.ts answers it on its own retry: a refusal
    // with the auth code, never "WoCo is down" (which would offer to pay, or keep a refresh asking).
    if (e instanceof NotAuthenticatedError) {
      return { ok: false, error: "Your session has expired. Please sign in again to continue.", code: AuthErrorCode.SESSION_INVALID, status: 403 };
    }
    return { ok: false, error: UNREACHED };
  }
}

export function safeOpApi(io: SafeOpIo): SafeOpApi {
  return {
    sponsor: (body) => envelope(() => io.authPost<SafeSponsorAnswer>("/api/safe-op/sponsor", body, { timeoutMs: SAFE_SPONSOR_TIMEOUT_MS })),
    send: (body) => envelope(() => io.post<{ userOpHash: string }>("/api/safe-op/send", body, SAFE_SEND_TIMEOUT_MS)),
    receipt: (userOpHash) => {
      const hash = typeof userOpHash === "string" ? userOpHash.toLowerCase() : "";
      // The hash is a path segment: nothing else is ever put there.
      if (!HASH.test(hash)) return Promise.resolve({ ok: false, error: "Not an op hash", code: "bad_request" });
      return envelope(() => io.get<{ success: boolean; block: number } | null>(`/api/safe-op/receipt/${hash}`, SAFE_RECEIPT_TIMEOUT_MS));
    },
  };
}

/**
 * Each refresh refusal of the shared union, as `refreshUntilSeen` acts on it: "error" is retried,
 * "refused" ends the wait (a retry cannot fix a bad request or a session that is not an owner's).
 */
export const REFRESH_REFUSAL_ANSWER: Readonly<Record<SafeRefreshRefusal, "error" | "refused">> = Object.freeze({
  bad_request: "refused",
  bad_min_block: "refused",
  not_safe_owner_session: "refused",
  not_safe: "refused",
  rate_limited: "error",
  chain_unavailable: "error",
});

const isRefreshRefusal = (code: string): code is SafeRefreshRefusal => (SAFE_REFRESH_REFUSALS as readonly string[]).includes(code);

/** A read answer, or null when it is not one: a malformed read is never taken as "removal seen". */
function readAnswer(data: unknown): { block: number; owners: string[] } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as { block?: unknown; owners?: unknown };
  if (typeof d.block !== "number" || !Number.isSafeInteger(d.block) || d.block < 0 || !Array.isArray(d.owners)) return null;
  const owners: string[] = [];
  for (const o of d.owners) {
    const k = typeof o === "string" ? o.toLowerCase() : "";
    if (!ADDRESS.test(k)) return null;
    owners.push(k);
  }
  return { block: d.block, owners };
}

/**
 * `POST /api/auth/safe-refresh` with `minBlock` = the block the change landed in (the 5a sign-off: without
 * it a lagging replica's honest old answer is a read). `refreshUntilSeen` still compares the owners itself.
 */
export async function safeRefresh(io: SafeOpIo, minBlock: number, opts?: RequestSigningOptions): Promise<SafeRefreshAnswer> {
  if (typeof minBlock !== "number" || !Number.isSafeInteger(minBlock) || minBlock < 0) throw new Error("safe refresh: minBlock must be a block number");
  const r = await envelope(() => io.authPost<unknown>("/api/auth/safe-refresh", { minBlock }, opts));
  if (r.ok) return r.data === "behind" ? "behind" : (readAnswer(r.data) ?? "error");
  if (typeof r.code === "string" && isRefreshRefusal(r.code)) return REFRESH_REFUSAL_ANSWER[r.code];
  // No answer from the server, or a proxy's error page: the read is unknown, so wait and ask again.
  if (r.status === undefined || r.status === 429 || r.status >= 500) return "error";
  return "refused";
}

/**
 * The app's binding. `client.ts` (and with it the auth store) is loaded only by the two requests that
 * carry a session, on use.
 */
export function liveSafeOpIo(): SafeOpIo {
  return {
    authPost: async (path, body, opts) => (await import("./client.js")).authPost(path, body, undefined, opts),
    post: (path, body, timeoutMs) => post(path, body, undefined, { timeoutMs }),
    get: (path, timeoutMs) => get(path, undefined, { timeoutMs }),
  };
}
