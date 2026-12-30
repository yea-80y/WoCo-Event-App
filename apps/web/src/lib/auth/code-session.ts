/**
 * A recovery's own requests (two doors PR 4). Getting back in with a code needs the server three times before anyone is
 * signed in: to store the account's key ring, to keep the new passkey's device record, and to pay for the change. The
 * server takes any key the chain lists on the account, so the code's owner key signs a session for exactly that.
 *
 * A code is a way back in, not a way to sign in: this session is never stored, never the app's own (`api/client.ts`
 * knows nothing of it), and ends by itself in {@link CODE_SESSION_MS}.
 */
import { AuthErrorCode, type ApiResponse } from "@woco/shared";
import { apiBase, safeJson } from "../api/http.js";
import { requestSessionDelegation } from "./session-delegation.js";
import { memorySessionHeaders } from "./session-headers.js";
import { createLocalSigner } from "./signers/local-signer.js";

export const CODE_SESSION_MS = 10 * 60_000;
export const CODE_CLOCK_MESSAGE = "This device's clock is wrong, so WoCo can't take the change. Turn on automatic date and time in its settings, then try again.";

export interface CodeSession {
  /** Throws when no answer came back; every answer, a refusal too, is returned. */
  post<T>(path: string, body: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<ApiResponse<T>>;
}

/** `ownerKey` and `address`: the code's own key, listed on `account`. */
export async function openCodeSession(
  who: { account: string; ownerKey: string; address: string },
  io: { base?: string; doFetch?: typeof fetch } = {},
): Promise<CodeSession> {
  const session = await requestSessionDelegation(who.account, createLocalSigner(who.ownerKey, async () => true), who.address, {
    persist: false,
    lifetimeMs: CODE_SESSION_MS,
  });
  const doFetch = io.doFetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  return {
    async post<T>(path: string, body: Record<string, unknown>, opts: { timeoutMs?: number } = {}) {
      const text = JSON.stringify(body);
      const headers = await memorySessionHeaders(session, "POST", path, text);
      const res = await doFetch(`${io.base ?? apiBase}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: text,
        ...(opts.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(opts.timeoutMs) }),
      });
      const answer = await safeJson<T>(res);
      return !answer.ok && answer.code === AuthErrorCode.SESSION_CLOCK_SKEW ? { ...answer, error: CODE_CLOCK_MESSAGE } : answer;
    },
  };
}
