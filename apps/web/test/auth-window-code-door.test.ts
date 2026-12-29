/**
 * The recovery code's rules in the sign-in window (src/auth-window/code-door.ts). The screens are tested on the built
 * window (auth-window-artifact.test.ts); this pins what they rest on.
 *
 * MUTATIONS (each turns this file red):
 *  - change the kit's first line or put a host in it -> "the kit";
 *  - skip zeroing in codeResult, or only on success -> "the code's bytes are zeroed";
 *  - accept another valid code as the one shown -> "an entry is the code shown, or why not";
 *  - trust a username that is not an address, or keep its case -> "the username is a hint".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatRecoveryCode, newRecoveryCode, recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import {
  RECOVERY_KIT_FILE,
  RECOVERY_KIT_FORMAT,
  accountHint,
  codeResult,
  entryProblemLine,
  readEntry,
  recoveryKitText,
} from "../src/auth-window/code-door.ts";

const ACCOUNT = "0x" + "c3".repeat(20);

test("the kit: FROZEN first line, one fact a line, and no host name", () => {
  assert.equal(RECOVERY_KIT_FORMAT, "WoCo recovery kit v1");
  assert.equal(RECOVERY_KIT_FILE, "woco-recovery-kit.txt");
  const code = formatRecoveryCode(new Uint8Array(20).fill(1));
  assert.equal(
    recoveryKitText(code, ACCOUNT, "2026-12-29"),
    [
      "WoCo recovery kit v1",
      "",
      `Recovery code: ${code}`,
      `Account: ${ACCOUNT}`,
      "Network: Base",
      "Made: 2026-12-29",
      "",
      "Use it in WoCo under 'Use your recovery code' if your passkey ever stops working.",
      "Keep it somewhere safe and private. Anyone who has this code can get into your account.",
      "",
    ].join("\n"),
  );
});

test("an entry is the code shown, or why not", () => {
  const { code, bytes } = newRecoveryCode();
  const ok = readEntry(code.toLowerCase(), bytes);
  assert.ok(ok.ok);
  assert.deepEqual([...ok.bytes], [...bytes]);
  assert.deepEqual(readEntry(newRecoveryCode().code, bytes), { ok: false, problem: "other-code" });
  assert.deepEqual(readEntry("WOCO1-AAAA"), { ok: false, problem: "length" });
  assert.deepEqual(readEntry(code.replace("WOCO1", "WOCO2")), { ok: false, problem: "prefix" });
  // Without a code to match (a recovery), any valid code is an entry.
  assert.ok(readEntry(newRecoveryCode().code).ok);
  for (const p of ["other-code", "prefix", "length", "character", "check"] as const) {
    assert.match(entryProblemLine(p), /\.$/, p);
    assert.doesNotMatch(entryProblemLine(p), /saved|lost|phone/i, p);
  }
});

test("the code's bytes are zeroed once used, whatever happens", () => {
  const { bytes } = newRecoveryCode();
  const copy = bytes.slice();
  const result = codeResult(bytes);
  assert.ok(bytes.every((b) => b === 0));
  assert.deepEqual(Object.keys(result), ["keys"]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(result.keys).map(([k, v]) => [k, [...v]])),
    Object.fromEntries(Object.entries(recoveryCodeDoorKeys(copy)).map(([k, v]) => [k, [...v]])),
  );
  assert.deepEqual(Object.keys(codeResult(copy.slice(), null)), ["keys", "account"]);
  const bad = new Uint8Array(19);
  bad.fill(9);
  assert.throws(() => codeResult(bad));
  assert.ok(bad.every((b) => b === 0), "zeroed even when the derivation refuses");
});

test("the username is a hint: an address, in lowercase, or null", () => {
  assert.equal(accountHint(ACCOUNT), ACCOUNT);
  assert.equal(accountHint(` ${ACCOUNT.toUpperCase().replace("0X", "0x")} `), ACCOUNT);
  assert.equal(accountHint(ACCOUNT.slice(0, -1)), null);
  assert.equal(accountHint("me@example.com"), null);
  assert.equal(accountHint(""), null);
});
