/**
 * Getting back into an account with a recovery code (two doors PR 4). The live wiring runs against the in-memory chain, a
 * faked gateway and a stand-in for WoCo's server; every key, ring, envelope, session and record is a real one. Test names
 * T2.5-T3.4 are the design's (Fable 12-11).
 *
 * MUTATIONS these catch: a code the chain does not list getting in (T2.5); the ring's generation 0 not compared with the
 * envelope's seed (T2.6); the kit's address believed over the chain; anything written before the code opens the account;
 * the new passkey's ring not opened before the change; a change that may have landed called "not added", or the reverse; a
 * second try that adds twice; the twelfth way in refused or a thirteenth let in; the code signing after it was closed.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { verifyTypedData } from "ethers";
import { passkeyAccountKeys, SESSION_DOMAIN, SESSION_TYPES, type SessionDelegation } from "@woco/shared";
import { newRecoveryCode, recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import { openBoxJson, orderSealContext, sealBoxJson, type SealedBoxV2 } from "@woco/shared/crypto/sealed-box";
import { PASSKEY_RECORD_V2, passkeyRecordCommit } from "@woco/shared/auth/passkey-record";
import { accountKeysOf, newAccountSecret } from "@woco/shared/keyring/account-secret";
import { buildKeyRing, encodeKeyRing, NO_RING, parseKeyRing } from "@woco/shared/keyring/ring";
import { MAX_RECOVERY_OWNERS } from "@woco/shared/safe/stack";
import type { SafeAccountState } from "@woco/shared/safe/account-state";
import { bytesTreeChunks, bytesTreeRoot } from "@woco/shared/swarm/bytes-tree";
import type { CodeDoor } from "../src/lib/auth/code-door.ts";
import {
  CodeRecoverRefusedError,
  kitAddress,
  openWithCode,
  PASSKEY_NOT_ADDED_MESSAGE,
  PasskeyMaybeAddedError,
  PasskeyNotAddedError,
  putPasskeyOn,
  RECOVER_CLOSED_MESSAGE,
  type CodeRecoverRefusal,
  type OpenedAccount,
  type PutPasskeyIo,
  type RecoveredAccount,
} from "../src/lib/auth/code-recover.ts";
import { RecoveredNotSignedInError, RECOVERY_LIMIT_MS, startRecovery, type CodeRecoveryHost } from "../src/lib/auth/code-recovery.ts";
import { liveCodeRecoverIo, type RecoveryPasskey } from "../src/lib/auth/code-recover-live.ts";
import { readDoorKind } from "../src/lib/auth/door-kinds.ts";
import { checkLinkAnswer } from "../src/lib/auth/link-answer-check.ts";
import { credentialIdBytes } from "../src/lib/auth/passkey-record.ts";
import { appOwnerAddress, appOwnerSigner, readAccount, SafeOpDeadError, SafeOpRefusedError, SPONSOR_LOCKED_MESSAGE } from "../src/lib/auth/safe-account.ts";
import { readSafePortability, writeSafePortability } from "../src/lib/auth/safe-portability.ts";
import { decideSafePasskeySignIn, signInStanding } from "../src/lib/auth/safe-signin.ts";
import { runSafeLinkSignIn, type SafeStoreHost } from "../src/lib/auth/safe-store.ts";
import { memberOf } from "../src/lib/keyring/members.ts";
import { FakeSafeChain, PINS } from "./fake-safe-chain.ts";
import { install, resetNet, restoreNet, transport, type Net } from "./fake-swarm-net.ts";

const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const lower = (l: readonly string[]) => l.map((a) => a.toLowerCase()).sort();

const warn = console.warn;
beforeEach(() => {
  resetNet();
  console.warn = () => {};
});
afterEach(() => {
  restoreNet();
  console.warn = warn;
});

/** One passkey as it answers under one PRF value. */
function passkey(prf: string, credentialId = "AQIDBAUGBwgJCgsMDQ4PEA"): RecoveryPasskey {
  const keys = passkeyAccountKeys(`0x${prf.repeat(32)}`);
  return { address: appOwnerAddress(keys.ownerKey), privateKey: hex(keys.ownerKey) as `0x${string}`, keys, credentialId };
}
const newDoor = (): CodeDoor => {
  const keys = recoveryCodeDoorKeys(newRecoveryCode().bytes);
  return { address: appOwnerAddress(keys.ownerKey), keys };
};

interface WorldOpts {
  /** The account's keys moved once since it was made. */
  rotated?: boolean;
  /** The code is on the ring (default) or was left out of it. */
  inRing?: boolean;
  listed?: boolean;
  envelope?: { seed?: string; account?: string } | null;
  /** Other ways in, with a ring entry each. */
  others?: number;
}

/** An account made by a passkey under one PRF value, with a code on it - and that passkey now answering with another. */
async function world(o: WorldOpts = {}) {
  const before = passkey("5a");
  const door = newDoor();
  const chain = new FakeSafeChain(before.address, { deployed: true });
  const { account } = chain;
  const seed = before.keys.seed;
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  install(net);
  const relay = transport(net);

  const keep = (bytes: Uint8Array) => {
    for (const { address, chunk } of bytesTreeChunks(bytes)) net.ourBee.set(address, { raw: chunk } as never);
    return bytesTreeRoot(bytes);
  };
  const member = (p: { address: string; keys: { ownerKey: Uint8Array; boxSeed: Uint8Array } }) =>
    memberOf(account, { address: p.address, privateKey: hex(p.keys.ownerKey), boxSeed: p.keys.boxSeed });
  const more = Array.from({ length: o.others ?? 0 }, (_, i) => passkey((0x60 + i).toString(16)));
  const members = await Promise.all([before, ...more, ...(o.inRing === false ? [] : [door])].map(member));
  let ref = keep(encodeKeyRing(await buildKeyRing({ parent: account, gen: 0, prev: NO_RING, secret: seed, prior: [], members })));
  let secret = seed;
  if (o.rotated) {
    secret = newAccountSecret();
    ref = keep(encodeKeyRing(await buildKeyRing({ parent: account, gen: 1, prev: `0x${ref}`, secret, prior: [seed], members })));
  }
  chain.sim.ring = ref;
  chain.sim.owners = [before.address, ...more.map((p) => p.address), ...(o.listed === false ? [] : [door.address])].map((a) => a.toLowerCase());
  if (o.envelope !== null) {
    await writeSafePortability({
      portability: door.keys,
      account: o.envelope?.account ?? account,
      identitySeed: o.envelope?.seed ?? hex(seed),
      firstWrite: true,
      transport: relay.transport,
    });
  }

  // WoCo's server, as far as a recovery needs it. Every request must carry a session the code's own key signed.
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const refuse = new Map<string, { status: number; body: Record<string, unknown> }>();
  const gateway = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (init?.method !== "POST") return gateway(input);
    const h = init.headers as Record<string, string>;
    const d = JSON.parse(Buffer.from(h["X-Session-Delegation"]!, "base64").toString("utf8")) as SessionDelegation;
    assert.equal(verifyTypedData({ ...SESSION_DOMAIN }, SESSION_TYPES as never, d.message, d.parentSig).toLowerCase(), door.address);
    assert.equal(d.message.parent.toLowerCase(), account);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    posts.push({ path: input, body });
    const no = refuse.get(input);
    if (no) return Response.json(no.body, { status: no.status });
    if (input === "/api/keyring/ring") {
      const bytes = new Uint8Array(Buffer.from(String(body.dataB64), "base64"));
      parseKeyRing(bytes);
      return Response.json({ ok: true, data: { ref: keep(bytes) } });
    }
    if (input === "/api/swarm/soc") return Response.json({ ok: true, data: await relay.transport(body as never) });
    if (input.startsWith("/api/auth/device-grants")) return Response.json({ ok: true, data: null });
    throw new Error(`unexpected POST ${input}`);
  }) as typeof fetch;

  let open = true;
  const env = chain.env();
  const read = async (a: string, min?: number): Promise<SafeAccountState> =>
    a.toLowerCase() === account ? readAccount(env, a, min) : { ...chain.state(), deployed: false, owners: [], ring: null };
  const io: PutPasskeyIo<RecoveryPasskey> = {
    ...liveCodeRecoverIo({
      open: () => open,
      chain: { read, env: () => env, signer: (k, a) => appOwnerSigner(k, a, PINS, () => chain.sim.timestamp) },
    }),
    sleep: async () => chain.advance(4),
  };
  return {
    before, door, chain, account, seed: hex(seed), secret, net, posts, refuse, read, io, env,
    paths: () => posts.map((p) => p.path),
    close: () => (open = false),
    owners: () => lower(chain.sim.owners),
  };
}

const refused = (reason: CodeRecoverRefusal) => (e: unknown) => e instanceof CodeRecoverRefusedError && e.reason === reason;

/** The new passkey signs in as the store has it: the linked device's rule, with what the recovery handed over. */
async function signIn(w: Awaited<ReturnType<typeof world>>, p: RecoveryPasskey, answer: Awaited<ReturnType<typeof putPasskeyOn>>) {
  const kv = new Map<string, unknown>();
  const kept: { seed?: string; chain?: { gen: number; secrets: string[] } } = {};
  const host = {
    getKV: async (k: string) => kv.get(k) ?? null,
    putKV: async (k: string, v: unknown) => void kv.set(k, v),
    readState: w.read,
    storeLockedSeed: async (_s: string, _a: string, seed: string) => void (kept.seed = seed),
    switchTo: async () => {},
    raiseFloor: () => {},
    restoreReplacedPin: async () => {},
  } as unknown as SafeStoreHost;
  const commit = await runSafeLinkSignIn(
    host,
    { ...p, attachment: "platform", handleKind: "added" },
    { account: answer.parent, identitySeed: answer.seed, listedAt: answer.listedAt },
    {
      checkSecrets: (state) => checkLinkAnswer(answer, { readAnchor: async () => state.ring, fetchRing: w.io.fetchRing, sleep: async () => {} }),
      storeLockedChain: async (_s, _a, c) => void (kept.chain = c),
      unchecked: () => new Error("unchecked"),
    },
  );
  return { commit, kept };
}

// ── End to end ──────────────────────────────────────────────────────────────

for (const rotated of [false, true]) {
  test(`${rotated ? "T3.2: after one removal moved the account's keys" : "T3.1"}: the passkey answers with a new value, the code gets the account back, and a fresh passkey reads the orders sealed before`, async () => {
    const w = await world({ rotated });
    const context = orderSealContext("event-1", "series-1");
    const sealed: SealedBoxV2[] = [];
    for (const s of rotated ? [hexToBytes(w.seed.slice(2)), w.secret] : [w.secret]) sealed.push(await sealBoxJson(accountKeysOf(s).orderKey.publicKey, { name: "a buyer" }, context));

    // The same credential, another PRF value: another key, so another (empty) account - refused by its record, not opened.
    const moved = passkey("77", w.before.credentialId);
    const id = credentialIdBytes(moved.credentialId);
    const verdict = await decideSafePasskeySignIn(
      { mode: "sign-in", key: moved.address, handleKind: null, credentialId: moved.credentialId, attachment: "platform", pendingRecord: null },
      {
        binding: async () => null,
        readEnvelope: async () => ({ status: "absent" }),
        readStanding: (a, k) => signInStanding(w.read, a, k, { sleep: w.io.sleep }),
        readRecord: async () => ({ status: "found", value: { v: 2, kind: "main", commit: passkeyRecordCommit(w.account, id, PASSKEY_RECORD_V2) }, version: 0, scanClean: true }),
        openLockedSeed: async () => null,
      },
    );
    assert.deepEqual([verdict.commit, !verdict.commit && verdict.refusal], [false, "record-mismatch"]);

    // A: the code opens the account, and writes nothing.
    const opened = await openWithCode(w.io, w.door, null);
    assert.deepEqual([opened.account, opened.seed, opened.chain.gen], [w.account, w.seed, rotated ? 1 : 0]);
    assert.deepEqual(w.posts, []);

    // B: a fresh passkey goes on, signed by the code.
    const fresh = passkey("c3", "ZnJlc2g");
    const steps: string[] = [];
    const answer = await putPasskeyOn(w.io, w.door, opened, fresh, (s) => steps.push(s));
    assert.deepEqual(w.owners(), lower([w.before.address, w.door.address, fresh.address]));
    assert.equal(w.chain.log.filter((l) => l.kind === "send").length, 1);
    assert.deepEqual(steps, ["checking", "saving", "adding"]);
    // Its device record, signed by the code's key, on the block the change was planned at.
    const grant = w.posts.find((p) => p.path === "/api/auth/device-grants")!.body as { grant: { grantee: string; parent: string }; minBlock: number };
    assert.deepEqual([grant.grant.grantee, grant.grant.parent], [fresh.address.toLowerCase(), w.account]);
    assert.ok(grant.minBlock > 0);

    // It signs in as any linked passkey does, and has every key the account ever had.
    const { commit, kept } = await signIn(w, fresh, answer);
    assert.equal(commit.account, w.account);
    const secrets = [kept.seed!, ...kept.chain!.secrets];
    assert.equal(secrets.length, sealed.length);
    for (const [i, box] of sealed.entries()) {
      assert.deepEqual(await openBoxJson(accountKeysOf(hexToBytes(secrets[i]!.slice(2))).orderKey.secretKey, box, context), { name: "a buyer" });
    }
    // Next time it finds the account by itself.
    const own = await readSafePortability({ portability: fresh.keys });
    assert.ok(own.status === "found" && own.value.account === w.account && own.value.identitySeed === w.seed);
    // The code still works, and is shown as a code (its record had never been written).
    assert.equal(await readDoorKind(w.account, w.door.address, { fresh: true }), "code");
    assert.equal((await openWithCode(w.io, w.door, null)).chain.ringRef, answer.chain.ringRef);
  });
}

// ── A: what opens an account, and what does not ─────────────────────────────

test("T2.5: a code the account does not list opens nothing, whatever its envelope says - and nothing is written", async () => {
  const w = await world({ listed: false });
  await assert.rejects(openWithCode(w.io, w.door, null), refused("not-listed"));
  // The kit's address does not change the answer: the envelope found the same account.
  await assert.rejects(openWithCode(w.io, w.door, w.account), refused("not-listed"));
  assert.deepEqual(w.posts, []);
});

test("T2.6: an envelope whose seed is not the ring's generation 0 is refused, at generation 0 and after a removal", async () => {
  for (const rotated of [false, true]) {
    const w = await world({ rotated, envelope: { seed: hex(newAccountSecret()) } });
    await assert.rejects(openWithCode(w.io, w.door, null), refused("mismatch"));
    assert.deepEqual(w.posts, []);
  }
});

test("the account the code's own envelope names wins over an address typed or filled in beside it", async () => {
  const w = await world();
  assert.equal((await openWithCode(w.io, w.door, addr(0xdead))).account, w.account);
});

test("T3.3: with no envelope, or one that cannot be read, the account address from the kit is enough", async () => {
  const none = await world({ envelope: null });
  await assert.rejects(openWithCode(none.io, none.door, null), refused("no-account"));
  assert.equal((await openWithCode(none.io, none.door, none.account)).seed, none.seed);

  const down = await world({ rotated: true });
  const io = { ...down.io, readEnvelope: async () => ({ status: "unreadable" as const, reason: "etherna" }) };
  await assert.rejects(openWithCode(io, down.door, null), refused("unread-account"));
  const opened = await openWithCode(io, down.door, down.account);
  assert.deepEqual([opened.seed, opened.chain.gen], [down.seed, 1]);
  const threw = { ...down.io, readEnvelope: () => Promise.reject(new Error("offline")) };
  await assert.rejects(openWithCode(threw, down.door, null), refused("unread-account"));
});

test("T3.4: no envelope and a code the account no longer lists, or another account's address: refused, nothing written", async () => {
  const w = await world({ envelope: null, listed: false });
  await assert.rejects(openWithCode(w.io, w.door, w.account), refused("not-at-address"));
  const other = await world({ envelope: null });
  await assert.rejects(openWithCode(other.io, other.door, addr(0xdead)), refused("not-at-address"));
  assert.deepEqual([w.posts, other.posts], [[], []]);
});

test("every answer that is not an account says so in its own words, and 'no account' says to check each character", async () => {
  const w = await world();
  const at = (over: Partial<SafeAccountState> | Error) => ({
    ...w.io,
    read: async () => {
      if (over instanceof Error) throw over;
      return { ...w.chain.state(), ...over };
    },
  });
  await assert.rejects(openWithCode(at({ threshold: 2 }), w.door, null), refused("threshold"));
  await assert.rejects(openWithCode(at(new SafeOpRefusedError("not a Safe", "shape")), w.door, null), refused("not-ours"));
  await assert.rejects(openWithCode(at(new Error("rpc down")), w.door, null), refused("unread"));
  await assert.rejects(openWithCode(at({ ring: null }), w.door, null), refused("left-out"));
  await assert.rejects(openWithCode({ ...w.io, fetchRing: () => Promise.reject(new Error("gateway")) }, w.door, null), refused("unread"));
  const out = await world({ inRing: false });
  await assert.rejects(openWithCode(out.io, out.door, null), refused("left-out"));
  for (const reason of ["no-account", "not-at-address"] as const) {
    assert.match(new CodeRecoverRefusedError(reason).message, /[Cc]heck each character/);
  }
});

test("the kit's address: as printed, pasted with its label or in capitals - and nothing that is not one", () => {
  const a = `0x${"aB".repeat(20)}`;
  for (const text of [a, ` ${a}\n`, `Account: ${a}`, a.toUpperCase().replace("0X", "0x")]) assert.equal(kitAddress(text), a.toLowerCase());
  for (const text of ["", "WOCO1-ABCD", `${a}00`, a.slice(2), `0x${"0".repeat(40)}`]) assert.equal(kitAddress(text), null);
});

// ── B: the change, and what is said when it stops ───────────────────────────

test("a full account: the code may bring it to twelve ways in; at twelve it is refused before a passkey is made", async () => {
  const eleven = await world({ others: MAX_RECOVERY_OWNERS - 3 });
  assert.equal(eleven.chain.sim.owners.length, MAX_RECOVERY_OWNERS - 1);
  await putPasskeyOn(eleven.io, eleven.door, await openWithCode(eleven.io, eleven.door, null), passkey("c3"));
  assert.equal(eleven.chain.sim.owners.length, MAX_RECOVERY_OWNERS);
  await assert.rejects(openWithCode(eleven.io, eleven.door, null), refused("full"));
});

test("a key taken off but not finished stays in the ring the recovery writes: the only trace that it still reads", async () => {
  const w = await world({ others: 1 });
  w.chain.sim.owners = w.chain.sim.owners.filter((o) => o !== w.before.address.toLowerCase());
  const fresh = passkey("c3");
  const { chain } = await putPasskeyOn(w.io, w.door, await openWithCode(w.io, w.door, null), fresh);
  const entries = (await w.io.fetchRing(chain.ringRef!)).entries.map((e) => e.statement.coOwner);
  assert.equal(entries.length, 4);
  for (const a of [w.before.address, w.door.address, fresh.address]) assert.ok(entries.includes(a.toLowerCase()), a);
});

test("closed, the code signs nothing: no session and no device record", async () => {
  const w = await world();
  await w.io.begin(w.door, w.account);
  w.close();
  await assert.rejects(w.io.begin(w.door, w.account), { message: RECOVER_CLOSED_MESSAGE });
  await assert.rejects(w.io.grant(w.door, w.account, passkey("c3"), 1), { message: RECOVER_CLOSED_MESSAGE });
  await assert.rejects(w.io.revoke(w.door, w.account, passkey("c3"), "n"), { message: RECOVER_CLOSED_MESSAGE });
  assert.deepEqual(w.posts, []);
});

test("a ring full of keys taken off but not finished counts too", async () => {
  const w = await world({ others: MAX_RECOVERY_OWNERS - 2 });
  w.chain.sim.owners = lower([w.before.address, w.door.address]);
  await assert.rejects(openWithCode(w.io, w.door, null), refused("full"));
});

test("a refusal before the change is certain: said in its own words when it has them, and nothing reached the account", async () => {
  for (const path of ["/api/keyring/ring", "/api/auth/device-grants", "/api/swarm/soc"]) {
    const w = await world();
    const opened = await openWithCode(w.io, w.door, null);
    w.refuse.set(path, { status: 500, body: { ok: false, error: "raw server words" } });
    await assert.rejects(putPasskeyOn(w.io, w.door, opened, passkey("c3")), (e: Error) => e instanceof PasskeyNotAddedError && e.message === PASSKEY_NOT_ADDED_MESSAGE, path);
    assert.deepEqual(w.owners(), lower([w.before.address, w.door.address]), path);
    assert.ok(!w.chain.log.some((l) => l.kind === "send"), path);
    // The device record written before the envelope failed is taken back.
    if (path === "/api/swarm/soc") assert.ok(w.paths().includes("/api/auth/device-grants/revoke"));
  }
  // An account that was never unlocked: the ring's refusal and the record's, each as the server words it.
  for (const [path, body] of [
    ["/api/keyring/ring", { ok: false, error: "ticket_required" }],
    ["/api/auth/device-grants", { ok: false, error: "Linking another device unlocks once ...", code: "ticket_required" }],
  ] as const) {
    const w = await world();
    const opened = await openWithCode(w.io, w.door, null);
    w.refuse.set(path, { status: 403, body });
    await assert.rejects(putPasskeyOn(w.io, w.door, opened, passkey("c3")), (e: Error) => e instanceof PasskeyNotAddedError && e.message === SPONSOR_LOCKED_MESSAGE, path);
  }
  const worded = await world();
  const opened = await openWithCode(worded.io, worded.door, null);
  const io = { ...worded.io, add: () => Promise.reject(new SafeOpRefusedError("WoCo pays for 10 additions. Come back on Monday.", "monthly_limit")) };
  await assert.rejects(putPasskeyOn(io, worded.door, opened, passkey("c3")), (e: Error) => e instanceof PasskeyNotAddedError && e.message.includes("Monday"));
});

test("a stored ring the new passkey cannot open stops it: after the change, that ring is all the account's keys are", async () => {
  const w = await world();
  const opened = await openWithCode(w.io, w.door, null);
  await assert.rejects(putPasskeyOn({ ...w.io, ringOpens: async () => false }, w.door, opened, passkey("c3")), PasskeyNotAddedError);
  assert.deepEqual(w.paths().filter((p) => p !== "/api/swarm/soc"), ["/api/keyring/ring"], "no record, no change");
});

test("a change that may still land is 'maybe'; trying again with the same passkey finds it and adds nothing twice", async () => {
  const w = await world();
  const opened = await openWithCode(w.io, w.door, null);
  const fresh = passkey("c3");
  const lost: typeof w.io.add = async (...a) => {
    await w.io.add(...a);
    throw new Error("the answer never came");
  };
  await assert.rejects(putPasskeyOn({ ...w.io, add: lost }, w.door, opened, fresh), PasskeyMaybeAddedError);
  const answer = await putPasskeyOn(w.io, w.door, opened, fresh);
  assert.equal(w.chain.log.filter((l) => l.kind === "send").length, 1);
  assert.equal(answer.chain.ringRef, w.chain.sim.ring);
  assert.equal((await signIn(w, fresh, answer)).commit.account, w.account);
});

test("a change that is certainly dead is 'not added', though its envelope was written", async () => {
  const w = await world();
  const opened = await openWithCode(w.io, w.door, null);
  const dead: typeof w.io.add = async (_d, _a, _k, _r, record) => {
    await record(1, () => 60);
    throw new SafeOpDeadError("expired", w.chain.state());
  };
  await assert.rejects(putPasskeyOn({ ...w.io, add: dead }, w.door, opened, passkey("c3")), PasskeyNotAddedError);
  assert.ok(w.paths().includes("/api/swarm/soc"));
  assert.equal((await putPasskeyOn(w.io, w.door, opened, passkey("c3"))).parent, w.account, "and trying again adds it");
});

test("the change is planned on nothing older than what the code opened: an endpoint that is behind is not believed", async () => {
  const w = await world({ rotated: true });
  const opened = await openWithCode(w.io, w.door, null);
  const before = opened.state;
  // An endpoint still on the account as it was before its keys moved: it answers whoever does not say how new is new enough.
  const stale = { ...before, block: before.block - 5, ring: "ab".repeat(32) };
  const floors: number[] = [];
  const io: typeof w.io = {
    ...w.io,
    read: async (a, min) => (floors.push(min ?? 0), (min ?? 0) > stale.block ? w.io.read(a, min) : stale),
    fetchRing: async (ref) => (assert.notEqual(ref, stale.ring, "the old ring was asked for"), w.io.fetchRing(ref)),
  };
  const answer = await putPasskeyOn(io, w.door, opened, passkey("c3"));
  assert.ok(floors.length > 0 && floors.every((f) => f >= before.block), `${floors} against ${before.block}`);
  assert.equal(answer.chain.ringRef, w.chain.sim.ring);
});

test("another device changed the account in between: read and planned again, once", async () => {
  const w = await world();
  const opened = await openWithCode(w.io, w.door, null);
  const other = passkey("99");
  let storing = 0;
  const io: typeof w.io = {
    ...w.io,
    storeRing: async (ring) => {
      const ref = await w.io.storeRing(ring);
      // The first time, another device's change lands while this one is being prepared.
      if (storing++ === 0) {
        const theirs = encodeKeyRing(await buildKeyRing({ parent: w.account, gen: 0, prev: `0x${w.chain.sim.ring}`, secret: w.secret, prior: [], members: await Promise.all([memberOf(w.account, { address: w.door.address, privateKey: hex(w.door.keys.ownerKey), boxSeed: w.door.keys.boxSeed }), memberOf(w.account, { address: other.address, privateKey: other.privateKey, boxSeed: other.keys.boxSeed })]) }));
        for (const { address, chunk } of bytesTreeChunks(theirs)) w.net.ourBee.set(address, { raw: chunk } as never);
        w.chain.sim.ring = bytesTreeRoot(theirs);
        w.chain.sim.owners = lower([other.address, w.door.address]);
        w.chain.advance(2);
      }
      return ref;
    },
  };
  const fresh = passkey("c3");
  const answer = await putPasskeyOn(io, w.door, opened, fresh);
  assert.equal(storing, 2);
  assert.deepEqual(w.owners(), lower([other.address, w.door.address, fresh.address]), "their passkey is still on");
  const ring = await w.io.fetchRing(answer.chain.ringRef);
  assert.deepEqual(lower(ring.entries.map((e) => e.statement.coOwner)), w.owners());
});

test("a code taken off after it was entered gets nothing more", async () => {
  const w = await world();
  const opened = await openWithCode(w.io, w.door, null);
  w.chain.sim.owners = [w.before.address.toLowerCase()];
  await assert.rejects(putPasskeyOn(w.io, w.door, opened, passkey("c3")), refused("not-listed"));
  assert.deepEqual(w.posts, [], "nothing written, its own record included");
});

test("its own record is written only when it is missing, and never stops the recovery", async () => {
  const w = await world();
  const opened = await openWithCode(w.io, w.door, null);
  const answer = await putPasskeyOn({ ...w.io, heal: () => Promise.reject(new Error("relay")) }, w.door, opened, passkey("c3"));
  assert.equal(answer.parent, w.account);
  const socs = () => w.paths().filter((p) => p === "/api/swarm/soc").length;
  assert.equal(socs(), 1, "the envelope alone");
  await w.io.heal(w.door, w.account);
  assert.equal(socs(), 2);
  await w.io.heal(w.door, w.account);
  assert.equal(socs(), 2, "already a code: nothing more to write");
});

test("closed: the code's key signs nothing, though the screen still holds the flow", async () => {
  const w = await world();
  const opened = await openWithCode(w.io, w.door, null);
  await w.io.begin(w.door, w.account);
  w.close();
  const closed = (e: Error) => e.message.includes(RECOVER_CLOSED_MESSAGE);
  await assert.rejects(putPasskeyOn(w.io, w.door, opened, passkey("c3")), PasskeyNotAddedError);
  await assert.rejects(w.io.storeRing(opened.ring), closed);
  await assert.rejects(w.io.grant(w.door, w.account, passkey("c3"), 1), closed);
  assert.deepEqual(w.posts, []);
});

// ── What the screen holds (code-recovery.ts) ────────────────────────────────

async function held(w: Awaited<ReturnType<typeof world>>, over: Partial<CodeRecoveryHost<RecoveryPasskey>> & { hint?: string } = {}) {
  const log: string[] = [];
  const signedIn: RecoveredAccount[] = [];
  let expire = () => {};
  let open = () => true;
  const recovery = await startRecovery<RecoveryPasskey>({
    enterCode: async () => ({ keys: w.door.keys, account: over.hint ?? null }),
    addressOf: appOwnerAddress,
    io: (o) => ((open = o), w.io),
    mayOpen: () => () => {},
    makePasskey: async () => (log.push("make"), passkey("c3")),
    signIn: async (_p, got) => (log.push("sign in"), signedIn.push(got), { finished: true }),
    after: (ms, fn) => (log.push(`limit ${ms}`), (expire = fn), () => void log.push("limit off")),
    ...over,
  });
  return { recovery, log, signedIn, expire: () => expire(), open: () => open() };
}
const zeroed = (w: Awaited<ReturnType<typeof world>>) => (Object.values(w.door.keys) as Uint8Array[]).every((k) => k.every((x) => x === 0));

test("held: code, account, passkey, signed in - and the code's keys are gone the moment it is done", async () => {
  const w = await world({ rotated: true });
  const h = await held(w);
  assert.deepEqual([h.recovery.account, h.log], [null, [`limit ${RECOVERY_LIMIT_MS}`]]);
  assert.equal(await h.recovery.open(), w.account);
  const steps: string[] = [];
  assert.deepEqual(await h.recovery.addPasskey((s) => steps.push(s)), { finished: true });
  assert.deepEqual(steps, ["making", "checking", "saving", "adding", "signing-in"]);
  assert.deepEqual([h.signedIn[0]!.parent, h.signedIn[0]!.seed, h.signedIn[0]!.chain.gen], [w.account, w.seed, 1]);
  assert.ok(zeroed(w) && h.recovery.ended && h.recovery.passkeyLeft === null && h.log.includes("limit off"));
  await assert.rejects(h.recovery.open(), { message: RECOVER_CLOSED_MESSAGE });
});

test("held: a sign-in that fails after the change is told apart, and another try neither makes a passkey nor sends a change", async () => {
  const w = await world();
  let fail = true;
  const h = await held(w, {
    signIn: async () => {
      if (fail) throw new Error("ring not read");
      return { finished: true };
    },
  });
  await h.recovery.open();
  await assert.rejects(h.recovery.addPasskey(), RecoveredNotSignedInError);
  // On the account, so nothing to delete; kept, so no window is needed.
  assert.deepEqual([h.recovery.passkeyLeft, h.recovery.passkeyMade, h.recovery.ended], [null, true, false]);
  fail = false;
  assert.deepEqual(await h.recovery.addPasskey(), { finished: true });
  assert.equal(h.log.filter((l) => l === "make").length, 1);
  assert.equal(w.chain.log.filter((l) => l.kind === "send").length, 1);
});

test("held: a passkey the server refused stays for another try, and is known to be off the account", async () => {
  const w = await world();
  const h = await held(w);
  await h.recovery.open();
  w.refuse.set("/api/keyring/ring", { status: 503, body: { ok: false, error: "busy" } });
  await assert.rejects(h.recovery.addPasskey(), PasskeyNotAddedError);
  assert.equal(h.recovery.passkeyLeft, "off");
  w.refuse.clear();
  await h.recovery.addPasskey();
  assert.deepEqual([h.log.filter((l) => l === "make").length, h.recovery.passkeyLeft], [1, null]);
});

test("held: signed in to another account here - refused before a passkey is made, and the code is kept", async () => {
  const w = await world();
  let other = true;
  const h = await held(w, {
    mayOpen: (a) => {
      assert.equal(a, w.account);
      if (other) throw new Error("signed in elsewhere");
      return () => {};
    },
  });
  await assert.rejects(h.recovery.open(), /signed in elsewhere/);
  assert.equal(h.recovery.account, null);
  other = false;
  await h.recovery.open();
  other = true;
  await assert.rejects(h.recovery.addPasskey(), /signed in elsewhere/);
  assert.deepEqual([h.log.includes("make"), w.posts, h.recovery.ended], [false, [], false]);
});

test("held: with no envelope the address saved beside the code finds the account, and the one typed from the kit wins over it", async () => {
  const hinted = await world({ envelope: null });
  assert.equal(await (await held(hinted, { hint: hinted.account })).recovery.open(), hinted.account);
  const wrong = await world({ envelope: null });
  const h = await held(wrong, { hint: addr(0xdead) });
  await assert.rejects(h.recovery.open(), refused("not-at-address"));
  assert.equal(await h.recovery.open(wrong.account), wrong.account);
});

test("held: closed while idle, the keys go at once; closed or out of time mid-change, the change is finished first", async () => {
  const idle = await world();
  const h = await held(idle);
  await h.recovery.open();
  h.recovery.close();
  assert.ok(zeroed(idle) && h.recovery.ended && !h.open());
  await assert.rejects(h.recovery.addPasskey(), { message: RECOVER_CLOSED_MESSAGE });

  for (const how of ["close", "limit"] as const) {
    const w = await world();
    const m = await held(w);
    await m.recovery.open();
    let during = false;
    await m.recovery.addPasskey((s) => {
      if (s !== "adding") return;
      if (how === "close") m.recovery.close();
      else m.expire();
      during = m.open() && !zeroed(w);
    });
    assert.ok(during, `${how}: the code's keys were taken from under the change`);
    assert.equal(w.owners().length, 3);
    assert.ok(zeroed(w) && m.recovery.ended);
  }
});

test("held: a sign-out during the change stands - the passkey is on the account, and this device is not signed in with it", async () => {
  const w = await world();
  let signedOut = false;
  const h = await held(w, {
    mayOpen: () => () => {
      if (signedOut) throw new Error("signed out");
    },
  });
  await h.recovery.open();
  await assert.rejects(h.recovery.addPasskey((s) => (signedOut ||= s === "adding")), RecoveredNotSignedInError);
  assert.deepEqual([h.log.includes("sign in"), w.owners().length], [false, 3]);
});

test("held: out of time by the clock, though the timer never fired - the laptop slept", async () => {
  const now = Date.now;
  const w = await world();
  const h = await held(w);
  await h.recovery.open();
  try {
    Date.now = () => now() + RECOVERY_LIMIT_MS;
    await assert.rejects(h.recovery.addPasskey(), { message: RECOVER_CLOSED_MESSAGE });
  } finally {
    Date.now = now;
  }
  assert.ok(zeroed(w) && h.recovery.ended && !h.log.includes("make"));
});

test("held: left while the passkey was being made - nothing is changed, and the passkey is known to open nothing", async () => {
  const w = await world();
  const h = await held(w, { makePasskey: async () => (h.recovery.close(), passkey("c3")) });
  await h.recovery.open();
  await assert.rejects(h.recovery.addPasskey(), { message: RECOVER_CLOSED_MESSAGE });
  assert.deepEqual([w.posts, w.owners().length, h.recovery.passkeyLeft, zeroed(w)], [[], 2, "off", true]);
});

test("held: a change that may have landed is never forgotten - no later failure says the passkey is off the account", async () => {
  const now = Date.now;
  for (const how of ["out of time", "unread"] as const) {
    const w = await world();
    const fresh = passkey("c3");
    let [lost, down] = [true, false];
    const io: typeof w.io = {
      ...w.io,
      add: async (...a) => {
        const done = await w.io.add(...a);
        if (lost) throw new Error("the answer never came");
        return done;
      },
      read: async (a, min) => {
        if (down) throw new Error("rpc down");
        return w.io.read(a, min);
      },
    };
    const h = await held(w, { io: () => io, makePasskey: async () => fresh });
    await h.recovery.open();
    await assert.rejects(h.recovery.addPasskey(), PasskeyMaybeAddedError);
    assert.ok(w.owners().includes(fresh.address.toLowerCase()), "it landed");
    assert.equal(h.recovery.passkeyLeft, "maybe");
    if (how === "out of time") {
      try {
        Date.now = () => now() + RECOVERY_LIMIT_MS;
        await assert.rejects(h.recovery.addPasskey(), { message: RECOVER_CLOSED_MESSAGE });
      } finally {
        Date.now = now;
      }
      assert.deepEqual([h.recovery.ended, h.recovery.passkeyLeft], [true, "maybe"], how);
      continue;
    }
    down = true;
    await assert.rejects(h.recovery.addPasskey(), refused("unread"));
    assert.equal(h.recovery.passkeyLeft, "maybe", how);
    // The account is read again and lists it: found out, and signed in.
    [lost, down] = [false, false];
    assert.deepEqual(await h.recovery.addPasskey(), { finished: true });
    assert.equal(h.recovery.passkeyLeft, null);
    assert.equal(w.chain.log.filter((l) => l.kind === "send").length, 1);
  }
});

// ── The seam ────────────────────────────────────────────────────────────────

test("the seam: step B takes any passkey it is handed - here one another window made, which this module never looks inside", async () => {
  const w = await world();
  const opened: OpenedAccount = await openWithCode(w.io, w.door, null);
  const made = passkey("c3");
  // Only an address and a handle: the keys stay with whoever made it.
  type Handed = { address: string; window: "another" };
  const handed: Handed = { address: made.address, window: "another" };
  const seen: unknown[] = [];
  const io: PutPasskeyIo<Handed> = {
    ...w.io,
    member: (account, p) => (seen.push(p), w.io.member(account, made)),
    ringOpens: (account, ref, p) => (seen.push(p), w.io.ringOpens(account, ref, made)),
    grant: (d, account, p, at) => (seen.push(p), w.io.grant(d, account, made, at)),
    revoke: (d, account, _p, nonce) => w.io.revoke(d, account, made, nonce),
    envelope: (account, seed, p) => (seen.push(p), w.io.envelope(account, seed, made)),
  };
  const answer = await putPasskeyOn(io, w.door, opened, handed);
  assert.ok(seen.length === 4 && seen.every((p) => p === handed));
  assert.equal((await signIn(w, made, answer)).commit.account, w.account);
});
