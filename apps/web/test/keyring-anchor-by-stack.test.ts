/**
 * Phase 5b3, Fable C9 (tests 23-24): the unlock's key-ring check reads the anchor through the store's
 * host - the Safe state read on Base under Safe - and the unlock's own writes (enrolment, the removal
 * left here, organiser keys left behind) wait for this stack's owner changes (5b4).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadAccountChain, type AccountKeysHost, type KeysVerdict, type UnlockedSeed } from "../src/lib/keyring/account-keys.js";

const SEED_ADDR = `0x${"a1".repeat(20)}`;
const PARENT = `0x${"c2".repeat(20)}`;
const RING = "ab".repeat(32);

function host(o: { anchor: string | null | "error"; chain: UnlockedSeed["chain"]; ownerChanges?: boolean }) {
  const calls: string[] = [];
  let verdict: KeysVerdict = "pending";
  const unlocked: UnlockedSeed = { seedAddress: SEED_ADDR, parent: PARENT, seed: `0x${"5e".repeat(32)}`, expiresAt: null, chain: o.chain };
  const touch = (name: string) => () => {
    calls.push(name);
    throw new Error(`${name} must not run here`);
  };
  const h = {
    isPasskey: () => true,
    deviceRole: () => false,
    unlocked: () => unlocked,
    setChain: touch("setChain"),
    lockGen: () => 1,
    passkeyKeys: () => ({ seedKek: new Uint8Array(32) }) as never,
    ownerKey: () => null,
    self: () => SEED_ADDR,
    relock: touch("relock"),
    setVerdict: (v: KeysVerdict) => {
      verdict = v;
    },
    setNotice: touch("setNotice"),
    commitSigner: () => calls.push("commitSigner"),
    requireCurrentKeys: touch("requireCurrentKeys"),
    currentKeysConfirmed: touch("currentKeysConfirmed"),
    anchorMemo: () => null,
    setAnchorMemo: () => {},
    ensurePasskeyKey: touch("ensurePasskeyKey"),
    ensureKernel: touch("ensureKernel"),
    kernel: touch("kernel"),
    coOwnerHost: touch("coOwnerHost"),
    removeRecordAfterList: touch("removeRecordAfterList"),
    signTypedDataAsHolder: touch("signTypedDataAsHolder"),
    setRemovalProgress: touch("setRemovalProgress"),
    setPendingRemoval: touch("setPendingRemoval"),
    setRemovalDone: touch("setRemovalDone"),
    parent: () => PARENT,
    seedLockedMessage: () => "locked",
    readRingAnchor: async (account: string) => {
      calls.push(`anchor ${account}`);
      return o.anchor;
    },
    ownerChanges: () => o.ownerChanges ?? false,
  } as unknown as AccountKeysHost;
  return { h, calls, verdict: () => verdict };
}

const chainAt = (ringRef: string) => ({ ringRef, gen: 1, secrets: [`0x${"11".repeat(32)}`] });

test("23: the unlock asks the host for the anchor; the ring it holds is current -> ok and the signer committed", async () => {
  const t = host({ anchor: RING, chain: chainAt(RING) });
  await loadAccountChain(t.h, SEED_ADDR, PARENT, 1, "unlock");
  assert.equal(t.verdict(), "ok");
  assert.deepEqual(t.calls, [`anchor ${PARENT}`, "commitSigner"]);
});

test("23: no answer from the anchor read -> nothing signs (verdict unknown, no signer)", async () => {
  const t = host({ anchor: "error", chain: chainAt(RING) });
  await loadAccountChain(t.h, SEED_ADDR, PARENT, 1, "unlock");
  assert.equal(t.verdict(), "unknown");
  assert.ok(!t.calls.includes("commitSigner"));
});

test("24: under Safe (no owner changes yet) the unlock's own writes do not run", async () => {
  const t = host({ anchor: RING, chain: chainAt(RING), ownerChanges: false });
  await loadAccountChain(t.h, SEED_ADDR, PARENT, 1, "unlock");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(t.calls, [`anchor ${PARENT}`, "commitSigner"], "no enrolment, no removal resume, no organiser-key scan");
});

test("the anchor is read only through the host: the unlock path imports no Kernel reader", () => {
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const body = (name: string) => {
    const i = src.indexOf(name);
    const j = src.indexOf("\n}\n", i);
    return src.slice(i, j);
  };
  for (const fn of ["export async function readAnchor", "export async function loadAccountChain", "export async function verifyCurrentKeys", "async function syncKeyRing"]) {
    assert.doesNotMatch(body(fn), /kernel-account/, fn);
  }
  assert.match(body("export async function readAnchor"), /await h\.readRingAnchor\(account\)/);
  assert.match(body("async function syncKeyRing"), /readAnchor: \(account\) => h\.readRingAnchor\(account\)/);
  assert.match(body("export async function loadAccountChain"), /if \(keys && h\.ownerChanges\(\)\) \{[\s\S]*enrolSelfOnce[\s\S]*removalLeftHere/);
});
