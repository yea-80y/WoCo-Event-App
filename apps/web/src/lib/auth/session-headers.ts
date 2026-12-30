/**
 * The auth headers for one request signed by a session held in memory only: the added-passkey verdict (#746), which
 * asks before a sign-in is stored, and a recovery's requests (two doors PR 4), whose session is never stored at all.
 * A signed-in account's requests go through `api/client.ts`, which also knows how to renew its session.
 */
import type { SessionDelegation } from "@woco/shared";
import { requestChallenge, sha256Hex } from "./request-challenge.js";

export interface MemorySession {
  delegation: SessionDelegation;
  sessionPrivateKey: string;
}

/** `body`: the exact text sent, "" for none. */
export async function memorySessionHeaders(s: MemorySession, method: string, path: string, body: string): Promise<Record<string, string>> {
  const { Wallet } = await import("ethers");
  const session = new Wallet(s.sessionPrivateKey);
  const nonce = crypto.randomUUID();
  const timestamp = Date.now().toString();
  const signature = await session.signMessage(requestChallenge(method, path, timestamp, nonce, await sha256Hex(body)));
  return {
    "X-Session-Address": session.address,
    "X-Session-Delegation": btoa(unescape(encodeURIComponent(JSON.stringify(s.delegation)))),
    "X-Session-Sig": signature,
    "X-Session-Nonce": nonce,
    "X-Session-Timestamp": timestamp,
  };
}
