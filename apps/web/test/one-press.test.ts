/**
 * 5b4b-3 PR 3b: "Upgrade to a passkey" under Safe, the one press (Fable PR 3 design consult Q6, rules 6.1-6.5,
 * tests T6.1-T6.7). The order and the stops run here against fake steps (`one-press.ts` is pure); the store's own
 * steps - the switch's order, the retire, the email traces - are pinned in its source below.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ONE_PRESS_ADDED_MESSAGE,
  ONE_PRESS_CONFIRM_LINES,
  ONE_PRESS_DEVICE_RULE,
  ONE_PRESS_HAS_PASSKEY_MESSAGE,
  ONE_PRESS_KEYS_ELSEWHERE_MESSAGE,
  ONE_PRESS_LOCKED_MESSAGE,
  ONE_PRESS_MISMATCH_MESSAGE,
  ONE_PRESS_MISMATCH_STILL_LISTED_MESSAGE,
  ONE_PRESS_NO_PASSKEYS_MESSAGE,
  ONE_PRESS_NOT_OFF_YET_MESSAGE,
  ONE_PRESS_READ_FAILED_MESSAGE,
  ONE_PRESS_STEP_WORDS,
  ONE_PRESS_SWITCHED_PREFIX,
  OnePressNoSecretError,
  OnePressStoppedError,
  onePressOffer,
  runOnePress,
  unlockedByGate,
  type OnePressIo,
  type OnePressOffer,
  type OnePressRead,
  type OnePressStep,
} from "../src/lib/auth/one-press.ts";
import { UNLOCK_RULE } from "../src/lib/attendee/gate/unlock-copy.ts";

const EMAIL = "0x" + "e".repeat(40);
const PASSKEY = "0x" + "a".repeat(40);
const OTHER = "0x" + "b".repeat(40);

// ── The offer (rule 6.1; T6.6, T6.7) ──

const alone: OnePressRead = {
  boxKey: false,
  owners: [EMAIL],
  self: EMAIL,
  selfMadeIt: true,
  seedVerdict: "ok",
  unlocked: true,
  passkeySupported: true,
};

test("offer: the email sign-in alone on the account it made, at generation 0, unlocked - and only that", () => {
  assert.deepEqual(onePressOffer(alone), { kind: "upgrade" });
  // Case never decides it: addresses are compared lowercased.
  assert.deepEqual(onePressOffer({ ...alone, owners: [EMAIL.toUpperCase().replace("0X", "0x")] }), { kind: "upgrade" });
});

test("T6.6: not offered with another way in listed, nor above generation 0", () => {
  // Another owner (a passkey already added, or anyone): sign in with it and turn email off from there.
  assert.deepEqual(onePressOffer({ ...alone, owners: [EMAIL, PASSKEY] }), { kind: "separate-only", reason: ONE_PRESS_HAS_PASSKEY_MESSAGE });
  // Listed alone but not the key that made the account (an email door added to someone else's account).
  assert.deepEqual(onePressOffer({ ...alone, selfMadeIt: false }), { kind: "separate-only", reason: ONE_PRESS_HAS_PASSKEY_MESSAGE });
  // Not on the list at all.
  assert.deepEqual(onePressOffer({ ...alone, owners: [OTHER] }), { kind: "separate-only", reason: ONE_PRESS_HAS_PASSKEY_MESSAGE });
  assert.deepEqual(onePressOffer({ ...alone, owners: [] }), { kind: "separate-only", reason: ONE_PRESS_HAS_PASSKEY_MESSAGE });
  // Past generation 0 the email sign-in holds no current keys: an email sign-in can add only at 0.
  for (const v of ["passkeys-only", "foreign", "behind", "keyless"] as const) {
    assert.deepEqual(onePressOffer({ ...alone, seedVerdict: v }), { kind: "separate-only", reason: ONE_PRESS_KEYS_ELSEWHERE_MESSAGE }, v);
  }
  // A passkey sign-in has nothing to upgrade.
  assert.deepEqual(onePressOffer({ ...alone, boxKey: true }), { kind: "separate-only", reason: ONE_PRESS_HAS_PASSKEY_MESSAGE });
});

test("T6.7: a locked account is refused at the offer with the unlock words - its add is not paid", () => {
  assert.deepEqual(onePressOffer({ ...alone, unlocked: false }), { kind: "separate-only", reason: ONE_PRESS_LOCKED_MESSAGE });
  assert.ok(ONE_PRESS_LOCKED_MESSAGE.includes(UNLOCK_RULE), "the one unlock sentence (#575), never a second copy");
});

test("offer: anything unread is 'try again', never an offer or a refusal", () => {
  const unread: Partial<OnePressRead>[] = [{ owners: "error" }, { unlocked: "unknown" }, { seedVerdict: "unknown" }, { seedVerdict: "pending" }];
  for (const r of unread) assert.deepEqual(onePressOffer({ ...alone, ...r }), { kind: "unavailable", reason: ONE_PRESS_READ_FAILED_MESSAGE }, JSON.stringify(r));
  assert.deepEqual(onePressOffer({ ...alone, passkeySupported: false }), { kind: "unavailable", reason: ONE_PRESS_NO_PASSKEYS_MESSAGE });
});

test("unlocked = the server's gateUnlocks rule exactly: the gate switched off is not an unlock; unread is unknown", () => {
  assert.equal(unlockedByGate({ gated: true, via: "ticket" }), true);
  assert.equal(unlockedByGate({ gated: true, via: "stripe" }), true);
  assert.equal(unlockedByGate({ gated: true, via: "disabled" }), false);
  assert.equal(unlockedByGate({ gated: true }), false);
  assert.equal(unlockedByGate({ gated: false, via: "ticket" }), false);
  assert.equal(unlockedByGate(null), "unknown");
  const server = readFileSync(fileURLToPath(new URL("../../server/src/routes/safe-op.ts", import.meta.url)), "utf8");
  assert.match(server, /return g\.gated && g\.via !== undefined && g\.via !== "disabled";/, "the rule this mirrors");
});

// ── The press (rules 6.1-6.3; T6.1, T6.2, T6.7) ──

type Added = { address: string; addedNow: boolean };
type Login = { address: string };

function fakeIo(over: Partial<OnePressIo<Added, Login>> = {}, offer: OnePressOffer = { kind: "upgrade" }) {
  const calls: string[] = [];
  const io: OnePressIo<Added, Login> = {
    offer: async () => {
      calls.push("offer");
      return offer;
    },
    add: async (step) => {
      calls.push("add");
      step("confirming");
      step("creating");
      step("linking");
      return { address: PASSKEY, addedNow: true };
    },
    answerAgain: async () => {
      calls.push("answerAgain");
      return { address: PASSKEY };
    },
    takeBack: async () => {
      calls.push("takeBack");
    },
    switchTo: async (_a, login) => {
      calls.push(`switchTo:${login.address}`);
    },
    retire: async () => {
      calls.push("retire");
      return { removed: true };
    },
    forgetEmail: async () => {
      calls.push("forgetEmail");
    },
    ...over,
  };
  return { io, calls };
}

test("the press: add, a second answer, the switch with THAT answer, the retire, then the email traces - in order", async () => {
  const { io, calls } = fakeIo();
  const steps: OnePressStep[] = [];
  await runOnePress(io, (s) => steps.push(s));
  assert.deepEqual(calls, ["offer", "add", "answerAgain", `switchTo:${PASSKEY}`, "retire", "forgetEmail"]);
  assert.deepEqual(steps, ["confirming", "creating", "linking", "checking", "switching", "retiring"]);
  for (const s of steps) assert.ok(ONE_PRESS_STEP_WORDS[s], s);
});

test("T6.7: a refused offer stops before anything is asked - no code, no passkey sheet, nothing written", async () => {
  const { io, calls } = fakeIo({}, { kind: "separate-only", reason: ONE_PRESS_LOCKED_MESSAGE });
  await assert.rejects(runOnePress(io), { name: "ShownError", message: ONE_PRESS_LOCKED_MESSAGE });
  assert.deepEqual(calls, ["offer"]);
});

test("the add's own refusal or cancel stops the press there, in its own words", async () => {
  const { io, calls } = fakeIo({
    add: async () => {
      calls.push("add");
      throw new Error("No passkey was added.");
    },
  });
  await assert.rejects(runOnePress(io), { message: "No passkey was added." });
  assert.deepEqual(calls, ["offer", "add"]);
});

test("a key the add found listed already was not made by it: never taken back, never switched to", async () => {
  const { io, calls } = fakeIo({
    add: async () => {
      calls.push("add");
      return { address: PASSKEY, addedNow: false };
    },
  });
  await assert.rejects(runOnePress(io), { message: ONE_PRESS_ADDED_MESSAGE });
  assert.deepEqual(calls, ["offer", "add"]);
});

test("T6.2: the second answer derives another key - no switch, no retire; the email sign-in takes it back off", async () => {
  const { io, calls } = fakeIo({
    answerAgain: async () => {
      calls.push("answerAgain");
      return { address: OTHER };
    },
  });
  await assert.rejects(runOnePress(io), { name: "ShownError", message: ONE_PRESS_MISMATCH_MESSAGE });
  assert.deepEqual(calls, ["offer", "add", "answerAgain", "takeBack"]);
  // Said as it is: email stays on, the passkey is off again.
  assert.match(ONE_PRESS_MISMATCH_MESSAGE, /taken off again - email sign-in is still on/);
  // Its label stays on this device, so the next add excludes it: the same manager refuses until it is deleted (N1).
  assert.match(ONE_PRESS_MISMATCH_MESSAGE, /Delete it from your password manager first, then try again/);
});

test("N2: a second answer with no usable secret is a mismatch - taken back off, never left as 'unchecked'", async () => {
  const { io, calls } = fakeIo({
    answerAgain: async () => {
      calls.push("answerAgain");
      throw new OnePressNoSecretError(Object.assign(new Error("no secret"), { name: "PasskeyPrfUnsupportedError" }));
    },
  });
  await assert.rejects(runOnePress(io), { name: "ShownError", message: ONE_PRESS_MISMATCH_MESSAGE });
  assert.deepEqual(calls, ["offer", "add", "answerAgain", "takeBack"]);
});

test("T6.2: a take-back that did not finish says the passkey is still listed - never that it is gone", async () => {
  const { io, calls } = fakeIo({
    answerAgain: async () => ({ address: OTHER }),
    takeBack: async () => {
      calls.push("takeBack");
      throw new Error("the server did not see the passkey off the account");
    },
  });
  await assert.rejects(runOnePress(io), { message: ONE_PRESS_MISMATCH_STILL_LISTED_MESSAGE });
  assert.ok(!calls.some((c) => c.startsWith("switchTo") || c === "retire"));
  // X1's shape: the server's read or the record may only have lagged (Fable 3b N1).
  assert.match(ONE_PRESS_MISMATCH_STILL_LISTED_MESSAGE, /It may still be on your account: check Your passkeys and remove it there if it is\./);
  assert.doesNotMatch(ONE_PRESS_MISMATCH_STILL_LISTED_MESSAGE, /taken off/);
});

test("no second answer (cancelled, or the sheet failed): stopped after the add, both sign-ins open, said so", async () => {
  const cancelled = Object.assign(new Error("cancelled"), { name: "PasskeyCeremonyCancelledError" });
  const { io, calls } = fakeIo({
    answerAgain: async () => {
      calls.push("answerAgain");
      throw cancelled;
    },
  });
  await assert.rejects(runOnePress(io), { message: ONE_PRESS_ADDED_MESSAGE });
  assert.deepEqual(calls, ["offer", "add", "answerAgain"], "nothing taken back: it may be fine, only unchecked");
  assert.match(ONE_PRESS_ADDED_MESSAGE, /^Your passkey is added, and email sign-in is still on\./);
});

test("T6.1: the switch fails - no retire, no traces cleared; the email session is the one left", async () => {
  const { io, calls } = fakeIo({
    switchTo: async () => {
      calls.push("switchTo");
      throw new Error("link check: no answer in 8000 ms");
    },
  });
  await assert.rejects(runOnePress(io), { message: ONE_PRESS_ADDED_MESSAGE });
  assert.deepEqual(calls, ["offer", "add", "answerAgain", "switchTo"]);
});

test("the retire stops: its own words after 'this device now signs in with your passkey'; no email traces cleared", async () => {
  const { io, calls } = fakeIo({
    retire: async () => {
      calls.push("retire");
      throw new Error("Another removal is under way on this account.");
    },
  });
  await assert.rejects(runOnePress(io), { message: `${ONE_PRESS_SWITCHED_PREFIX} Another removal is under way on this account.` });
  assert.ok(!calls.includes("forgetEmail"));
});

test("T6.5: the email traces go only once the retire says the email key is locked out", async () => {
  const { io, calls } = fakeIo({
    retire: async () => {
      calls.push("retire");
      return { removed: false };
    },
  });
  await assert.rejects(runOnePress(io), { message: `${ONE_PRESS_SWITCHED_PREFIX} ${ONE_PRESS_NOT_OFF_YET_MESSAGE}` });
  assert.ok(!calls.includes("forgetEmail"));
});

test("traces that fail to clear never fail a press whose email sign-in is already off", async () => {
  const { io } = fakeIo({
    forgetEmail: async () => {
      throw new Error("Couldn't reach the sign-in service");
    },
  });
  await runOnePress(io);
});

test("the account changing mid-press is said as that, at any step - never dressed as that step's failure", async () => {
  for (const step of ["answerAgain", "takeBack", "switchTo", "retire"] as const) {
    const over: Partial<OnePressIo<Added, Login>> = {
      [step]: async () => {
        throw new OnePressStoppedError();
      },
    };
    if (step === "takeBack") over.answerAgain = async () => ({ address: OTHER });
    const { io } = fakeIo(over);
    await assert.rejects(runOnePress(io), { name: "OnePressStoppedError" }, step);
  }
});

// ── The words (rule 6.5; 5b4 consult (c)) ──

test("rule 6.5 + the device rule: one confirm names both effects; the device rule names security keys, QR and Windows", () => {
  assert.equal(ONE_PRESS_CONFIRM_LINES.length, 2);
  assert.match(ONE_PRESS_CONFIRM_LINES[0], /A passkey is added .* this device signs in with it/);
  assert.match(ONE_PRESS_CONFIRM_LINES[1], /Email sign-in is then turned off/);
  assert.match(ONE_PRESS_DEVICE_RULE, /security key/);
  assert.match(ONE_PRESS_DEVICE_RULE, /QR code/);
  assert.match(ONE_PRESS_DEVICE_RULE, /update Windows first, or upgrade from your phone/);
  for (const s of [...ONE_PRESS_CONFIRM_LINES, ONE_PRESS_DEVICE_RULE, ONE_PRESS_ADDED_MESSAGE, ONE_PRESS_MISMATCH_MESSAGE, ONE_PRESS_LOCKED_MESSAGE]) {
    assert.ok(!/—|quantum/i.test(s), s);
  }
});

// ── The store's steps (source pins: the store is a runes module node cannot load) ──

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const STORE = read("../src/lib/auth/auth-store.svelte.ts");
function body(decl: string, src = STORE): string {
  const i = src.indexOf(decl);
  assert.ok(i >= 0, `not found: ${decl}`);
  assert.equal(src.indexOf(decl, i + 1), -1, `declared twice: ${decl}`);
  return src.slice(i, src.indexOf("\n}\n", i) + 2);
}
function inOrder(text: string, ...parts: string[]): void {
  let at = -1;
  for (const p of parts) {
    const i = text.indexOf(p, at + 1);
    assert.ok(i > at, `${p} must come after the one before it`);
    at = i;
  }
}

test("T6.3: the switch IS the link sign-in's check, with the add's block as the floor and the add's ring as the one named", () => {
  const sw = body("async function _switchToAddedSafe(");
  assert.match(sw, /const secret = \{ parent: a\.parent, seed: a\.seed, chain: a\.ring\.chain, listedAt: a\.listedAt \};\n\s+const commit = await _safeCarriedCheck\(login, secret, a\.listedAt\);/);
  assert.match(sw, /if \(!a\.ring \|\| a\.listedAt === null\) throw/, "no block or ring = no switch (the press says the passkey is added)");
  // The block is the add's op's, from the flow, never read later.
  assert.match(body("async function _addPasskeyHere("), /const \{ value: grant, sent, added: addedNow, listedAt \} = await _addCoOwnerWithRecord\(/);
  assert.match(body("async function _addPasskeyHere("), /listedAt: listedAt \?\? null,\n\s+ring: ring && sent \? ring : null,/);
  // The check refuses a read that does not list the key at or above `listedAt` (runSafeLinkSignIn, tested in
  // safe-store.test.ts); the same function the link uses, so the two cannot drift.
  assert.match(body("async function _safeCarriedCheck("), /return m\.runSafeLinkSignIn\(await _safeHost\(\), account, \{ account: parent, identitySeed: secret\.seed, listedAt \}, \{/);
  assert.match(body("async function _linkSignInSafe("), /await _safeCarriedCheck\(account, secret, listedAt\)/);
});

test("T6.4: the email session goes before the kind flips, and again after it; the pin moves only once switched", () => {
  const sw = body("async function _switchToAddedSafe(");
  inOrder(sw, "await _safeCarriedCheck(", "await resetSession();", 'await _commitSafePasskey(login, commit, "signin", on);', "await _restoreAuthAfterRotation();", "await pinPasskeyCredential(");
  // R4: the check can take its whole read budget; a sign-out meanwhile stops the press before anything is committed.
  assert.match(sw, /const on = \(\) => \{\s*if \(!still\(\)\) throw new OnePressStoppedError\(\);\s*\};/);
  inOrder(sw, "const commit = await _safeCarriedCheck(", "\n    on();", "await resetSession();", "\n    on();\n    await _commitSafePasskey(");
  assert.match(body("async function _upgradeToPasskeySafe("), /await _switchToAddedSafe\(a, login, \(\) => stillOn\(emailKey\)\);/);
  assert.match(body("async function _commitSafePasskey("), /_kind = "passkey";/, "the flip is inside the commit");
  assert.match(sw, /if \(_busy\) throw new Error\("A sign-in is already in progress\."\);\n\s+_busy = true;/);
  assert.match(sw, /\} finally \{\n\s+_busy = false;\n\s+\}/);
  // No enrolment here: the add's ring already names the new passkey, and an enrolment would race the retire's op.
  assert.doesNotMatch(sw, /_enrolSelfInKeyRing/);
});

test("T6.5: the email sign-in (key in memory, Web3Auth session) goes after the retire; its stored copies at the switch", () => {
  const press = body("async function _upgradeToPasskeySafe(");
  assert.match(press, /forgetEmail: \(\) => _forgetEmailSignIn\(emailKey!\),/);
  const forget = body("async function _forgetEmailSignIn(");
  assert.match(forget, /if \(_kind !== "passkey" \|\| !_seedAddress \|\| _seedAddress\.toLowerCase\(\) === key\) return;/);
  inOrder(forget, "_web3authPrivateKey = null;", ".forgetSafePasskey(await _safeHost(), key)", ".catch(", "await logoutWeb3Auth();");
  // The two steps are independent: a failed clear never keeps the Web3Auth session.
  assert.match(forget, /\.forgetSafePasskey\(await _safeHost\(\), key\)\n\s+\.catch\(/);
  // Never the account-wide wipes: the passkey's own seed, session and sign-in stay.
  assert.doesNotMatch(forget, /clearAllAuth|logout\(|clearSession|resetSession|_seedAddress =/);
  // R3: once switched, the passkey holds the seed locked, so the email-keyed copy (which opens without it) goes at once -
  // and only the stored copies: the key in memory and the Web3Auth session wait for the retire.
  const at = press.indexOf("\n      switchTo: async");
  const sw = press.slice(at, press.indexOf("\n      },\n", at));
  inOrder(sw, "await _switchToAddedSafe(a, login, () => stillOn(emailKey));", "passkey = a.address;", ".forgetSafePasskey(await _safeHost(), emailKey!)", ".catch(");
  assert.doesNotMatch(sw, /logoutWeb3Auth|_web3authPrivateKey = null/);
});

test("R2: the gate stays up through the press and lets go on a fresh doors answer; a stop past the switch is shown there", () => {
  const run = body("async function _onePress(");
  const fin = run.slice(run.indexOf("} finally {"));
  inOrder(fin, "await _confirmDoors({ fresh: true })", "_onePressRunning = false;");
  assert.match(run, /if \(_kind === "passkey" && _parent\?\.toLowerCase\(\) === account && e instanceof ShownError\) _onePressNotice = e\.message;/);
  const app = read("../src/CreatorApp.svelte");
  assert.ok(app.includes("(!canOrganise(auth.doors) || auth.onePressRunning)"), "the workspace gate holds while the press runs");
  // N3: the notice goes once the person goes to act on it.
  const gate = read("../src/lib/creator/gate/OrganiserNeedsPasskey.svelte");
  inOrder(gate, "{#if auth.onePressNotice}", "auth.dismissOnePressNotice();", 'navigate("/account");');
});

test("rule 6.3 + 4.3: the second answer is by the new credential, unpinned; the retire is Guard G then the email-sign-in removal", () => {
  const press = body("async function _upgradeToPasskeySafe(");
  assert.match(press, /\.restorePasskeyAccount\(\{\n\s+retryDiscoverable: false,\n\s+credential: pk\.passkeyHandleOnThisOrigin\(a\.passkey\.credentialId, a\.passkey\.provider\),\n\s+\}\)/);
  // N2: no usable secret (none, or the wrong length) is a mismatch; any other failure stays "not checked".
  assert.match(press, /throw e instanceof pk\.PasskeyPrfUnsupportedError \|\| e instanceof pk\.PasskeyBadPrfLengthError \? new m\.OnePressNoSecretError\(e\) : e;/);
  inOrder(press, "await _removalGuard([emailKey]);", "await _rotateOnRemoval([emailKey], { emailSignIn: true });");
  // The take-back is the X1 cleanup's own body: a plain removal bound to THIS add's grant, no second email code.
  assert.match(press, /await _takeBackAddedSafe\(a\.parent, a\.address, a\.grant\.nonce\);/);
  // The offer is read again by the press before anything is asked (T6.7).
  assert.match(press, /offer: \(\) => onePressOffer\(\),/);
  // Each step only while this account is signed in the way the last one left it: checked before the step's first
  // await (the add: right after it, the offer having just been read).
  const stepAt = (name: string) => {
    const at = press.indexOf(`\n      ${name}: async`);
    assert.ok(at > 0, name);
    return press.slice(at, press.indexOf("\n      },\n", at));
  };
  for (const [name, who] of [["takeBack", "emailKey"], ["switchTo", "emailKey"], ["retire", "passkey"]] as const) {
    const s = stepAt(name);
    const check = s.indexOf(`if (!stillOn(${who})`);
    assert.ok(check > 0 && check < s.indexOf("await "), `${name}: checked before its first await`);
    assert.ok(s.indexOf("throw new m.OnePressStoppedError();") > check, name);
  }
  const add = stepAt("add");
  inOrder(add, "await _addPasskeyHere(step);", "if (!stillOn(emailKey)) throw new m.OnePressStoppedError();");
  assert.match(body("async function _upgradeToPasskeySafe("), /const stillOn = \(key: string \| null\) => \{\n\s+const now = _safeWho\(\);\n\s+return _signOuts === outs && !!who && !!key && now\?\.account === who\.account && now\.key === key\.toLowerCase\(\);\n\s+\};/);
  assert.match(press, /passkey = a\.address;/, "the retire's check names the passkey the switch committed");
});

test("the offer reads every input fresh, and the gate's answer only for this sign-in", () => {
  const offer = body("async function onePressOffer(");
  assert.match(offer, /_seedOnlyKeys\(\{ fresh: true \}\)/);
  assert.match(offer, /readSafeDoors\(await _safeReader\(\), who\.account, who\.key, false, _ringEntries\)/);
  assert.match(offer, /m\.unlockedByGate\(g\?\.ok && g\.data \? g\.data : null\)/);
  assert.match(offer, /selfMadeIt: doors !== "error" && doors\.removal\.creator === who\.key,/);
  assert.match(offer, /if \(now\?\.account !== who\.account \|\| now\.key !== who\.key\) return \{ kind: "unavailable"/);
});

test("the card: under Safe the offer is the store's, one confirm with both effects, the recovery note and the device rule", () => {
  const card = read("../src/lib/creator/gate/UpgradeToPasskey.svelte");
  assert.match(card, /if \(safe\) \{\n\s+offer = await auth\.onePressOffer\(\);\n\s+return;\n\s+\}/);
  const confirm = card.slice(card.indexOf("{#if confirming && safe}"), card.indexOf("{:else if confirming}"));
  inOrder(confirm, "{#each ONE_PRESS_CONFIRM_LINES", "{PASSKEY_ONLY_RECOVERY_NOTE}", "{ONE_PRESS_DEVICE_RULE}", "onclick={upgrade}");
  // No Kernel marker under Safe: nothing "pending" to finish or undo.
  assert.match(card, /function readPending\(\): boolean \{\n\s+if \(safe\) return false;/);
  // R1: the re-read after a stop clears `error` first thing, so the stop's words are set again after it.
  assert.match(card, /if \(safe\) \{\n\s+await load\(\)\.catch\(\(\) => \{\}\);\n\s+error = said;\n\s+\}/);
});

test("N2: the window's bad-length answer is its own error class, same words as before", async () => {
  const { errorFromWindow, PasskeyBadPrfLengthError } = await import("../src/lib/auth/passkey-account.ts");
  const e = errorFromWindow({ name: "BadPrfLength", detail: "31" } as Parameters<typeof errorFromWindow>[0]);
  assert.ok(e instanceof PasskeyBadPrfLengthError);
  assert.match((e as Error).message, /^Your passkey returned an unexpected PRF result \(31 bytes, expected 32\)\./);
});
