/** The short session a recovery makes with the code's key (two doors PR 4, item 1): what it signs, sends and keeps. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyMessage, verifyTypedData } from "ethers";
import { AuthErrorCode, SESSION_DOMAIN, SESSION_TYPES, type SessionDelegation } from "@woco/shared";
import { newRecoveryCode, recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import { CODE_CLOCK_MESSAGE, CODE_SESSION_MS, openCodeSession } from "../src/lib/auth/code-session.ts";
import { appOwnerAddress } from "../src/lib/auth/safe-account.ts";

(globalThis as { window?: unknown }).window ??= { location: { host: "test.woco.local" } };

const keys = recoveryCodeDoorKeys(newRecoveryCode().bytes);
const address = appOwnerAddress(keys.ownerKey);
const ownerKey = `0x${Buffer.from(keys.ownerKey).toString("hex")}`;
const account = `0x${"ab".repeat(20)}`;

function server(answer: unknown, status = 200) {
  const seen: { url: string; init: RequestInit }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(answer), { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { seen, doFetch };
}

test("ten minutes, on the account, signed by the code's own key; each request signed by the session's", async () => {
  const s = server({ ok: true, data: { ref: "x" } });
  const session = await openCodeSession({ account, ownerKey, address }, { base: "https://api.test", doFetch: s.doFetch });
  assert.deepEqual(await session.post("/api/keyring", { ring: "a", n: "£" }), { ok: true, data: { ref: "x" }, status: 200 });
  await session.post("/api/safe/sponsor", {}, { timeoutMs: 5 });

  const { url, init } = s.seen[0]!;
  assert.equal(url, "https://api.test/api/keyring");
  assert.equal(init.signal, undefined);
  assert.ok(s.seen[1]!.init.signal, "a time limit asked for is kept");
  const h = init.headers as Record<string, string>;
  const { message, parentSig } = JSON.parse(Buffer.from(h["X-Session-Delegation"]!, "base64").toString("utf8")) as SessionDelegation;
  assert.equal(message.parent.toLowerCase(), account);
  assert.equal(message.session, h["X-Session-Address"]);
  const life = Date.parse(message.expiresAt) - Date.parse(message.issuedAt);
  assert.ok(Math.abs(life - CODE_SESSION_MS) < 1_000 && CODE_SESSION_MS === 600_000, `${life} ms`);
  assert.equal(verifyTypedData({ ...SESSION_DOMAIN }, SESSION_TYPES as never, message, parentSig).toLowerCase(), address);

  const body = createHash("sha256").update(String(init.body), "utf8").digest("hex");
  const challenge = ["woco-session-v1", "POST", "/api/keyring", h["X-Session-Timestamp"], h["X-Session-Nonce"], body].join("\n");
  assert.equal(verifyMessage(challenge, h["X-Session-Sig"]!), message.session);
  assert.notEqual((s.seen[1]!.init.headers as Record<string, string>)["X-Session-Nonce"], h["X-Session-Nonce"], "never the same request twice");
});

test("a refusal is handed back as the server worded it, except a wrong clock, which says what to do", async () => {
  const at = async (a: unknown, status: number) =>
    (await openCodeSession({ account, ownerKey, address }, { base: "", doFetch: server(a, status).doFetch })).post("/x", {});
  const no = await at({ ok: false, error: "ticket_required" }, 403);
  assert.ok(!no.ok && no.error === "ticket_required" && no.status === 403);
  const clock = await at({ ok: false, error: "expired", code: AuthErrorCode.SESSION_CLOCK_SKEW }, 401);
  assert.ok(!clock.ok && clock.error === CODE_CLOCK_MESSAGE);
});
