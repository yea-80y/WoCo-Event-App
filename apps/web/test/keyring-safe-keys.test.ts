/**
 * Phase 5b4b: the key-ring flows' Safe side (`keyring/safe-keys.ts`) against the in-memory chain. The ring's
 * members from the Safe owner list, the ring named alone (enrolment, giving keys), background writes that never
 * open the unlock sheet (5b5), the removal's flip that never goes without ledger v3's account key when a ledger is
 * pinned (Fable 5b4 consult tests 13, 16), and the check at unlock that replaces the v2 catch-up (test 15).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { hexToBytes } from "@noble/hashes/utils.js";
import { appOwnerAddress, appOwnerSigner, SafeOpLockedError, SafeSponsorRefusedError, type SafeAccountEnv } from "../src/lib/auth/safe-account.js";
import type { SafeCoOwnerHost } from "../src/lib/auth/safe-co-owner-flows.js";
import {
  quietSafeHost,
  safeAccountKeyAtUnlock,
  safeAccountKeyMove,
  safeFlip,
  safeRingListed,
  safeSetRing,
} from "../src/lib/keyring/safe-keys.js";
import { FakeSafeChain, PINS, TEST_LEDGER } from "./fake-safe-chain.js";
import { deriveOrganiserKey } from "@woco/shared/crypto/organiser-key";
import { currentSecretOf } from "../src/lib/auth/account-chain.js";
import { SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE, safeRotation, type AccountKeysHost, type UnlockedSeed } from "../src/lib/keyring/account-keys.js";

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const A1 = appOwnerAddress(K1);
const A2 = appOwnerAddress(K2);
const ref = (n: number) => n.toString(16).padStart(64, "0");
const OUT = "0x00000000000000000000000000000000000000dd";
const NEW = "0x00000000000000000000000000000000000000ee";
const FOREIGN = "0x00000000000000000000000000000000000000fa";

function host(c: FakeSafeChain, env?: SafeAccountEnv): SafeCoOwnerHost {
  const e = env ?? c.env();
  return {
    account: () => c.account,
    signer: () => appOwnerSigner(K1, c.account, e.pins, () => c.sim.timestamp),
    lockedMessage: () => "locked",
    env: async () => e,
  };
}
const deployed = (owners: string[], init = {}) => new FakeSafeChain(A1, { deployed: true, owners, ...init });
const sends = (c: FakeSafeChain) => c.log.filter((e) => e.kind === "send").length;

test("members: the Safe owner list once deployed; undeployed, the key that created it", async () => {
  assert.deepEqual(await safeRingListed(host(deployed([A2, A1]))), [A1, A2].sort());
  assert.deepEqual(await safeRingListed(host(new FakeSafeChain(A1))), [A1]);
  const locked: SafeCoOwnerHost = { ...host(deployed([A1])), signer: () => null };
  await assert.rejects(safeRingListed(locked), { message: "locked" });
});

test("the ring alone (enrolment, giving keys): one op, the ring only - no key call even with a ledger pinned", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  const r = await safeSetRing(host(c), { prev: ref(1), next: ref(2) });
  assert.deepEqual(r, { confirmed: true });
  assert.equal(c.sim.ring, ref(2));
  assert.equal(c.sim.accountKey, null);
  assert.equal(sends(c), 1);
});

test("5b5: a background write on a locked account never opens the unlock sheet - a quiet refusal", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  let asked = 0;
  const env = c.env();
  env.transport = {
    ...env.transport,
    sponsor: async () => {
      throw new SafeSponsorRefusedError("the account is locked", "locked");
    },
  } as typeof env.transport;
  env.sponsorHooks = { unlock: async () => (asked++, true) };
  await assert.rejects(safeSetRing(quietSafeHost(host(c, env)), { prev: ref(1), next: ref(2) }), SafeOpLockedError);
  assert.equal(asked, 0, "no sheet from a background write");
  assert.equal(sends(c), 0);
  assert.ok(env.sponsorHooks, "the host's own env keeps its hooks for the person's own taps");
  // The same host, not quiet: the person's tap does get the sheet.
  await assert.rejects(safeSetRing(host(c, env), { prev: ref(1), next: ref(2) }));
  assert.equal(asked, 1);
});

test("the key move: null only when no ledger is pinned; the outgoing key is passed through for the planner", () => {
  assert.equal(safeAccountKeyMove(null, NEW, OUT), null);
  assert.deepEqual(safeAccountKeyMove(TEST_LEDGER, NEW.toUpperCase().replace("0X", "0x"), OUT), { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
});

test("Fable 13/16: with a ledger pinned the flip never goes without the account key - nothing signed, nothing sent", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  await assert.rejects(safeFlip(host(c), [A2], { prev: ref(1), next: ref(2) }, null), /account key/);
  const elsewhere = { ledger: `0x${"9".repeat(40)}`, key: NEW, outgoing: OUT };
  await assert.rejects(safeFlip(host(c), [A2], { prev: ref(1), next: ref(2) }, elsewhere), /account key/);
  assert.equal(c.log.length, 0);

  const r = await safeFlip(host(c), [A2], { prev: ref(1), next: ref(2) }, { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
  assert.deepEqual(r, { confirmed: true, block: c.sim.block }, "with the block it landed in (rule 14's minBlock)");
  assert.deepEqual(c.sim.owners, [A1]);
  assert.equal(c.sim.ring, ref(2));
  assert.deepEqual(c.sim.usedAccountKeys, [OUT, NEW], "from zero: the outgoing key recorded first");

  // No ledger pinned (Base before 5c): refused, nothing sent - the events' key would have nowhere to go, and a removal
  // that leaves events on a key the removed passkey derives must never look done (commit review 12-06).
  const d = deployed([A1, A2], { ring: ref(1) });
  d.pins = { ...PINS, ledger2: null };
  await assert.rejects(safeFlip(host(d), [A2], { prev: ref(1), next: ref(2) }, null), /no ledger/);
  assert.equal(d.sim.ring, ref(1));
  assert.deepEqual(d.sim.owners, [A1, A2]);
  assert.equal(sends(d), 0);
});

test("a Safe rotation with no ledger pinned is refused before anything begins - no copies, no ring stored (source)", () => {
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const rot = src.slice(src.indexOf("async function safeRotation("), src.indexOf("\n}\n", src.indexOf("async function safeRotation(")));
  const refuse = rot.indexOf("if (!ledger) throw new Error(SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE);");
  assert.ok(refuse > 0 && refuse < rot.indexOf("return {"), "refused before the steps exist");
  // rotateOnRemovalFor builds the stack's flip BEFORE liveRotationSteps and rotateOnRemoval: nothing has begun.
  const entry = src.slice(src.indexOf("export async function rotateOnRemovalFor("));
  const built = entry.indexOf("await safeRotation(");
  assert.ok(built >= 0 && built < entry.indexOf("liveRotationSteps({"));
  assert.ok(built < entry.indexOf("await rotateOnRemoval(steps"));
});

test("Fable 14 through the flip: a read-back off the plan comes back with the result, the flip still confirmed", async () => {
  const c = deployed([A1, A2], { ring: ref(1), accountKey: OUT, accountKeyEpoch: 1, usedAccountKeys: [OUT] });
  const env = c.env();
  const t = env.transport;
  env.transport = {
    ...t,
    send: async (o, s) => {
      Object.assign(c.sim, { accountKey: FOREIGN, accountKeyEpoch: c.sim.accountKeyEpoch + 1, usedAccountKeys: [...c.sim.usedAccountKeys, FOREIGN] });
      return t.send(o, s);
    },
  } as typeof t;
  const r = await safeFlip(host(c, env), [A2], { prev: ref(1), next: ref(2) }, { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
  assert.equal(r.confirmed, true);
  assert.match(r.accountKeyIssue ?? "", /epoch/);
});

test("Fable 15: at unlock zero or this device's key is quiet; any other key is attention; nothing is ever sent", async () => {
  const at = async (init: object, current = OUT, env?: (c: FakeSafeChain) => SafeAccountEnv, held: string | null = ref(1)) => {
    const c = deployed([A1, A2], { ring: ref(1), ...init });
    const v = await safeAccountKeyAtUnlock(host(c, env?.(c)), current, held);
    assert.equal(c.log.filter((e) => e.kind !== "mine").length, 0, "a read only");
    return v;
  };
  assert.equal(await at({}), "quiet", "never set");
  assert.equal(await at({ accountKey: OUT, accountKeyEpoch: 2, usedAccountKeys: ["0x00000000000000000000000000000000000000cc", OUT] }), "quiet", "this device's");
  assert.equal(await at({ accountKey: OUT, accountKeyEpoch: 2 }, OUT.toUpperCase().replace("0X", "0x")), "quiet", "case does not matter");
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }), "attention");
  // Fable 5b4b-1 sign-off, change 2: judged only when the same read shows the ring this device holds. Another
  // passkey's rotation landing between the confirm and this read moves both: not foreign, just not this device's yet.
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, ref(2)), "unknown", "ring moved on");
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, null), "unknown", "the chain has a ring this device does not hold");
  // Delta check: one passkey, no ring anywhere - device and chain agree, and a foreign key there is the only signal.
  assert.equal(await at({ ring: null, accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, null), "attention", "no ring on either side: still judged");
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, ref(1).toUpperCase()), "attention", "case does not matter");
  assert.equal(await at({}, OUT, (c) => c.env({ pins: { ...PINS, ledger2: null } })), "none", "no ledger pinned: nothing to check");
  assert.equal(
    await at({}, OUT, (c) => {
      const e = c.env();
      e.readState = async () => {
        throw new Error("rpc down");
      };
      return e;
    }),
    "unknown",
  );
  assert.equal(
    await at({}, OUT, (c) => {
      const e = c.env();
      const read = e.readState;
      e.readState = async (a, f) => ({ ...(await read(a, f)), accountKey: null });
      return e;
    }),
    "unknown",
    "a read without the ledger decides nothing",
  );
});

test("account-keys under Safe (source): lists through the Safe handle; writes nobody tapped for are quiet, a tap is not", () => {
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const fn = (decl: string) => {
    const i = src.indexOf(decl);
    assert.ok(i >= 0, decl);
    return src.slice(i, src.indexOf("\n}\n", i));
  };
  // Every list read under Safe: the owners through the host's Safe handle, never a Kernel reader first.
  for (const decl of ["export async function giveKeysTo(", "export async function passkeysWithoutKeys(", "export async function ringForChange("]) {
    const b = fn(decl);
    assert.match(b, /listedOnChain\(h, /, decl);
  }
  const give = fn("export async function giveKeysTo(");
  assert.ok(give.includes("if (safe) {") && give.indexOf("if (safe) {") < give.indexOf('import("../auth/kernel-account.js")'), "giving keys: Safe first");
  // Giving keys is the person's tap: the env as built, with its prompts.
  assert.match(give, /await safeSetRing\(await safe\.coOwnerHost\(\), \{ prev: ring\.prev, next: ring\.next \}\);/);
  // Enrolment runs from the unlock, nobody tapped: quiet, and never on another account than the one it began for.
  const enrol = fn("async function enrolSelf(");
  assert.match(enrol, /if \(!parent \|\| gen !== h\.lockGen\(\) \|\| h\.unlocked\(\)\?\.parent !== parent\) return;\n\s+const \{ quietSafeHost, safeSetRing \} = await import\("\.\/safe-keys\.js"\);\n\s+const res = await safeSetRing\(quietSafeHost\(sh\), /);
  assert.ok(enrol.includes("if (safe) {") && enrol.indexOf("if (safe) {") < enrol.indexOf("await h.ensureKernel();"), "no Kernel built under Safe");
  // The removal: quiet only when the unlock resumes it.
  const rot = fn("async function safeRotation(");
  assert.match(rot, /const opHost = quiet \? sk\.quietSafeHost\(host\) : host;/);
  assert.match(rot, /const r = await sk\.safeFlip\(opHost, going, ring, move as SafeAccountKeyMove \| null\);\n\s+if \(r\.accountKeyIssue\) h\.setNotice\("attention"\);/);
  assert.match(rot, /moveOrganiserKey: async \(\) => \{\n\s+throw new Error\(/);
  // The outgoing key is the generation being left, derived and zeroed; only its address is kept.
  assert.match(rot, /const derived = deriveOrganiserKey\(currentSecretOf\(u\.seed, u\.chain\)\);\n\s+const outgoing = derived\.address\.toLowerCase\(\);\n\s+derived\.privateKey\.fill\(0\);/);
});

test("the rotation's Safe steps at runtime: the outgoing key is the generation left, the flip lands with its block", async () => {
  const SEED = `0x${"5e".repeat(32)}`;
  const chain = { ringRef: ref(1), gen: 1, secrets: [`0x${"11".repeat(32)}`] };
  const left = deriveOrganiserKey(currentSecretOf(SEED, chain));
  left.privateKey.fill(0);
  const outgoing = left.address.toLowerCase();
  const c = deployed([A1, A2], { ring: ref(1) });
  const notices: unknown[] = [];
  const h = {
    setNotice: (n: unknown) => void notices.push(n),
    readRingAnchor: async () => ref(1),
  } as unknown as AccountKeysHost;
  const u = { seedAddress: A1, parent: c.account, seed: SEED, expiresAt: null, chain } as UnlockedSeed;
  const steps = await safeRotation(h, { coOwnerHost: async () => host(c) }, u, false);

  const move = steps.safe!.accountKeyMove(NEW);
  assert.deepEqual(move, { ledger: TEST_LEDGER, key: NEW, outgoing }, "the key being left, not the new one");
  const r = await steps.flip([A2], { prev: ref(1), next: ref(2) }, move);
  assert.ok(r.confirmed);
  assert.equal(r.block, c.sim.block, "the block it landed in: rule 14's floor for the server's read");
  assert.ok(r.block! > 0);
  assert.equal(c.sim.accountKey, NEW);
  assert.deepEqual(c.sim.owners, [A1]);
  assert.deepEqual(notices, [], "landed as planned: nothing to say");
  await assert.rejects(steps.moveOrganiserKey!({} as never), /nothing moves alone/);

  // No ledger pinned: refused before any step exists.
  const bare = deployed([A1, A2], { ring: ref(1) });
  bare.pins = { ...PINS, ledger2: null };
  await assert.rejects(safeRotation(h, { coOwnerHost: async () => host(bare) }, u, false), { message: SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE });
});

test("Fable 16 (source): the client never builds a key call itself - only the shared planner does, and only with a ring", () => {
  const root = new URL("../src/", import.meta.url).pathname;
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|svelte)$/.test(n)) files.push(p);
    }
  };
  walk(root);
  const builders = files.filter((f) => /fn:\s*"setAccountKey"|ad7d8c21|setAccountKey\(/.test(readFileSync(f, "utf8")));
  assert.deepEqual(builders, [], "no client file encodes setAccountKey");
});
