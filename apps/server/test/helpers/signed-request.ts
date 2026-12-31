/** A request signed the way the app signs one (auth v2), for driving a route behind `requireAuth`. */

import { createHash, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { type TypedDataEncoder, Wallet } from "ethers";
import { SESSION_DOMAIN, SESSION_EXPIRY_MS, SESSION_PURPOSE, SESSION_TYPES } from "@woco/shared";

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");

/** `host` must be in ALLOWED_HOSTS, and `walletLoginAllowed` on (helpers/features.ts). */
export async function signedRequest(app: Hono, host: string, parent: Wallet, method: string, path: string, payload?: unknown, from = "203.0.113.60"): Promise<Response> {
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host,
    parent: parent.address,
    session: session.address,
    purpose: SESSION_PURPOSE,
    nonce,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${host}:${nonce}`),
    clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${host}`,
  };
  const parentSig = await parent.signTypedData(SESSION_DOMAIN, SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1], message);
  const body = payload === undefined ? "" : JSON.stringify(payload);
  const ts = String(Date.now());
  const reqNonce = randomUUID();
  const challenge = ["woco-session-v1", method, path, ts, reqNonce, sha256Hex(body)].join("\n");
  return app.request(path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      "cf-connecting-ip": from,
      "X-Session-Address": session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig })).toString("base64"),
      "X-Session-Sig": await session.signMessage(challenge),
      "X-Session-Nonce": reqNonce,
      "X-Session-Timestamp": ts,
    },
    ...(body ? { body } : {}),
  });
}
