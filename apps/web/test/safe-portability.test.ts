/**
 * The Safe accounts' portability envelope (5b3, Fable Q6 + tests 17-18) - the real writer, reader and
 * back-fill rule, round-tripped through the faked network in fake-swarm-net.ts.
 *
 * What it must hold: the envelope names `{ account, identitySeed, chainId }` and nothing else; an
 * envelope for another chain or naming no real account is "unusable" (couldn't fetch), never "absent"
 * (which would send an added passkey to "not set up"); a newer format is "unreadable" so no back-fill
 * downgrades it; a Kernel envelope is never read as one; an equal one is never rewritten.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { passkeyAccountKeys, PORTABILITY_SOC_IDENTIFIER_INPUT } from "@woco/shared";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import {
  SAFE_PORTABILITY_BUNDLE_VERSION,
  SAFE_PORTABILITY_SECRET_KEYS,
  SAFE_PORTABILITY_TOPIC,
  SAFE_PORTABILITY_WRAPPER_VERSION,
} from "@woco/shared/safe/portability";
import { derivePortabilityKeys, writePortabilityEnvelope } from "../src/lib/auth/recovery-portability.js";
import { sealRecoveryBundle } from "../src/lib/auth/recovery-escrow.js";
import { recoveryAadBytes } from "../src/lib/auth/recovery-aad.js";
import {
  backfillSafePortability,
  decideSafeBackfill,
  readSafePortability,
  writeSafePortability,
  type SafePortabilityRead,
} from "../src/lib/auth/safe-portability.js";
import { install, requests as netRequests, resetNet, restoreNet, transport, type Net } from "./fake-swarm-net.js";
import { readContentFeedResult } from "../src/lib/swarm/content-feed.js";

const PRF = "0x" + "5a".repeat(32);
const KEYS = passkeyAccountKeys(PRF);
const ACCOUNT = "0x" + "ab".repeat(20);
const SEED = "0x" + "cd".repeat(32);

beforeEach(resetNet);
/** The fake net's request log (a live binding, replaced at each reset). */
const requests = () => netRequests;
afterEach(restoreNet);

function newDevice(net: Net): void {
  resetNet();
  install(net);
}

/** Put any wrapper at the Safe envelope's address, as the passkey holder could. */
async function plant(net: Net, data: unknown): Promise<void> {
  const keys = await derivePortabilityKeys(KEYS);
  const { writeContentFeed } = await import("../src/lib/swarm/content-feed.js");
  const { FEED_ROUTES } = await import("../src/lib/swarm/gateways.js");
  await writeContentFeed({
    signerPrivKey: keys.socOwnerPrivKey,
    topic: SAFE_PORTABILITY_TOPIC,
    data,
    route: FEED_ROUTES.recoveryPortability,
    transport: transport(net).transport,
  });
}

/** A wrapper sealed exactly as the writer seals, with chosen bundle contents. */
async function sealed(secrets: Record<string, unknown>, bundleVersion: number = SAFE_PORTABILITY_BUNDLE_VERSION, role: "safe-portability" | "portability" = "safe-portability") {
  const keys = await derivePortabilityKeys(KEYS);
  const envelope = await sealRecoveryBundle({
    bundle: { version: bundleVersion, secrets: secrets as Record<string, string> },
    kernelAddress: keys.socOwnerAddress,
    role,
    guardianPublicKeysHex: [keys.hpke.publicKeyHex],
  });
  return { v: SAFE_PORTABILITY_WRAPPER_VERSION, envelope };
}

test("FROZEN: the Safe envelope's labels, byte for byte, apart from the Kernel's", () => {
  assert.equal(SAFE_PORTABILITY_TOPIC, "woco/recovery/portability/v2");
  assert.notEqual(SAFE_PORTABILITY_TOPIC, PORTABILITY_SOC_IDENTIFIER_INPUT);
  assert.equal(SAFE_PORTABILITY_WRAPPER_VERSION, 3);
  assert.equal(SAFE_PORTABILITY_BUNDLE_VERSION, 3);
  assert.deepEqual([...SAFE_PORTABILITY_SECRET_KEYS], ["account", "chainId", "identitySeed"]);
  assert.deepEqual(
    new TextDecoder().decode(recoveryAadBytes("safe-portability", 3, ACCOUNT)),
    `woco/recovery/safe-portability/v3:${ACCOUNT}`,
  );
});

test("round trip on a new device: the account, the seed and Base's chain id", async () => {
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  install(net);
  await writeSafePortability({ portability: KEYS, account: ACCOUNT.toUpperCase().replace("0X", "0x"), identitySeed: SEED, transport: transport(net).transport });
  newDevice(net);
  assert.deepEqual(await readSafePortability({ portability: KEYS }), {
    status: "found",
    value: { account: ACCOUNT, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID },
  });
});

test("firstWrite (5b4b-2 PR 3b, the add on this device): one SOC at version 0 and no probe; without it the writer probes as before", async () => {
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  install(net);
  const first = transport(net);
  await writeSafePortability({ portability: KEYS, account: ACCOUNT, identitySeed: SEED, firstWrite: true, transport: first.transport });
  assert.equal(first.log.length, 1);
  assert.deepEqual(requests(), [], "nothing read before the write");
  // A second try after a first that landed: the same address, the first kept - and it opens to the same secrets.
  const again = transport(net);
  await writeSafePortability({ portability: KEYS, account: ACCOUNT, identitySeed: SEED, firstWrite: true, transport: again.transport });
  assert.equal(again.log[0]?.address, first.log[0]?.address);
  newDevice(net);
  assert.deepEqual(await readSafePortability({ portability: KEYS }), {
    status: "found",
    value: { account: ACCOUNT, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID },
  });
  // Without the flag: the latest version is searched for first, and the write lands past version 0.
  newDevice(net);
  const probed = transport(net);
  await writeSafePortability({ portability: KEYS, account: ACCOUNT, identitySeed: SEED, transport: probed.transport });
  assert.ok(requests().length > 0, "probed");
  assert.notEqual(probed.log[0]?.address, first.log[0]?.address, "version 1, not version 0 again");
});

test("nothing written: absent. A Kernel envelope for the same passkey is never read as a Safe one", async () => {
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  install(net);
  assert.deepEqual(await readSafePortability({ portability: KEYS }), { status: "absent" });
  await writePortabilityEnvelope({ portability: KEYS, preservedKernelAddress: ACCOUNT, identitySeed: SEED, transport: transport(net).transport });
  newDevice(net);
  assert.deepEqual(await readSafePortability({ portability: KEYS }), { status: "absent" }, "another topic, another address");
});

test("the reader asks the Safe topic only, thoroughly, on the envelope's route (test 17)", async () => {
  const asked: Array<[string, string, unknown]> = [];
  const readFeed = (async (owner: string, topic: string, opts: unknown) => {
    asked.push([owner, topic, opts]);
    return { status: "absent" };
  }) as unknown as typeof readContentFeedResult;
  await readSafePortability({ portability: KEYS, readFeed });
  const keys = await derivePortabilityKeys(KEYS);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]![0], keys.socOwnerAddress);
  assert.equal(asked[0]![1], SAFE_PORTABILITY_TOPIC);
  assert.equal((asked[0]![2] as { thorough?: boolean }).thorough, true, "absent sends an added passkey to 'not set up'");
});

test("another chain, a malformed account or seed, a missing or extra secret: unusable - never absent, never found", async () => {
  const BASE = String(SAFE_ACCOUNT_CHAIN_ID);
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ account: ACCOUNT, identitySeed: SEED, chainId: "42161" }, /another chain/],
    [{ account: ACCOUNT, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID }, /another chain/],
    [{ account: ACCOUNT, identitySeed: SEED, chainId: `${BASE} ` }, /another chain/],
    [{ account: "0x1234", identitySeed: SEED, chainId: BASE }, /no account/],
    [{ account: ACCOUNT.toUpperCase().replace("0X", "0x"), identitySeed: SEED, chainId: BASE }, /no account/],
    [{ account: `0x${"0".repeat(40)}`, identitySeed: SEED, chainId: BASE }, /no account/],
    [{ account: ACCOUNT, identitySeed: "0x1234", chainId: BASE }, /no seed/],
    [{ account: ACCOUNT, chainId: BASE }, /secrets are not/],
    [{ account: ACCOUNT, identitySeed: SEED, chainId: BASE, preservedKernelAddress: ACCOUNT }, /secrets are not/],
  ];
  for (const [secrets, why] of bad) {
    const net: Net = { ourBee: new Map(), etherna: new Map() };
    newDevice(net);
    await plant(net, await sealed(secrets));
    newDevice(net);
    const r = await readSafePortability({ portability: KEYS });
    assert.equal(r.status, "unusable", JSON.stringify(secrets));
    assert.match((r as { reason: string }).reason, why, JSON.stringify(secrets));
  }
  // The same planting with good secrets is found: the cases above fail for their own reason only.
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  newDevice(net);
  await plant(net, await sealed({ account: ACCOUNT, identitySeed: SEED, chainId: BASE }));
  newDevice(net);
  assert.equal((await readSafePortability({ portability: KEYS })).status, "found");
});

test("a Kernel-role bundle at the Safe address does not open; an older wrapper is unusable", async () => {
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  install(net);
  await plant(net, await sealed({ account: ACCOUNT, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID }, SAFE_PORTABILITY_BUNDLE_VERSION, "portability"));
  newDevice(net);
  assert.equal((await readSafePortability({ portability: KEYS })).status, "unusable");

  const net2: Net = { ourBee: new Map(), etherna: new Map() };
  newDevice(net2);
  await plant(net2, { ...(await sealed({ account: ACCOUNT, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID })), v: 2 });
  newDevice(net2);
  assert.equal((await readSafePortability({ portability: KEYS })).status, "unusable");
});

test("a newer wrapper or bundle is unreadable, so no back-fill downgrades it", async () => {
  for (const make of [
    async () => ({ ...(await sealed({ account: ACCOUNT, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID })), v: 4 }),
    async () => sealed({ account: ACCOUNT, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID }, 4),
  ]) {
    const net: Net = { ourBee: new Map(), etherna: new Map() };
    newDevice(net);
    await plant(net, await make());
    newDevice(net);
    const r = await readSafePortability({ portability: KEYS });
    assert.equal(r.status, "unreadable");
    assert.equal(decideSafeBackfill(r, { account: ACCOUNT, identitySeed: SEED }).action, "deferred");
  }
});

test("back-fill rule: equal skips, different refuses, unreadable defers, absent or unusable writes", () => {
  const found = (account: string, identitySeed: string): SafePortabilityRead => ({
    status: "found",
    value: { account, identitySeed, chainId: SAFE_ACCOUNT_CHAIN_ID },
  });
  const mine = { account: ACCOUNT, identitySeed: SEED };
  assert.equal(decideSafeBackfill(found(ACCOUNT, SEED), mine).action, "skipped");
  assert.equal(decideSafeBackfill(found(ACCOUNT, SEED), { account: ACCOUNT.toUpperCase().replace("0X", "0x"), identitySeed: SEED }).action, "skipped");
  assert.equal(decideSafeBackfill(found("0x" + "ef".repeat(20), SEED), mine).action, "refused");
  assert.equal(decideSafeBackfill(found(ACCOUNT, "0x" + "ee".repeat(32)), mine).action, "refused");
  assert.equal(decideSafeBackfill({ status: "unreadable", reason: "x" }, mine).action, "deferred");
  assert.equal(decideSafeBackfill({ status: "absent" }, mine).action, "write");
  assert.equal(decideSafeBackfill({ status: "unusable", reason: "x" }, mine).action, "write");
});

test("back-fill end to end: writes once, then an equal envelope is not rewritten", async () => {
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  install(net);
  const first = transport(net);
  assert.equal((await backfillSafePortability({ portability: KEYS, account: ACCOUNT, identitySeed: SEED, transport: first.transport })).action, "wrote");
  newDevice(net);
  const again = transport(net);
  assert.equal((await backfillSafePortability({ portability: KEYS, account: ACCOUNT, identitySeed: SEED, transport: again.transport })).action, "skipped");
  assert.equal(again.log.length, 0, "nothing re-uploaded");
});

test("the writer refuses a malformed account or seed before sealing anything", async () => {
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  install(net);
  const sent = transport(net);
  await assert.rejects(writeSafePortability({ portability: KEYS, account: "0x1234", identitySeed: SEED, transport: sent.transport }), /account/);
  await assert.rejects(writeSafePortability({ portability: KEYS, account: ACCOUNT, identitySeed: "0xzz", transport: sent.transport }), /seed/);
  assert.equal(sent.log.length, 0);
});
