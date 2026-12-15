/**
 * "Sign out everywhere" must reach devices that can sign silently (#186). The
 * server answers a revoked session with SESSION_REVOKED; the client must sign
 * out on it - on every request path - and never mint a replacement session.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ascending } from "./order.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const CLIENT = read("../src/lib/api/client.ts");
const STORE = read("../src/lib/auth/auth-store.svelte.ts");
// The control moved from the Profile tab to Account & security.
const ACCOUNT = read("../src/lib/components/account/AccountSecurity.svelte");

test("both request paths sign out on SESSION_REVOKED, before the SESSION_INVALID re-mint", () => {
  const hits = CLIENT.match(/AuthErrorCode\.SESSION_REVOKED\) \{\s*(\/\/[^\n]*\n\s*)*if \(stillSessionAtSend\(sessionAtSend\)\) void auth\.onSessionRevoked\(\);\s*return/g);
  assert.equal(hits?.length, 2, "authFetch and authStream");
  // The guard compares against the session captured BEFORE the send, so a late
  // answer for a replaced session cannot sign the new one out.
  assert.equal(CLIENT.match(/const sessionAtSend = auth\.sessionAddress;\s*const (result|resp) = await send\(\);/g)?.length, 2);
  assert.match(CLIENT, /sessionAtSend === null \|\| auth\.sessionAddress === sessionAtSend/);
  for (const marker of ["if (result.code === AuthErrorCode.SESSION_REVOKED)", "if (body?.code === AuthErrorCode.SESSION_REVOKED)"]) {
    const at = CLIENT.indexOf(marker);
    assert.ok(at > 0, marker);
    const reMint = CLIENT.indexOf("SESSION_INVALID", at);
    assert.ok(reMint > at, "the revoked branch returns before the re-mint branch");
  }
});

test("onSessionRevoked signs out fully, once, and says why", () => {
  const start = STORE.indexOf("async function onSessionRevoked(");
  assert.ok(start > 0);
  const body = STORE.slice(start, STORE.indexOf("\n}\n", start));
  assert.match(body, /_signingOutRevoked \|\| _kind === "none"\) return/);
  assert.match(body, /_postAuthNotice\(SESSION_REVOKED_MESSAGE\)/);
  assert.match(body, /await logout\(\{ force: true \}\)/);
});

test("'Sign out everywhere' signs this device out too, only after the server agreed", () => {
  const start = ACCOUNT.indexOf("async function revokeAllSessions(");
  assert.ok(start > 0, "the control lives on Account & security");
  const body = ACCOUNT.slice(start, ACCOUNT.indexOf("\n  }\n", start));
  const ok = body.indexOf("if (!res.ok) throw");
  const out = body.indexOf("if (revoked) await auth.onSessionRevoked()");
  assert.ok(ok > 0);
  ascending("after the try, so a local hiccup is not reported as a failed revoke", body.indexOf("} finally {"), out);
});
