/**
 * Does the server take a recovery code's key as it stands (two doors PR 4, item 1)? A code is a door on
 * a Safe account, never a login: getting back in with one signs a short session with the code's owner
 * key, and that session does exactly three things - reads the account fresh, writes the new passkey's
 * device record, and has the op that adds the passkey sponsored and sent.
 *
 * Every key here is a real code's (`recoveryCodeDoorKeys`), and what the sign-in rule answers is what
 * the routes and the sponsor are given, so nothing between them is assumed. The account has lost its
 * only passkey: nothing in this file but the code ever signs for it. Reads of Base are mocked.
 */

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { Wallet, type TypedDataField } from "ethers";
import {
  AuthErrorCode,
  DEVICE_GRANT_DOMAIN,
  DEVICE_GRANT_REVOKE_TYPES,
  DEVICE_GRANT_TYPES,
  SESSION_DOMAIN,
  SESSION_PURPOSE,
  SESSION_TYPES,
  credentialTagOf,
  type DeviceGrantMessage,
} from "@woco/shared";
import { newRecoveryCode, recoveryCodeDoorKeys, type RecoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { planAddOwner, planRemoveOwners } from "@woco/shared/safe/calls";
import type { SafeOwnersRead } from "@woco/shared/safe/owner-read";

const originalCwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "woco-recovery-code-session-"));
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
const { bindTicket, releaseMovedTicket } = await import("../src/lib/gate/store.js");
const { checkAttendeeGate } = await import("../src/lib/gate/check.js");
const { gateUnlocks } = await import("../src/routes/safe-op.js");
const { safeRefreshRoutes } = await import("../src/routes/safe-refresh.js");
const { deviceGrantRoutes } = await import("../src/routes/device-grants.js");
const { SafeSponsorError } = await import("../src/lib/safe-gas/policy.js");
const { body: sponsorBody, deployedState, harness, ownerSignature, ref } = await import("./safe-gas-fixtures.js");
import type { AppEnv } from "../src/types.js";
type SafeFetchResult = import("../src/lib/auth/safe-signer.js").SafeFetchResult;
type Session = Awaited<ReturnType<typeof verifyDelegationOn>>;

/** A recovery is minutes, not the 30 days a sign-in's session lasts. */
const RECOVERY_SESSION_MS = 10 * 60_000;

const types = (t: object) => t as unknown as Record<string, TypedDataField[]>;
const newNonce = () => `0x${randomBytes(32).toString("hex")}`;
const lc = (w: Wallet) => w.address.toLowerCase();
const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;

let door: RecoveryCodeDoorKeys;
let LOST: Wallet; // the passkey that made the account; gone
let CODE: Wallet; // the code's owner key
let FRESH: Wallet; // the passkey the recovery makes
let PARENT: string;
let chain: () => SafeFetchResult;

const dep = (owners: Wallet[], block: number, threshold = 1): SafeOwnersRead => ({
  block,
  deployed: true,
  owners: owners.map(lc).sort(),
  threshold,
});

beforeEach(() => {
  door = recoveryCodeDoorKeys(newRecoveryCode().bytes);
  LOST = Wallet.createRandom() as unknown as Wallet;
  CODE = new Wallet(hex(door.ownerKey));
  FRESH = Wallet.createRandom() as unknown as Wallet;
  PARENT = safeAccountAddress(lc(LOST));
  signer._resetSafeSignerForTests();
  rmSync(join(dir, ".data"), { recursive: true, force: true });
  store._resetSafeAccountsForTests();
  grants.__resetDeviceGrantsForTest();
  chain = () => dep([LOST, CODE], 50);
  signer._setSafeOwnersFetchForTests(async () => chain());
});

/** A session signed by `w` for the account, as the client signs one, but short. */
async function signIn(w: Wallet, issuedAt = Date.now()): Promise<Session> {
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST,
    parent: PARENT,
    session: session.address,
    purpose: SESSION_PURPOSE,
    nonce,
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(issuedAt + RECOVERY_SESSION_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`),
    clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await w.signTypedData(SESSION_DOMAIN, types(SESSION_TYPES), message);
  return verifyDelegationOn("safe", { message, parentSig }, session.address, [HOST], { lookupDeviceGrant: grants.lookupDeviceGrant });
}
const refused = (r: Session, code?: string) => {
  assert.equal(r.valid, false);
  assert.equal(r.code, code);
};
async function admitted(): Promise<Session> {
  const s = await signIn(CODE);
  assert.equal(s.valid, true, s.error);
  return s;
}

/** The routes, given exactly what the sign-in rule answered for the code's session. */
function appFor(s: Session) {
  const auth: MiddlewareHandler<AppEnv> = async (c, next) => {
    c.set("body", JSON.parse(await c.req.text()));
    c.set("parentAddress", s.parentAddress!);
    c.set("parentKind", s.parentKind);
    c.set("sessionRank", s.rank);
    c.set("delegationSigner", s.delegationSigner);
    await next();
  };
  const app = new Hono<AppEnv>();
  app.route("/refresh", safeRefreshRoutes(auth));
  app.route("/grants", deviceGrantRoutes("safe", auth));
  return async (path: string, body: unknown) => {
    const r = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": `10.${randomBytes(3).join(".")}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as Record<string, any> };
  };
}
const unlock = () => bindTicket({ seriesId: `series-${PARENT}`, edition: 1, eventId: `event-${PARENT}`, route: "claim", parentAddress: PARENT });

async function recordBody(by: Wallet, grantee: Wallet, minBlock = 50) {
  const grant: DeviceGrantMessage = {
    parent: PARENT,
    grantee: lc(grantee),
    credentialTag: credentialTagOf(new TextEncoder().encode(grantee.address)),
    issuedAt: Math.floor(Date.now() / 1000),
    nonce: newNonce(),
  };
  return { grant, grantSig: await by.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_TYPES), grant), minBlock };
}

/** The sponsor over the same account, unlocked by the real gate rule. */
function sponsorFor(s: Session, owners = [LOST, CODE]) {
  const h = harness({ isUnlocked: async (a) => gateUnlocks(await checkAttendeeGate(a)), wasUnlocked: store.safeAccountUnlockedOnce });
  h.chain.state = deployedState({ owners: owners.map(lc) });
  return { h, caller: { parentAddress: s.parentAddress!, delegationSigner: s.delegationSigner, ip: "198.51.100.9" } };
}
const listed = () => [lc(LOST), lc(CODE)];
const addFresh = () => planAddOwner(listed(), lc(FRESH), { prev: ref(1), next: ref(2) });
async function notSponsored(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof SafeSponsorError, String(e));
    assert.equal(e.code, code, e.message);
    return true;
  });
}

// ── The session ─────────────────────────────────────────────────────────────

test("a listed code's key signs a ten-minute session: an owner's, on the Safe account, naming the code's key", async () => {
  const s = await admitted();
  assert.equal(s.rank, "owner");
  assert.equal(s.parentKind, "safe");
  assert.equal(s.delegationSigner, lc(CODE));
  assert.equal(s.parentAddress?.toLowerCase(), PARENT);
  assert.equal(grants.lookupDeviceGrant(PARENT, lc(CODE)), undefined, "and it needed no device record");
});

test("a code that is not on the account is refused, with no code the app would act on", async () => {
  chain = () => dep([LOST], 50);
  refused(await signIn(CODE));
});

test("a code taken off the account is refused as a removed device", async () => {
  await admitted();
  chain = () => dep([LOST], 60);
  await signer.refreshSafeAccount(PARENT, lc(LOST));
  refused(await signIn(CODE), AuthErrorCode.DEVICE_REMOVED);
});

test("a code whose device record was revoked is refused even while the chain still lists it", async () => {
  assert.equal((await grants.submitDeviceGrant(PARENT, await recordBody(LOST, CODE), (k, p) => signer.isSafeSigner(k, p))).ok, true);
  const revoke = { parent: PARENT, grantee: lc(CODE), nonce: newNonce() };
  const revokeSig = await LOST.signTypedData(DEVICE_GRANT_DOMAIN, types(DEVICE_GRANT_REVOKE_TYPES), revoke);
  assert.equal((await grants.submitDeviceGrantRevoke(PARENT, { revoke, revokeSig }, (k, p) => signer.isSafeSigner(k, p))).ok, true);
  refused(await signIn(CODE), AuthErrorCode.DEVICE_REMOVED);
});

test("an account needing two signatures, one not yet onchain, or one that cannot be read: the code does not get in", async () => {
  chain = () => dep([LOST, CODE], 50, 2);
  refused(await signIn(CODE));
  signer._resetSafeSignerForTests();
  signer._setSafeOwnersFetchForTests(async () => chain());
  store._resetSafeAccountsForTests();
  chain = () => ({ block: 50, deployed: false, owners: [], threshold: 0 });
  refused(await signIn(CODE));
  chain = () => "error";
  refused(await signIn(CODE));
});

// ── What the recovery does with it ──────────────────────────────────────────

test("the code's session reads the account fresh and writes the new passkey's device record, signed by the code", async () => {
  unlock();
  const post = appFor(await admitted());
  const read = await post("/refresh", {});
  assert.equal(read.status, 200, JSON.stringify(read.json));
  assert.deepEqual(read.json.data.owners, listed().sort());
  const r = await post("/grants", await recordBody(CODE, FRESH));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(grants.lookupDeviceGrant(PARENT, lc(FRESH))?.active, true);
});

test("the op that adds the passkey and moves the ring is paid for and sent on the code's signature alone", async () => {
  unlock();
  const { h, caller } = sponsorFor(await admitted());
  const b = sponsorBody(addFresh(), {}, PARENT);
  const answer = await h.policy.sponsor(b, caller);
  // The new passkey is not an owner yet: only the code (or the lost passkey) can sign this op.
  const { signature: wrong } = ownerSignature(b, answer, Buffer.from(FRESH.privateKey.slice(2), "hex"));
  await notSponsored(h.policy.send({ userOpHash: answer.userOpHash, signature: wrong }, caller.ip), "not_your_account");
  const { signature } = ownerSignature(b, answer, door.ownerKey);
  assert.equal((await h.policy.send({ userOpHash: answer.userOpHash, signature }, caller.ip)).userOpHash, answer.userOpHash);
  assert.equal(h.bundler.sent.length, 1);
});

test("a code taken off after its session began gets no gas: the sponsor asks the chain again", async () => {
  unlock();
  const { h, caller } = sponsorFor(await admitted(), [LOST]);
  await notSponsored(h.policy.sponsor(sponsorBody(planAddOwner([lc(LOST)], lc(FRESH), { prev: ref(1), next: ref(2) }), {}, PARENT), caller), "not_your_account");
  assert.equal(h.bundler.sponsored.length, 0);
});

test("once the passkey is on, it signs in for itself and can have the lost one taken off", async () => {
  unlock();
  assert.equal((await appFor(await admitted())("/grants", await recordBody(CODE, FRESH))).status, 200);
  chain = () => dep([LOST, CODE, FRESH], 60);
  signer._resetSafeSignerForTests();
  signer._setSafeOwnersFetchForTests(async () => chain());
  // A record's own clock is whole seconds, and a session must be newer than it.
  const s = await signIn(FRESH, Date.now() + 1_000);
  assert.equal(s.valid, true, s.error);
  assert.equal(s.delegationSigner, lc(FRESH));
  const three = [lc(LOST), lc(CODE), lc(FRESH)];
  const { h, caller } = sponsorFor(s, [LOST, CODE, FRESH]);
  await h.policy.sponsor(sponsorBody(planRemoveOwners(three, [lc(LOST)]), {}, PARENT), caller);
});

// ── What it needs of the account ────────────────────────────────────────────

test("an account NEVER unlocked: its code signs in, but neither the record nor the gas is given", async () => {
  const s = await admitted();
  const r = await appFor(s)("/grants", await recordBody(CODE, FRESH));
  assert.equal(r.status, 403);
  assert.equal(r.json.code, "ticket_required");
  const { h, caller } = sponsorFor(s);
  await notSponsored(h.policy.sponsor(sponsorBody(addFresh(), {}, PARENT), caller), "locked");
});

test("an account that has LOCKED AGAIN: the code gets the new passkey its record and gas, and the lost one can go", async () => {
  // Unlocked when the code was made: that change wrote the code's record and was paid for.
  unlock();
  assert.equal((await grants.submitDeviceGrant(PARENT, await recordBody(LOST, CODE), (k, p) => signer.isSafeSigner(k, p))).ok, true);
  signer.noteSafeAccountSponsored(PARENT, { unlocked: true });
  // Its ticket is replaced or sold on.
  assert.equal(releaseMovedTicket(`event-${PARENT}`, `series-${PARENT}`, 1, `0x${"99".repeat(20)}`), true);
  assert.equal(gateUnlocks(await checkAttendeeGate(PARENT)), false);
  const s = await signIn(CODE, Date.now() + 1_000);
  assert.equal(s.valid, true, s.error);
  const r = await appFor(s)("/grants", await recordBody(CODE, FRESH));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const add = sponsorFor(s);
  await add.h.policy.sponsor(sponsorBody(addFresh(), {}, PARENT), add.caller);
  const three = [LOST, CODE, FRESH];
  const off = sponsorFor(s, three);
  await off.h.policy.sponsor(sponsorBody(planRemoveOwners(three.map(lc), [lc(LOST)]), {}, PARENT), off.caller);
});
