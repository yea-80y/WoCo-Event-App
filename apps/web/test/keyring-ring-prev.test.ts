/**
 * G12: every ring writer stores `prev` = the ring it replaces - the same value its op's compare-and-swap names - so a
 * landed ring's stored history is truthful by construction. The removal's wait and resume (`ring-lineage.ts`) walk
 * that history to decide "built on our flip", so a writer that named anything else there would make a ring read as
 * ours, or not, wrongly. The two writers: `ringWithMembers` (through `ringForChange`: adding, linking, enrolment,
 * giving keys) and the rotation's `storeRing`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet, keccak256 } from "ethers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { passkeyAccountKeys } from "@woco/shared";
import { NO_RING } from "@woco/shared/keyring/ring";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { anchorToRingRef } from "@woco/shared/keyring/anchor";
import { memberOf, ringWithMembers } from "../src/lib/keyring/members.ts";
import { rotateOnRemoval, AFTER_STEPS, type RotationSteps } from "../src/lib/keyring/rotate.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const PARENT = "0x" + "ab".repeat(20);
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
function passkey(n: number) {
  const prfSecret = "0x" + n.toString(16).padStart(2, "0").repeat(32);
  const privateKey = keccak256(prfSecret);
  const { boxSeed, seedKek } = passkeyAccountKeys(prfSecret);
  return { privateKey, boxSeed, seedKek, address: new Wallet(privateKey).address.toLowerCase() };
}
const A = passkey(1);
const B = passkey(2);
const R = passkey(3);
const SEED = hex(newAccountSecret());

test("ringWithMembers: the first ring names none; a later one names the ring it replaces, and reads back as it", async () => {
  const first = await ringWithMembers({ parent: PARENT, seed: SEED, chain: null, current: null, onChain: [A.address], add: [await memberOf(PARENT, A)] });
  assert.equal(first.prev, NO_RING);
  assert.equal(anchorToRingRef(first.prev), null);
  const REF = "c0".repeat(32);
  const next = await ringWithMembers({
    parent: PARENT,
    seed: SEED,
    chain: { ringRef: REF, gen: 0, secrets: [] },
    current: { ref: REF, ring: first },
    onChain: [A.address, B.address],
    add: [await memberOf(PARENT, B)],
  });
  assert.equal(next.prev, `0x${REF}`);
  assert.equal(anchorToRingRef(next.prev), REF, "the walk reads back the ring it replaced");
});

test("ringForChange: the ring it builds and the op's prev are the SAME fresh anchor - the ring this device holds", () => {
  const keys = read("../src/lib/keyring/account-keys.ts");
  const body = keys.slice(keys.indexOf("export async function ringForChange("), keys.indexOf("\n}\n", keys.indexOf("export async function ringForChange(")));
  assert.match(body, /const ref = await readAnchor\(h, u\.parent, \{ fresh: true \}\);/);
  assert.match(body, /if \(ref !== held\) throw new Error\(keysVerdictMessage\("behind"\)\);/);
  assert.match(body, /const current = ref \? \{ ref, ring: await fetchKeyRing\(ref\) \} : null;/);
  assert.match(body, /const ring = await members\.ringWithMembers\(\{[^}]*current,/);
  assert.match(body, /return \{ prev: ref, next, chain:/);
});

test("ringForSeedOnlyAdd (an email sign-in's add, 5b4b-3 PR 2): the ring it stores and the op's prev are the SAME fresh anchor", async () => {
  const { ringForSeedOnlyAdd } = await import("../src/lib/keyring/account-keys.ts");
  const first = await ringWithMembers({ parent: PARENT, seed: SEED, chain: null, current: null, onChain: [A.address], add: [await memberOf(PARENT, A)] });
  for (const anchor of ["e0".repeat(32), null]) {
    let memo: { account: string; ref: string | null; at: number } | null = null;
    let stored: string | undefined;
    const res = await ringForSeedOnlyAdd(
      {
        parent: () => PARENT,
        safe: () => ({ coOwnerHost: async () => assert.fail("io.listed") }),
        seedLockedMessage: () => "locked",
        readRingAnchor: async () => anchor,
        anchorMemo: () => memo,
        setAnchorMemo: (m) => void (memo = m),
      },
      SEED,
      await memberOf(PARENT, B),
      {
        fetchRing: async () => first,
        listed: async () => [A.address, "0x" + "e1".repeat(20)],
        store: async (ring) => ((stored = ring.prev), "next"),
      },
    );
    assert.equal(res.prev, anchor, "the op's compare-and-swap names the anchor read");
    assert.equal(stored, anchor ? `0x${anchor}` : NO_RING, "the stored ring names the same one");
    assert.equal(anchorToRingRef(stored!), res.prev);
  }
});

test("the rotation: the ring it stores and the flip's compare-and-swap name the anchor it read - none before a first ring", async () => {
  for (const anchor of ["d0".repeat(32), null]) {
    let stored: string | null | undefined;
    let flipped: string | null | undefined;
    const signer = { privKey: "0x01", address: "0x" + "f1".repeat(20) };
    const steps: RotationSteps = {
      parent: PARENT,
      self: A.address,
      seed: SEED,
      chain: anchor ? { ringRef: anchor, gen: 0, secrets: [] } : null,
      readAnchor: async () => anchor,
      readCoOwners: async () => [A.address, B.address, R.address],
      fetchRing: async () =>
        ringWithMembers({ parent: PARENT, seed: SEED, chain: null, current: null, onChain: [A.address, B.address, R.address], add: [await memberOf(PARENT, A), await memberOf(PARENT, B)] }),
      selfMember: () => memberOf(PARENT, A),
      newSecret: () => hex(newAccountSecret()),
      keysOf: async (secret) => ({ secret, feedSigner: signer, orderKeyRef: "0b".repeat(32), orderPublicKey: new Uint8Array(), organiserKey: "0x" + "0e".repeat(20) }),
      loadPending: async () => null,
      savePending: async () => {},
      clearPending: async () => {},
      copyUnits: async () => [],
      holdWrites: () => () => {},
      bindWrites: () => () => {},
      alive: () => true,
      finishPlan: async () => ({ sites: [], pages: [] }),
      moveSite: async () => {},
      movePage: async () => {},
      finishProgress: () => {},
      storeRing: async (args) => ((stored = args.prevRing), "e1".repeat(32)),
      organiserKeyMove: async () => null,
      flip: async (_g, ring) => ((flipped = ring.prev), { confirmed: true }),
      adopt: async () => {},
      after: Object.fromEntries(AFTER_STEPS.filter((s) => s !== "sites" && s !== "pages").map((s) => [s, async () => {}])) as RotationSteps["after"],
      progress: () => {},
    };
    await rotateOnRemoval(steps, [R.address]);
    assert.equal(stored, anchor, `stored ring's prev (${anchor ?? "none"})`);
    assert.equal(flipped, anchor, "the flip's compare-and-swap");
  }
  // ...and the live writer puts exactly that on the ring it builds.
  assert.match(read("../src/lib/keyring/rotate-live.ts"), /storeRing: async \(\{ gen, secret, prevRing, members \}\) => \{[\s\S]*?prev: prevRing \? `0x\$\{prevRing\}` : NO_RING,/);
});

test("a recovery's ring names the one it replaces, and carries everyone on it (two doors PR 4)", () => {
  // End to end in code-recover.test.ts: the simulated account takes a ring only over the one it anchors.
  const put = read("../src/lib/auth/code-recover.ts");
  assert.match(put, /const ring = await ringWithMembers\(\{[^}]*current: \{ ref: chain\.ringRef, ring: now\.ring \},[^}]*carryUnlisted: true,\s*recovery: true,\s*\}\);\s*const next = await io\.storeRing\(ring\);/);
  assert.match(put, /\{ prev: chain\.ringRef, next \},/);
});

test("no other ring writer in the app: every call that builds or stores a ring, across apps/web/src - a new one must come with its own case here", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|svelte)$/.test(name) ? [p] : [];
    });
  const calls: string[] = [];
  for (const file of walk(src)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (/^\s*(\*|\/\/)/.test(line) || /function (buildKeyRing|storeKeyRing)\(/.test(line)) continue;
      for (const m of line.matchAll(/\b(buildKeyRing|storeKeyRing)\(/g)) calls.push(`${relative(src, file)}:${m[1]}`);
    }
  }
  assert.deepEqual(calls.sort(), [
    "lib/auth/code-recover-live.ts:storeKeyRing", // a recovery stores ringWithMembers' ring: its own case below
    "lib/keyring/account-keys.ts:storeKeyRing", // ringForChange stores ringWithMembers' ring
    "lib/keyring/account-keys.ts:storeKeyRing", // ringForSeedOnlyAdd (an email sign-in's add): its own case above
    "lib/keyring/members.ts:buildKeyRing", // ringWithMembers
    "lib/keyring/rotate-live.ts:buildKeyRing", // the rotation's storeRing
    "lib/keyring/rotate-live.ts:storeKeyRing",
  ]);
});
