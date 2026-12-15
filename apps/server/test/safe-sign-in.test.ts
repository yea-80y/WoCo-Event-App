/**
 * Who may sign in for a Safe account (Phase 5, slice 5a; Fable consult 12-03, answer 2).
 *
 * The rule, under the Safe stack (key = the key that signed the delegation, parent = the account):
 *   a REVOKED device record                      -> DEVICE_REMOVED, before any chain read
 *   not an owner (threshold-1 standing):
 *     no record and the key's removal on record  -> DEVICE_REMOVED (evidence)
 *     otherwise                                  -> refused, no code
 *   an active record, delegated at/before its notBefore -> refused, no code
 *   delegated at/before the key last LEFT the set (leftAt) -> refused, no code
 *   otherwise                                    -> admitted: rank owner, parentKind "safe"
 *
 * A record never admits. An ACTIVE record never earns DEVICE_REMOVED: the client forgets the
 * device on that code, and an active record that postdates a removal says the key is coming back.
 * ERC-1271 / 6492 are never offered: zero chain reads, whatever the coinbase flag says.
 *
 * The Safe owner read is mocked at its seam; every decision is the real code.
 */

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { Wallet, type TypedDataField } from "ethers";
import {
  AuthErrorCode,
  DEVICE_GRANT_DOMAIN,
  DEVICE_GRANT_REVOKE_TYPES,
  DEVICE_GRANT_TYPES,
  FEATURES,
  SESSION_DOMAIN,
  SESSION_EXPIRY_MS,
  SESSION_PURPOSE,
  SESSION_TYPES,
  credentialTagOf,
  type DeviceGrantMessage,
} from "@woco/shared";
import { safeAccountAddress } from "@woco/shared/safe/account";
import type { SafeOwnersRead } from "@woco/shared/safe/owner-read";

const originalCwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "woco-safe-sign-in-"));
process.chdir(dir);
after(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});
const HOST = "test.woco.local";
process.env.ALLOWED_HOSTS = HOST;

const signer = await import("../src/lib/auth/safe-signer.js");
const store = await import("../src/lib/auth/safe-accounts.js");
const grants = await import("../src/lib/auth/device-grants.js");
const { verifyDelegationOn } = await import("../src/lib/auth/verify-delegation.js");
type SafeFetchResult = import("../src/lib/auth/safe-signer.js").SafeFetchResult;

const types = (t: object) => t as unknown as Record<string, TypedDataField[]>;
const newNonce = () => `0x${randomBytes(32).toString("hex")}`;
const lc = (w: Wallet) => w.address.toLowerCase();

let A: Wallet; // the first passkey: the account is CREATE2 over it, and it never has a record
let B: Wallet; // a passkey added later
let C: Wallet; // a key that is not on the account
let PARENT: string;
let chain: () => SafeFetchResult;
let reads: number;

const dep = (owners: Wallet[], block: number, threshold = 1): SafeOwnersRead => ({
  block,
  deployed: true,
  owners: owners.map(lc).sort(),
  threshold,
});

beforeEach(() => {
  A = Wallet.createRandom();
  B = Wallet.createRandom();
  C = Wallet.createRandom();
  PARENT = safeAccountAddress(lc(A));
  signer._resetSafeSignerForTests();
  rmSync(join(dir, ".data"), { recursive: true, force: true });
  store._resetSafeAccountsForTests();
  grants.__resetDeviceGrantsForTest();
  reads = 0;
  chain = () => dep([A, B], 50);
  signer._setSafeOwnersFetchForTests(async () => {
    reads++;
    return chain();
  });
});

async function delegation(w: Wallet, opts: { parent?: string; issuedAt?: number } = {}) {
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST,
    parent: opts.parent ?? PARENT,
    session: session.address,
    purpose: SESSION_PURPOSE,
    nonce,
    issuedAt: new Date(opts.issuedAt ?? Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`),
    clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await w.signTypedData(SESSION_DOMAIN, types(SESSION_TYPES), message);
  return { session, delegation: { message, parentSig } };
}
const check = (d: Awaited<ReturnType<typeof delegation>>, deps: object = {}) =>
  verifyDelegationOn("safe", d.delegation, d.session.address, [HOST], { lookupDeviceGrant: grants.lookupDeviceGrant, ...deps });
const verify = async (w: Wallet, opts: Parameters<typeof delegation>[1] = {}) => check(await delegation(w, opts));

const ownerCheck = (s: string, p: string) => signer.isSafeSigner(s, p);
async function addRecord(by: Wallet, grantee: Wallet) {
  const g: DeviceGrantMessage = {
    parent: PARENT,
    grantee: lc(grantee),
    credentialTag: credentialTagOf(new TextEncoder().encode(grantee.address)),
    issuedAt: Math.floor(Date.now() / 1000),
    nonce: newNonce(),
  };
  const r = await grants.submitDeviceGrant(PARENT, { grant: g, grantSig: await by.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_TYPES), g) }, ownerCheck);
  assert.equal(r.ok, true, JSON.stringify(r));
}
async function revokeRecord(by: Wallet, grantee: Wallet) {
  const revoke = { parent: PARENT, grantee: lc(grantee), nonce: newNonce() };
  const r = await grants.submitDeviceGrantRevoke(
    PARENT,
    { revoke, revokeSig: await by.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_REVOKE_TYPES), revoke) },
    ownerCheck,
  );
  assert.equal(r.ok, true, JSON.stringify(r));
}
/** A fresh read, as the refresh route makes after an owner change; records and floors. */
const seen = (read: SafeOwnersRead) => {
  chain = () => read;
  return signer.refreshSafeAccount(PARENT, lc(A));
};
const refused = (r: { valid: boolean; code?: string }, code?: string) => {
  assert.equal(r.valid, false);
  assert.equal(r.code, code);
};

// ── Admitted ────────────────────────────────────────────────────────────────

test("an owner with no record signs in: rank owner, parentKind safe, the key named", async () => {
  for (const w of [A, B]) {
    const r = await verify(w);
    assert.equal(r.valid, true, r.error);
    assert.equal(r.rank, "owner");
    assert.equal(r.parentKind, "safe");
    assert.equal(r.delegationSigner, lc(w));
    assert.equal(r.parentAddress?.toLowerCase(), PARENT);
  }
});

test("an owner holding an active record signs in as an owner; the record adds nothing", async () => {
  await addRecord(A, B);
  const r = await verify(B);
  assert.equal(r.valid, true, r.error);
  assert.equal(r.rank, "owner");
});

test("a never-seen account on an unreadable chain: the first passkey's counterfactual admits it, no other key", async () => {
  chain = () => "error";
  assert.equal((await verify(A)).valid, true);
  refused(await verify(C));
});

// ── Refused without a code ──────────────────────────────────────────────────

test("Phase 3 gate: an ACTIVE record and a key that is not an owner = refused, no code", async () => {
  await addRecord(A, C);
  refused(await verify(C));
});

test("threshold 2: a listed key alone is not a signer; refused, no code", async () => {
  chain = () => dep([A, B], 50, 2);
  refused(await verify(B));
});

test("re-add race: active record + floor + not yet back on the set = no code (the client would forget the device)", async () => {
  assert.equal((await verify(B)).valid, true);
  await seen(dep([A], 60));
  assert.equal(signer.safeKeyRemovedAt(PARENT, lc(B)), 60);
  await addRecord(A, B); // the add flow writes the record FIRST, then sends the op
  refused(await verify(B));
});

test("a stale delegation on an active record = no code; a fresh one signs in", async () => {
  const old = await delegation(B, { issuedAt: Date.now() - 10_000 });
  await addRecord(A, B);
  await revokeRecord(A, B);
  await addRecord(A, B); // notBefore = the removal
  refused(await check(old));
  assert.equal((await verify(B, { issuedAt: Date.now() + 1_000 })).valid, true);
});

test("2c leftAt: a session from before the key left stays dead after it is added back, no code", async () => {
  const old = await delegation(B, { issuedAt: Date.now() - 5_000 });
  assert.equal((await check(old)).valid, true);
  await seen(dep([A], 60));
  await seen(dep([A, B], 70));
  assert.equal(signer.safeKeyRemovedAt(PARENT, lc(B)), undefined, "back on the set: the floor is gone");
  refused(await check(old));
  assert.equal((await verify(B, { issuedAt: Date.now() + 1_000 })).valid, true, "a session delegated after it is fine");
});

test("the boundaries are AT: delegated exactly at notBefore or exactly at leftAt = refused; a millisecond later admits", async () => {
  await addRecord(A, B);
  await revokeRecord(A, B);
  await addRecord(A, B);
  const notBefore = (await grants.lookupDeviceGrant(PARENT, lc(B)))?.notBefore;
  assert.equal(typeof notBefore, "number", "the re-added record carries the removal's notBefore");
  refused(await verify(B, { issuedAt: notBefore! }));
  assert.equal((await verify(B, { issuedAt: notBefore! + 1 })).valid, true);

  await seen(dep([A], 60));
  await seen(dep([A, B], 70));
  const leftAt = signer.safeKeyLeftAt(PARENT, lc(B));
  assert.equal(typeof leftAt, "number");
  assert.ok(leftAt! > notBefore!, "the key left after the record's removal");
  refused(await verify(B, { issuedAt: leftAt! }));
  assert.equal((await verify(B, { issuedAt: leftAt! + 1 })).valid, true);
});

test("Fable 5a sign-off 1: a revoke that lands while the owner read is in flight is seen - DEVICE_REMOVED", async () => {
  await addRecord(A, B);
  signer._resetSafeSignerForTests(); // a cold cache: this sign-in reads the chain
  let entered!: () => void;
  const inRead = new Promise<void>((r) => (entered = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  signer._setSafeOwnersFetchForTests(async () => {
    reads++;
    entered();
    await held;
    return dep([A, B], 50);
  });
  const pending = verify(B);
  await inRead;
  // The revoke lands now (its owner check stubbed: a second read would join the held one).
  const revoke = { parent: PARENT, grantee: lc(B), nonce: newNonce() };
  const r = await grants.submitDeviceGrantRevoke(
    PARENT,
    { revoke, revokeSig: await A.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_REVOKE_TYPES), revoke) },
    async () => true,
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  release();
  refused(await pending, AuthErrorCode.DEVICE_REMOVED);
});

test("Fable 5a sign-off 5: an unreadable grant store is 'unknown' - the owner set decides, and no code is said", async () => {
  await addRecord(A, B);
  await revokeRecord(A, B);
  refused(await verify(B), AuthErrorCode.DEVICE_REMOVED);

  // The file is present but unreadable (a restore gone wrong): the server cannot see the revoke.
  grants.__resetDeviceGrantsForTest();
  mkdirSync(join(dir, ".data"), { recursive: true });
  writeFileSync(join(dir, ".data", "device-grants.json"), "{ not json");
  assert.equal(grants.deviceGrantsReadable(), false);
  // Stay open (the chain is the authority; `deviceGrants` pages): B is still on the set, so admitted.
  assert.equal((await verify(B)).valid, true, "a key on the owner set is admitted while the registry is unreadable");
  // Off the set with a floor on record: refused, but WITHOUT the code - the record cannot be known.
  await seen(dep([A], 60));
  assert.equal(signer.safeKeyRemovedAt(PARENT, lc(B)), 60);
  refused(await verify(B));
  grants.__resetDeviceGrantsForTest();
  rmSync(join(dir, ".data", "device-grants.json"), { force: true });
});

test("not an owner and nothing on record (an outage, a spent budget) = no code, nothing forgotten", async () => {
  refused(await verify(C));
  chain = () => "error";
  refused(await verify(C));
  signer._resetSafeSignerForTests();
  chain = () => dep([A, B], 50);
  reads = 0;
  const r = await check(await delegation(B), { chainReadAllowed: () => false });
  refused(r);
  assert.equal(reads, 0, "the read budget reaches the Safe read");
});

test("an old client's Kernel-parent delegation is refused without a code", async () => {
  chain = () => "not-safe";
  refused(await verify(A, { parent: "0x" + "77".repeat(20) }));
});

test("a wallet delegation (the parent signed itself) is refused while wallet login is off", async () => {
  const r = await verify(A, { parent: A.address });
  assert.equal(r.valid, false);
  assert.equal(r.code, AuthErrorCode.SESSION_INVALID);
});

// ── DEVICE_REMOVED: only on evidence, never on an active record ─────────────

test("a REVOKED record = DEVICE_REMOVED before any chain read, though the chain still lists the key", async () => {
  await addRecord(A, B);
  await revokeRecord(A, B);
  signer._resetSafeSignerForTests();
  signer._setSafeOwnersFetchForTests(async () => {
    reads++;
    return chain();
  });
  reads = 0;
  refused(await verify(B), AuthErrorCode.DEVICE_REMOVED);
  assert.equal(reads, 0);
});

test("no record, off the set, its removal on record = DEVICE_REMOVED (the first passkey's case)", async () => {
  assert.equal((await verify(A)).valid, true);
  await seen(dep([B], 60));
  refused(await verify(A), AuthErrorCode.DEVICE_REMOVED);
  chain = () => "error";
  refused(await verify(A), AuthErrorCode.DEVICE_REMOVED);
});

test("no record, off the set, NO removal on record = no code", async () => {
  chain = () => dep([A], 50);
  assert.equal((await verify(A)).valid, true);
  refused(await verify(B));
});

// ── Smart-wallet signatures are never offered ───────────────────────────────

test("1271/6492 and any non-65-byte signature: refused with zero chain reads, the coinbase flag on or off", async () => {
  const features = FEATURES as { coinbaseLoginAllowed: boolean };
  const calls = { verify: 0, owner: 0, deployed: 0 };
  const deps = {
    isKernelKnownDeployedOnAnyChain: () => (calls.deployed++, false),
    readKernelOwner: async () => (calls.owner++, null),
    verifySmartWalletTypedData: async () => (calls.verify++, true),
  };
  const was = features.coinbaseLoginAllowed;
  try {
    for (const flag of [false, true]) {
      features.coinbaseLoginAllowed = flag;
      for (const sig of ["0x" + "ab".repeat(300), "0x" + "ab".repeat(64), "0x" + "00".repeat(65), "0x"]) {
        const d = await delegation(A);
        d.delegation.parentSig = sig;
        reads = 0;
        refused(await check(d, deps));
        assert.equal(reads, 0, `sig ${sig.length} flag ${flag}`);
      }
    }
  } finally {
    features.coinbaseLoginAllowed = was;
  }
  assert.deepEqual(calls, { verify: 0, owner: 0, deployed: 0 });
});

// ── The stack is bound once ─────────────────────────────────────────────────

test("only verify-delegation.ts names verifyDelegationOn in the server source: no request path picks a stack", () => {
  const SRC = fileURLToPath(new URL("../src/", import.meta.url));
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(".ts") && /\bverifyDelegationOn\b/.test(readFileSync(p, "utf8"))) hits.push(relative(SRC, p).split(sep).join("/"));
    }
  };
  walk(SRC);
  assert.deepEqual(hits, ["lib/auth/verify-delegation.ts"]);
});
