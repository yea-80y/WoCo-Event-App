/**
 * The removal's live steps (#186), RUN against a fake host and fake I/O (Fable sign-off 12-07 S2: source pins did
 * not catch R1). A name is re-pointed with no tap only when every value is one this device knows; the organiser's
 * own feeds are read thorough and clean before anything is copied; each step reads under the generation it leaves;
 * and nothing is sent once the account changed here (F4). The live I/O's own wiring is pinned on its source at the
 * end: pacing, routes and the write hold.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deriveFeedSignerKey, eventPageFeedTopic, FEATURES, multisiteFeedTopic, type EventFeed, type Site } from "@woco/shared";
import { eventContentTopic, profileAvatarContentTopic, profileDataContentTopic } from "@woco/shared/swarm/soc";
import { siteConfigTopic } from "@woco/shared/site/topics";
import { organiserNoticeContentTopic } from "@woco/shared/legal/organiser-notice";
import { listSealContext, sealBoxJsonCompressed } from "@woco/shared/crypto/sealed-box";
import { SUB_ENS_DEFAULT_CHAIN_ID, SUB_ENS_DEPLOYMENTS } from "@woco/shared";
import { namesRecordTopic } from "@woco/shared/sub-ens/names-record";
import { liveRotationSteps, type OwnFeedFamily, type RotationHost, type RotationIO, type SafeRotationHost } from "../src/lib/keyring/rotate-live.ts";
import { NAMES_COPY_UNREAD } from "../src/lib/sub-ens/names-list.ts";
import { RemovalStoppedError, type AfterContext, type CopyFound, type NewKeys } from "../src/lib/keyring/rotate.ts";
import type { PasskeyKeys } from "../src/lib/keyring/members.ts";
import type { SocialDeps } from "../src/lib/auth/upgrade-to-passkey.ts";
import { inOrder } from "./order.ts";
import { carriedHoldAt, dropCarriedHold } from "../src/lib/keyring/carried-hold.ts";

const PARENT = "0x" + "ab".repeat(20);
const SEED = "0x" + "11".repeat(32); // generation 0
const S1 = "0x" + "22".repeat(32); // generation 1, held after a first removal
const NEW = "0x" + "33".repeat(32); // the secret this removal moves to
const OLD0 = deriveFeedSignerKey(SEED);
const OLD1 = deriveFeedSignerKey(S1);
const RING = "b1".repeat(32);
const LEDGER = "0x" + "1e".repeat(20);
const ID = (n: number) => "0x" + n.toString(16).padStart(2, "0").repeat(32);
const SELF = { address: "0x" + "a1".repeat(20), privateKey: "0x" + "01".repeat(32), boxSeed: new Uint8Array(32), seedKek: {} } as unknown as PasskeyKeys;

type Feeds = Map<string, { value: unknown; scanClean?: boolean } | "unavailable">;
const at = (signer: string, topic: string) => `${signer.toLowerCase()}|${topic}`;

function fakes(over: { io?: Partial<RotationIO>; host?: Partial<RotationHost>; gen?: number } = {}) {
  const log: string[] = [];
  const feeds: Feeds = new Map();
  const written: { family: string; topic: string; data: unknown }[] = [];
  const leavingAsked: number[] = [];
  const gen = over.gen ?? 0;
  const host: RotationHost = {
    parent: PARENT,
    self: SELF,
    seed: SEED,
    chain: gen === 0 ? null : { ringRef: "a0".repeat(32), gen, secrets: [S1] },
    // Generation g's signer and every secret through it.
    leaving: (nextGen) => {
      leavingAsked.push(nextGen);
      const g = nextGen - 1;
      if (g === 0) return { signer: OLD0, secrets: [SEED] };
      if (g === 1) return { signer: OLD1, secrets: [SEED, S1] };
      throw new Error(`no generation ${g} here`);
    },
    flip: async () => ({ confirmed: true }),
    moveOrganiserKey: async (m) => void log.push(`moveKey:${m.ids.length}`),
    adopt: async () => {},
    signTypedDataAsHolder: async () => "0x" + "5a".repeat(65),
    removeRecord: async (k, bind) => void log.push(`removeRecord:${k}${bind ? `:${bind.grantNonce}` : ""}`),
    alive: () => true,
    progress: () => {},
    finishProgress: () => {},
    ...over.host,
  };
  const io: RotationIO = {
    apiUrl: "http://api.test",
    appUrl: "https://app.test",
    siteGateway: "https://etherna.test",
    eventIds: async () => [],
    sites: async () => [],
    readFeed: async <T,>(signer: string, topic: string, family: OwnFeedFamily, opts: { thorough: boolean }) => {
      log.push(`read:${family}:${opts.thorough ? "thorough" : "lenient"}:${signer.toLowerCase()}`);
      const f = feeds.get(at(signer, topic));
      if (f === "unavailable") return { status: "unavailable" } as const;
      if (!f) return { status: "absent" } as const;
      return { status: "found", value: f.value as T, scanClean: f.scanClean ?? true } as const;
    },
    namesToCopy: async (signer, topic) => {
      log.push(`names:${signer.toLowerCase()}`);
      const f = feeds.get(at(signer, topic));
      if (f === "unavailable") throw new Error(NAMES_COPY_UNREAD);
      return f ? { status: "found", value: f.value } : { status: "absent" };
    },
    writeFeed: async (a) => {
      log.push(`write:${a.family}:${a.knownVersion ?? "probe"}`);
      written.push({ family: a.family, topic: a.topic, data: a.data });
    },
    writeEvent: async (feed, signer, orderKeyRef, knownVersion) => {
      log.push(`writeEvent:${feed.eventId}:${knownVersion ?? "probe"}:${feed.deleted ? "deleted" : "live"}:${feed.creatorFeedSigner === signer.address}:${orderKeyRef}:${(feed as { encryptionKeyRef?: string }).encryptionKeyRef ?? "none"}`);
    },
    copySeats: async (feed, old, _priv, fresh) => void log.push(`seats:${feed.eventId}:${old.toLowerCase()}:${fresh}`),
    holdWrites: (owner) => {
      log.push(`hold:${owner.toLowerCase()}`);
      return () => void log.push("release");
    },
    bindWrites: () => () => {},
    siteEvents: async () => [],
    readSiteEvents: async () => ({ ok: true, data: { copies: { at: 1, events: [] } } }),
    publishSitePointer: async (site, _events, signer) => {
      log.push(`publish:${site.siteId}:${signer.toLowerCase()}`);
      return { ok: true };
    },
    deploySite: async (siteId, opts) => {
      log.push(`deploy:${siteId}:paced=${opts.paced}`);
      return { ok: true, data: { contentHash: "c".repeat(64), feedManifestHash: "f".repeat(64), siteUrl: "", multisiteFeed: { nextIndex: 0, rootChunkPayloadB64: "" } } };
    },
    deployEventPage: async (eventId, opts) => {
      log.push(`deployPage:${eventId}:${opts.gatewayUrl}:${opts.subEnsLabel}:paced=${opts.paced}`);
      return { ok: true, feedSigned: true, data: { contentHash: "c".repeat(64), feedManifestHash: "e".repeat(64), feedOwner: "client" } };
    },
    mayPointSilently: async () => true,
    pointName: async (label, target, expected) => {
      log.push(`point:${label}:${target}:${expected.owner.toLowerCase()}:${expected.topic}`);
    },
    refreshKeyring: async () => ({ ok: true, data: { ref: RING, gen: 1 } }),
    ringBuiltOn: async () => false,
    organiserKeysDue: async (_p, _k, opts) => {
      log.push(`due:${opts.strict ? "strict" : "lenient"}:${opts.extraIds.join(",")}`);
      return { ledger: LEDGER, ids: [] };
    },
    marketingList: async () => null,
    uploadMarketingList: async (_s, emails) => void log.push(`upload:${emails.join(",")}`),
    moveReceipts: async (from, to) => void log.push(`receipts:${from.length}->${to === NEW}`),
    social: async () => ({ readLive: async () => [], readStatement: async () => null, write: async () => true }),
    ...over.io,
  };
  return { host, io, log, feeds, written, leavingAsked, steps: liveRotationSteps(host, io) };
}

const ctx = (o: Partial<AfterContext> = {}): AfterContext => ({ going: ["0x" + "c3".repeat(20)], ring: RING, prevRing: "a0".repeat(32), gen: 1, flipBlock: 0, ...o });

async function copy(f: ReturnType<typeof fakes>, fresh: boolean): Promise<{ keys: NewKeys; found: (CopyFound | void)[] }> {
  const keys = await f.steps.keysOf(NEW);
  const units = await f.steps.copyUnits(keys, { fresh });
  const found: (CopyFound | void)[] = [];
  for (const u of units) found.push(await u.run());
  return { keys, found };
}

const event = (id: string, extra: Partial<EventFeed> = {}) => ({ eventId: id, title: id, series: [], creatorFeedSigner: OLD0.address, ...extra }) as unknown as EventFeed;

// ── The copy ──

test("copy: each event read thorough under the keys being left, written under the new ones with the new order key, its seats after it", async () => {
  const f = fakes({ io: { eventIds: async () => [ID(1), ID(2), ID(1)] } });
  f.feeds.set(at(OLD0.address, eventContentTopic(ID(1))), { value: event(ID(1), { encryptionKeyRef: "old" } as never) });
  // ID(2) is not under these keys (platform-signed, or another account's): not moved.
  const { keys, found } = await copy(f, true);
  assert.deepEqual(
    f.log.filter((l) => !l.startsWith("read:profile") && !l.startsWith("read:notice")),
    [
      `read:event:thorough:${OLD0.address.toLowerCase()}`,
      `writeEvent:${ID(1)}:0:live:true:${keys.orderKeyRef}:${keys.orderKeyRef}`,
      `seats:${ID(1)}:${OLD0.address.toLowerCase()}:true`,
      `read:event:thorough:${OLD0.address.toLowerCase()}`,
    ],
    "the duplicate id read once",
  );
  assert.deepEqual(found.filter(Boolean), [{ event: true }]);
});

test("copy: an unreadable or inconclusive own feed stops the removal - a skipped event would be unreadable after the flip", async () => {
  for (const state of ["unavailable", { value: event(ID(1)), scanClean: false }] as const) {
    const f = fakes({ io: { eventIds: async () => [ID(1)] } });
    f.feeds.set(at(OLD0.address, eventContentTopic(ID(1))), state);
    const keys = await f.steps.keysOf(NEW);
    const [unit] = await f.steps.copyUnits(keys, { fresh: true });
    await assert.rejects(unit!.run(), /Couldn't read all of your events and websites - nothing was changed/);
    assert.ok(!f.log.some((l) => l.startsWith("writeEvent")));
  }
  // The lists of ids unread: refused before any unit.
  const lists = fakes({ io: { eventIds: async () => null } });
  await assert.rejects(lists.steps.copyUnits(await lists.steps.keysOf(NEW), { fresh: true }), /Couldn't read your events/);
});

test("copy: written at version 0 only with a fresh secret; a resumed one probes - and moves a deletion its earlier copy outlived (Fable Q1)", async () => {
  const setUp = () => {
    const f = fakes({ io: { eventIds: async () => [ID(1), ID(2)] } });
    f.feeds.set(at(OLD0.address, eventContentTopic(ID(1))), { value: event(ID(1)) });
    f.feeds.set(at(OLD0.address, eventContentTopic(ID(2))), { value: event(ID(2), { deleted: true } as never) });
    f.feeds.set(at(OLD0.address, profileDataContentTopic(PARENT)), { value: { name: "x" } });
    return f;
  };
  const fresh = setUp();
  await copy(fresh, true);
  assert.deepEqual(fresh.log.filter((l) => l.startsWith("write")), [`writeEvent:${ID(1)}:0:live:true:${(await fresh.steps.keysOf(NEW)).orderKeyRef}:none`, "write:profile:0"]);

  const resumed = setUp();
  const { found } = await copy(resumed, false);
  const writes = resumed.log.filter((l) => l.startsWith("write"));
  assert.ok(writes.every((w) => w.includes(":probe")), JSON.stringify(writes));
  assert.ok(writes.some((w) => w.startsWith(`writeEvent:${ID(2)}:probe:deleted`)), "the tombstone moves too");
  assert.ok(!resumed.log.some((l) => l.startsWith(`seats:${ID(2)}`)), "a deleted event has no seats to move");
  assert.equal(found.filter((x) => x && x.event).length, 1, "a deleted event is not counted");
});

test("copy: a named event is planned as a page to move; a website found under the old keys is planned, one with none is not", async () => {
  const f = fakes({
    io: {
      eventIds: async () => [ID(1)],
      // Entries with a signer are taken whatever signer they name (F1: the entry can be stale); none = never this account's.
      sites: async () => [{ siteId: "s2-a", siteFeedSigner: "0x" + "99".repeat(20) }, { siteId: "s2-b", siteFeedSigner: OLD0.address }, { siteId: "legacy" }],
    },
  });
  f.feeds.set(at(OLD0.address, eventContentTopic(ID(1))), { value: event(ID(1), { subEnsLabel: "party", gatewayUrl: "https://gw.test" } as never) });
  f.feeds.set(at(OLD0.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-a" } });
  // s2-b: none under the old keys - not this account's there.
  const { found } = await copy(f, true);
  assert.deepEqual(found.filter(Boolean), [{ event: true, page: { eventId: ID(1), label: "party", gatewayUrl: "https://gw.test" } }, { site: "s2-a" }]);
  assert.ok(!f.log.some((l) => l.includes("legacy")));
  assert.deepEqual(f.log.filter((l) => l.startsWith("read:site")).length, 2, "s2-a and s2-b read, never the one without a signer");

  // A config that names another site stops the removal.
  const wrong = fakes({ io: { sites: async () => [{ siteId: "s2-a", siteFeedSigner: OLD0.address }] } });
  wrong.feeds.set(at(OLD0.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-other" } });
  const units = await wrong.steps.copyUnits(await wrong.steps.keysOf(NEW), { fresh: true });
  await assert.rejects(units.find((u) => u.label.includes("s2-a"))!.run(), /Couldn't read one of your websites/);
});

test("copy: profile and avatar read leniently, the privacy notice thoroughly - an unread notice stops the removal", async () => {
  const f = fakes();
  f.feeds.set(at(OLD0.address, profileAvatarContentTopic(PARENT)), { value: { ref: "a" } });
  f.feeds.set(at(OLD0.address, organiserNoticeContentTopic(PARENT)), { value: { notice: 1 } });
  await copy(f, true);
  assert.deepEqual(f.log, [
    `read:profile:lenient:${OLD0.address.toLowerCase()}`,
    `read:profile:lenient:${OLD0.address.toLowerCase()}`,
    "write:profile:0",
    `read:notice:thorough:${OLD0.address.toLowerCase()}`,
    "write:notice:0",
  ]);
  const unread = fakes();
  unread.feeds.set(at(OLD0.address, organiserNoticeContentTopic(PARENT)), "unavailable");
  const units = await unread.steps.copyUnits(await unread.steps.keysOf(NEW), { fresh: true });
  await assert.rejects(units.at(-1)!.run(), /privacy notice/);
});

// The names list (Fable 12-15, Q3; tests 23-24): Safe only, moved as read, anything uncertain stops the removal.
const NAMES_TOPIC = namesRecordTopic(SUB_ENS_DEFAULT_CHAIN_ID, SUB_ENS_DEPLOYMENTS[SUB_ENS_DEFAULT_CHAIN_ID].registry, PARENT);
const onSafe = { host: { safe: {} as SafeRotationHost } };

test("copy: the names list moves under the new signer as read, at version 0 when fresh - Safe only", async () => {
  const f = fakes(onSafe);
  const list = { format: "woco.names.v1", names: [{ label: "punkpub" }, { label: "later", gone: 5 }] };
  f.feeds.set(at(OLD0.address, NAMES_TOPIC), { value: list });
  await copy(f, true);
  assert.ok(f.log.includes(`names:${OLD0.address.toLowerCase()}`), "read under the signer being left");
  assert.ok(f.log.includes("write:names:0"));
  assert.deepEqual(f.written.filter((w) => w.family === "names"), [{ family: "names", topic: NAMES_TOPIC, data: list }]);
  // Not fresh: the write probes, as every other unit's.
  const again = fakes(onSafe);
  again.feeds.set(at(OLD0.address, NAMES_TOPIC), { value: list });
  await copy(again, false);
  assert.ok(again.log.includes("write:names:probe"));

  // The Kernel: the server's scan is the list, none is ever written - no unit, no read.
  const kernel = fakes();
  kernel.feeds.set(at(OLD0.address, NAMES_TOPIC), { value: list });
  const units = await kernel.steps.copyUnits(await kernel.steps.keysOf(NEW), { fresh: true });
  assert.equal(units.some((u) => u.label === "names list"), false);
  await copy(kernel, true);
  assert.equal(kernel.log.some((l) => l.startsWith("names:") || l.startsWith("write:names")), false);
});

test("copy: no names list writes nothing; one that could not be read stops the removal with words, nothing written", async () => {
  const none = fakes(onSafe);
  await copy(none, true);
  assert.ok(none.log.includes(`names:${OLD0.address.toLowerCase()}`));
  assert.equal(none.written.some((w) => w.family === "names"), false);

  const unread = fakes(onSafe);
  unread.feeds.set(at(OLD0.address, NAMES_TOPIC), "unavailable");
  const units = await unread.steps.copyUnits(await unread.steps.keysOf(NEW), { fresh: true });
  await assert.rejects(units.find((u) => u.label === "names list")!.run(), (e: Error) => e.message === NAMES_COPY_UNREAD);
  assert.equal(unread.written.some((w) => w.family === "names"), false);
});

test("F1: the copy and the write hold use the generation being left - the device's own + 1 - never 'current'", async () => {
  const f = fakes({ gen: 1, io: { eventIds: async () => [ID(1)] } });
  f.feeds.set(at(OLD1.address, eventContentTopic(ID(1))), { value: event(ID(1)) });
  const release = f.steps.holdWrites();
  release();
  const { found } = await copy(f, true);
  assert.deepEqual(f.leavingAsked.slice(0, 2), [2, 2]);
  assert.equal(f.log[0], `hold:${OLD1.address.toLowerCase()}`);
  assert.deepEqual(found.filter(Boolean), [{ event: true }], "read under generation 1's signer");
});

test("F1: each step after the flip moves from the pending removal's generation, never the device's current one", async () => {
  // After adopt this device holds generation 2 as current; the removal being finished moved from generation 1.
  const f = fakes({ gen: 2 });
  const keys = await f.steps.keysOf(NEW);
  const seen: string[] = [];
  f.io.social = async () => ({
    readLive: async (feed) => (seen.push(feed.toLowerCase()), []),
    readStatement: async () => null,
    write: async () => true,
  });
  await f.steps.after.social(keys, ctx({ gen: 2 }));
  await f.steps.after.receipts(keys, ctx({ gen: 2 }));
  assert.deepEqual(seen, [OLD1.address.toLowerCase(), OLD1.address.toLowerCase()]);
  assert.deepEqual(f.leavingAsked, [2]);
});

// ── The flip's key move and the lock-out ──

test("the events' key move: from the chain, with the ids the copy just read added; the flip carries at most one op's worth", async () => {
  const series = (n: number) => [{ onChainEventId: ID(n) }];
  const f = fakes({
    io: {
      eventIds: async () => [ID(1), ID(2)],
      organiserKeysDue: async (_p, _k, opts) => {
        f.log.push(`due:${opts.strict ? "strict" : "lenient"}:${opts.extraIds.length}`);
        return { ledger: LEDGER, ids: Array.from({ length: 40 }, (_, i) => ID(i + 1)) };
      },
    },
  });
  f.feeds.set(at(OLD0.address, eventContentTopic(ID(1))), { value: event(ID(1), { series: series(7) } as never) });
  f.feeds.set(at(OLD0.address, eventContentTopic(ID(2))), { value: event(ID(2), { series: [{ onChainEventId: "not-an-id" }] } as never) });
  const { keys } = await copy(f, true);
  const move = await f.steps.organiserKeyMove(keys);
  const { ORGANISER_KEY_IDS_WITH_FLIP } = await import("@woco/shared/ticket/ledger2");
  assert.equal(move && "ids" in move && move.ids.length, ORGANISER_KEY_IDS_WITH_FLIP);
  assert.deepEqual(f.log.filter((l) => l.startsWith("due:")), ["due:lenient:1"], "one well-formed id added; never strict at the flip");

  // The after step: strict, chain only, in op-sized pieces.
  await f.steps.after.organiser(keys, ctx());
  assert.deepEqual(f.log.filter((l) => l.startsWith("due:")).at(-1), "due:strict:0");
  const { MAX_ORGANISER_KEY_IDS } = await import("@woco/shared/ticket/ledger2");
  assert.equal(f.log.filter((l) => l.startsWith("moveKey:")).length, Math.ceil(40 / MAX_ORGANISER_KEY_IDS));

  // No ledger in this build: no move, nothing to do after.
  const none = fakes({ io: { organiserKeysDue: async () => null } });
  const k = await none.steps.keysOf(NEW);
  assert.equal(await none.steps.organiserKeyMove(k), null);
  await none.steps.after.organiser(k, ctx());
});

test("the server is counted as told only when it names the ring just set, or one built on it", async () => {
  const keys = await fakes().steps.keysOf(NEW);
  await fakes().steps.after.server(keys, ctx());
  const later = fakes({ io: { refreshKeyring: async () => ({ ok: true, data: { ref: "b9".repeat(32), gen: 1 } }), ringBuiltOn: async (ref, flip) => ref === "b9".repeat(32) && flip.next === RING } });
  await later.steps.after.server(keys, ctx());
  for (const io of [
    { refreshKeyring: async () => ({ ok: true, data: { ref: "b9".repeat(32), gen: 1 } }) },
    { refreshKeyring: async () => ({ ok: true, data: null }) },
    { refreshKeyring: async () => ({ ok: false, error: "down" }) },
  ]) {
    await assert.rejects(fakes({ io }).steps.after.server(keys, ctx()));
  }
});

test("5b4b-1 under Safe: the account key rides the flip with no scan, the organiser step moves nothing, and records wait for the server's read", async () => {
  const seenAt: number[] = [];
  let saw = false;
  let accountKey: string | null | "error" = null;
  const keyReadAt: number[] = [];
  const safe: NonNullable<RotationHost["safe"]> = {
    readAnchor: async () => null,
    readCoOwners: async () => [],
    accountKeyMove: (key) => ({ ledger: LEDGER, key, outgoing: "0x" + "dd".repeat(20) }),
    serverSaw: async (minBlock, gone) => (seenAt.push(minBlock), saw && gone.length > 0),
    listedAt: async () => ["0x" + "a1".repeat(20)],
    grantNonces: async () => ({}),
    accountKeyAt: async (minBlock) => (keyReadAt.push(minBlock), accountKey),
  };
  const f = fakes({ host: { safe } });
  const keys = await f.steps.keysOf(NEW);
  assert.deepEqual(await f.steps.organiserKeyMove(keys), { ledger: LEDGER, key: keys.organiserKey, outgoing: "0x" + "dd".repeat(20) });
  // The organiser step: done only when a read at or above the flip's block shows the NEW key (Fable 12-07 sign-off,
  // nit 6) - the key the flip should have set, never another, never unread.
  accountKey = keys.organiserKey.toUpperCase().replace("0X", "0x");
  await f.steps.after.organiser(keys, ctx({ flipBlock: 91 }));
  assert.deepEqual(keyReadAt, [91]);
  for (const [other, says] of [["0x" + "dd".repeat(20), /not the new one/], [null, /not the new one/], ["error", /could not be read/]] as const) {
    accountKey = other;
    await assert.rejects(f.steps.after.organiser(keys, ctx({ flipBlock: 91 })), says, `${other} is not done`);
  }
  assert.ok(!f.log.some((l) => l.startsWith("due:") || l.startsWith("moveKey")), "no scan, no move");
  // The server has not read the removal: no record goes, and the step is left for the next open.
  const going = ctx({ flipBlock: 77, grantNonces: { ["0x" + "c3".repeat(20)]: "0x" + "aa".repeat(32) } });
  await assert.rejects(f.steps.after.records(keys, going), /has not seen the removal/);
  assert.ok(!f.log.some((l) => l.startsWith("removeRecord")));
  // A new run (one answer per run) once it has: each record removed naming the one it was planned against.
  saw = true;
  const g = fakes({ host: { safe } });
  await g.steps.after.records(keys, going);
  assert.deepEqual(g.log, [`removeRecord:${"0x" + "c3".repeat(20)}:${"0x" + "aa".repeat(32)}`]);
  assert.deepEqual(seenAt, [77, 77]);
  // The readers and the end's read follow the stack.
  assert.ok(g.steps.listedAfterFlip && g.steps.grantNoncesOf);
  assert.equal(fakes().steps.listedAfterFlip, undefined);
});

test("S1 (Fable PR 3a sign-off): a removal with a key owed puts the owed key to the server before its record goes", async () => {
  const P2 = "0x" + "b2".repeat(20);
  const X = "0x" + "d4".repeat(20); // owed: off the list before this removal, still in the ring
  for (const p2Back of [false, true]) {
    const asked: string[][] = [];
    const safe: NonNullable<RotationHost["safe"]> = {
      readAnchor: async () => null,
      readCoOwners: async () => [SELF.address],
      accountKeyMove: (key) => ({ ledger: LEDGER, key, outgoing: "0x" + "dd".repeat(20) }),
      serverSaw: async (_minBlock, gone) => (asked.push([...gone]), true),
      // P2 added back straight after the flip, or not; X stays off.
      listedAt: async () => (p2Back ? [SELF.address, P2] : [SELF.address]),
      grantNonces: async () => ({}),
      accountKeyAt: async () => null,
    };
    const f = fakes({ host: { safe, flip: async () => ({ confirmed: true, block: 50 }) } });
    const keys = await f.steps.keysOf(NEW);
    // The flip takes P2 off: its early question is about P2 alone.
    await f.steps.flip([P2], { prev: null, next: RING }, { ledger: LEDGER, key: keys.organiserKey, outgoing: "0x" + "dd".repeat(20) });
    // The lock-out runs over P2 AND the owed X (departure 1): X is asked about, once, before X's record goes.
    const lockout = ctx({ going: [P2, X], flipBlock: 50, grantNonces: { [X]: "0x" + "aa".repeat(32) } });
    await f.steps.after.server(keys, lockout);
    await f.steps.after.records(keys, lockout);
    const aboutX = asked.filter((a) => a.includes(X));
    assert.equal(aboutX.length, 1, `X put to the server once (P2 back: ${p2Back})`);
    assert.deepEqual(aboutX[0], p2Back ? [X] : [P2, X]);
    assert.ok(f.log.includes(`removeRecord:${X}:${"0x" + "aa".repeat(32)}`));
  }
});

test("gap 1: under Safe the hold is carried per account (carried-hold.ts) and the flip's errors judged by the host; the Kernel neither", async () => {
  const k = fakes({ host: { flipMayHaveLanded: () => true } });
  assert.equal(k.steps.carriedHold, undefined, "the Kernel's hold ends with its run");
  assert.equal(k.steps.flipMayHaveLanded, undefined);
  const safe = {
    readAnchor: async () => null,
    readCoOwners: async () => [],
    accountKeyMove: () => null,
    serverSaw: async () => true,
    listedAt: async () => [],
    grantNonces: async () => ({}),
    accountKeyAt: async () => null,
  } as NonNullable<RotationHost["safe"]>;
  const f = fakes({ host: { safe, flipMayHaveLanded: (e) => e === "sent" } });
  assert.equal(f.steps.flipMayHaveLanded!("sent"), true);
  assert.equal(f.steps.flipMayHaveLanded!("refused"), false);
  dropCarriedHold(PARENT);
  let released = 0;
  const before = Date.now();
  f.steps.carriedHold!.keep(() => void released++);
  assert.ok(carriedHoldAt(PARENT.toUpperCase().replace("0X", "0x"))! >= before, "kept under this account, stamped now");
  const r = f.steps.carriedHold!.take();
  assert.equal(carriedHoldAt(PARENT), null);
  // Kept again with the stamp it was taken with: the stamp passes through.
  f.steps.carriedHold!.keep(r!.release, 1_234);
  assert.equal(carriedHoldAt(PARENT), 1_234);
  f.steps.carriedHold!.take()!.release();
  assert.equal(released, 1);
});

// ── The finish ──

test("a website: the pointer only (its settings were copied before the flip), a paced deploy, then its name at the new feed", async () => {
  const f = fakes({ io: { sites: async () => [{ siteId: "s2-a", siteFeedSigner: OLD0.address }] } });
  f.feeds.set(at(OLD0.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-a", subEnsLabel: "club" } });
  const copies = { at: 5, events: [] };
  f.io.readSiteEvents = async () => ({ ok: true, data: { copies } });
  f.io.deploySite = async (siteId, opts) => {
    assert.equal(opts.events, copies, "with its events' pages: without them the deploy would take those down");
    f.log.push(`deploy:${siteId}:paced=${opts.paced}`);
    return { ok: true, data: { contentHash: "c".repeat(64), feedManifestHash: "f".repeat(64), siteUrl: "", multisiteFeed: { nextIndex: 0, rootChunkPayloadB64: "" }, subEns: { status: "awaiting_signature", label: "club", target: "f".repeat(64) } as never } };
  };
  const { keys } = await copy(f, true);
  f.log.length = 0;
  await f.steps.moveSite(keys, ctx(), "s2-a");
  const signer = keys.feedSigner.address.toLowerCase();
  assert.deepEqual(f.log, [
    `publish:s2-a:${signer}`,
    "deploy:s2-a:paced=true",
    `point:club:${"f".repeat(64)}:${signer}:${multisiteFeedTopic("s2-a")}`,
  ], "no second read or write of the settings in the same run");
});

test("a website whose events cannot be read is not deployed without their pages", async () => {
  const f = fakes({ io: { sites: async () => [{ siteId: "s2-a", siteFeedSigner: OLD0.address }] } });
  f.feeds.set(at(OLD0.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-a" } });
  f.io.readSiteEvents = async () => ({ ok: false, error: "down" });
  const { keys } = await copy(f, true);
  f.log.length = 0;
  await assert.rejects(f.steps.moveSite(keys, ctx(), "s2-a"), /down/);
  assert.deepEqual(f.log.filter((l) => /^(publish|deploy):/.test(l)), [], "and nothing is written on the way to that");
});

test("one event that cannot be read does not keep a website on the removed passkey's feed", async () => {
  const f = fakes({ io: { sites: async () => [{ siteId: "s2-a", siteFeedSigner: OLD0.address }] } });
  f.feeds.set(at(OLD0.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-a" } });
  const copies = { at: 5, events: [] };
  f.io.readSiteEvents = async () => ({ ok: false, error: "one unread", data: { copies } });
  let sent: unknown;
  const deploy = f.io.deploySite;
  f.io.deploySite = async (...args) => { sent = args[1].events; return deploy(...args); };
  const { keys } = await copy(f, true);
  await f.steps.moveSite(keys, ctx(), "s2-a");
  assert.equal(sent, copies);
});

test("a name is re-pointed only for the organiser's own label, a deploy this device signed, at that deploy's feed", async () => {
  const cases: [string, Partial<{ label: string; target: string; multisite: boolean; silent: boolean }>][] = [
    ["the reply names another label", { label: "other" }],
    ["the reply names another target", { target: "9".repeat(64) }],
    ["the feed update was not signed here", { multisite: false }],
    ["the policy wants a tap", { silent: false }],
  ];
  for (const [why, o] of cases) {
    const f = fakes({ io: { mayPointSilently: async () => o.silent ?? true } });
    f.feeds.set(at(OLD0.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-a", subEnsLabel: "club" } });
    f.io.sites = async () => [{ siteId: "s2-a", siteFeedSigner: OLD0.address }];
    f.io.deploySite = async () => ({
      ok: true,
      data: {
        contentHash: "c".repeat(64),
        feedManifestHash: "f".repeat(64),
        siteUrl: "",
        ...(o.multisite === false ? {} : { multisiteFeed: { nextIndex: 0, rootChunkPayloadB64: "" } }),
        subEns: { status: "awaiting_signature", label: o.label ?? "club", target: o.target ?? "f".repeat(64) } as never,
      },
    });
    const { keys } = await copy(f, true);
    await assert.rejects(f.steps.moveSite(keys, ctx(), "s2-a"), /was not re-pointed/, why);
    assert.ok(!f.log.some((l) => l.startsWith("point:")), why);
  }
});

test("a retired website is skipped before any deploy; one not copied before the flip is not moved at all", async () => {
  const f = fakes({ io: { publishSitePointer: async () => ({ ok: false, code: "SITE_ID_RETIRED" }) } });
  f.feeds.set(at(OLD0.address, siteConfigTopic("old-id")), { value: { siteId: "old-id" } });
  f.io.sites = async () => [{ siteId: "old-id", siteFeedSigner: OLD0.address }];
  const { keys } = await copy(f, true);
  await f.steps.moveSite(keys, ctx(), "old-id");
  assert.ok(!f.log.some((l) => l.startsWith("deploy")));

  // A later run (nothing copied in it): read under the NEW keys only - never copied from the old ones after the flip.
  const later = fakes();
  await later.steps.moveSite(keys, ctx(), "s2-x");
  assert.deepEqual(later.log, [`read:site:thorough:${keys.feedSigner.address.toLowerCase()}`]);
});

test("an event page from the plan: deployed paced at its own gateway with its name, then the name at the page's feed", async () => {
  const f = fakes();
  f.io.deployEventPage = async (eventId, opts) => {
    f.log.push(`deployPage:${eventId}:${opts.gatewayUrl}:${opts.subEnsLabel}:paced=${opts.paced}`);
    return { ok: true, feedSigned: true, data: { contentHash: "c".repeat(64), feedManifestHash: "e".repeat(64), feedOwner: "client", subEns: { status: "awaiting_signature", label: "party", target: "e".repeat(64) } as never } };
  };
  const keys = await f.steps.keysOf(NEW);
  await f.steps.movePage(keys, ctx(), { eventId: ID(4), label: "party" });
  await f.steps.movePage(keys, ctx(), { eventId: ID(5), label: "party", gatewayUrl: "https://own.test" });
  const signer = keys.feedSigner.address.toLowerCase();
  assert.deepEqual(f.log, [
    `deployPage:${ID(4)}:https://etherna.test:party:paced=true`,
    `point:party:${"e".repeat(64)}:${signer}:${eventPageFeedTopic(ID(4))}`,
    `deployPage:${ID(5)}:https://own.test:party:paced=true`,
    `point:party:${"e".repeat(64)}:${signer}:${eventPageFeedTopic(ID(5))}`,
  ]);
  // Not the organiser's own page feed, or its update not signed here: never pointed silently.
  for (const [feedSigned, feedOwner] of [[false, undefined], [true, "server"], [false, "client"]] as const) {
    const other = fakes();
    other.io.deployEventPage = async () => ({
      ok: true,
      feedSigned,
      data: { contentHash: "c".repeat(64), feedManifestHash: "e".repeat(64), ...(feedOwner ? { feedOwner } : {}), subEns: { status: "awaiting_signature", label: "party", target: "e".repeat(64) } as never },
    });
    await assert.rejects(other.steps.movePage(keys, ctx(), { eventId: ID(4), label: "party" }), /was not re-pointed/, `${feedSigned}/${feedOwner}`);
    assert.ok(!other.log.some((l) => l.startsWith("point:")));
  }
});

test("a removal that kept no plan finds its websites and named events once, under the new keys", async () => {
  const f = fakes({ io: { eventIds: async () => [ID(1), ID(2)], sites: async () => [{ siteId: "s2-a", siteFeedSigner: OLD0.address }] } });
  const keys = await f.steps.keysOf(NEW);
  f.feeds.set(at(keys.feedSigner.address, eventContentTopic(ID(1))), { value: event(ID(1), { subEnsLabel: "party" } as never) });
  f.feeds.set(at(keys.feedSigner.address, eventContentTopic(ID(2))), { value: event(ID(2)) });
  assert.deepEqual(await f.steps.finishPlan(keys, ctx()), { sites: ["s2-a"], pages: [{ eventId: ID(1), label: "party" }] });
});

test("R1: the contact list opens under the keys left OR the new one (a list sealed since the flip), and is sealed to the new key", async () => {
  for (const sealedTo of ["old", "new"] as const) {
    const f = fakes();
    const keys = await f.steps.keysOf(NEW);
    const old = await f.steps.keysOf(SEED);
    const box = await sealBoxJsonCompressed(sealedTo === "old" ? old.orderPublicKey : keys.orderPublicKey, { version: 1, contacts: [{ email: "a@example.test" }] }, listSealContext(PARENT));
    f.io.marketingList = async () => ({ sealedList: box });
    await f.steps.after.list(keys, ctx({ gen: 1 }));
    assert.deepEqual(f.log.filter((l) => l.startsWith("upload")), ["upload:a@example.test"], sealedTo);
  }
  // None on record: nothing to move.
  const none = fakes();
  await none.steps.after.list(await none.steps.keysOf(NEW), ctx());
  assert.ok(!none.log.some((l) => l.startsWith("upload")));
});

test("S1: likes and follows - one already standing under the new keys is never brought back from the old ones", async () => {
  const written: string[] = [];
  const subjects = ["0x" + "01".repeat(20), "0x" + "02".repeat(20)] as const;
  const f = fakes({
    io: {
      social: async (): Promise<SocialDeps> => ({
        readLive: async () => [...subjects],
        // The first was withdrawn under the new keys after the flip.
        readStatement: async (_feed, _kind, subject) => (subject === subjects[0] ? false : null),
        write: async (_s, kind, subject) => (written.push(`${kind}:${subject}`), true),
      }),
    },
  });
  await f.steps.after.social(await f.steps.keysOf(NEW), ctx());
  assert.deepEqual(written, [`like:${subjects[1]}`, `follow:${subjects[1]}`]);
  const unread = fakes({ io: { social: async () => ({ readLive: async () => "unavailable", readStatement: async () => null, write: async () => true }) } });
  await assert.rejects(unread.steps.after.social(await unread.steps.keysOf(NEW), ctx()), /unreadable/);
});

// ── F4: nothing sent once the account changed here ──

test("F4: once the account changed here, no list, name, website, page or like is sent", async () => {
  let alive = true;
  const f = fakes({ host: { alive: () => alive } });
  const keys = await f.steps.keysOf(NEW);
  const old = await f.steps.keysOf(SEED);
  f.io.marketingList = async () => {
    alive = false; // signed out while the list was being read
    return { sealedList: await sealBoxJsonCompressed(old.orderPublicKey, { version: 1, contacts: [] }, listSealContext(PARENT)) };
  };
  await assert.rejects(f.steps.after.list(keys, ctx()), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!f.log.some((l) => l.startsWith("upload")));

  const dead = fakes({ host: { alive: () => false } });
  dead.feeds.set(at(keys.feedSigner.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-a" } as Site });
  await assert.rejects(dead.steps.moveSite(keys, ctx(), "s2-a"), (e: Error) => e instanceof RemovalStoppedError);
  await assert.rejects(dead.steps.movePage(keys, ctx(), { eventId: ID(1), label: "x" }), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!dead.log.some((l) => l.startsWith("publish") || l.startsWith("deploy")));
  const social = fakes({ host: { alive: () => false }, io: { social: async () => ({ readLive: async () => ["0x" + "01".repeat(20)], readStatement: async () => null, write: async () => assert.fail("sent") }) } });
  await assert.rejects(social.steps.after.social(keys, ctx()), (e: Error) => e instanceof RemovalStoppedError);
});

test("F4: a name is never pointed once the account changed here, even after its checks passed", async () => {
  let alive = true;
  const f = fakes({ host: { alive: () => alive }, io: { mayPointSilently: async () => ((alive = false), true) } });
  f.io.deployEventPage = async () => ({ ok: true, feedSigned: true, data: { contentHash: "c".repeat(64), feedManifestHash: "e".repeat(64), feedOwner: "client", subEns: { status: "awaiting_signature", label: "party", target: "e".repeat(64) } as never } });
  const keys = await f.steps.keysOf(NEW);
  await assert.rejects(f.steps.movePage(keys, ctx(), { eventId: ID(4), label: "party" }), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!f.log.some((l) => l.startsWith("point:")));
});

test("F4: the events' key move stops between op-sized pieces once the account changed here (Fable 12-07 sign-off)", async () => {
  let alive = true;
  const { MAX_ORGANISER_KEY_IDS } = await import("@woco/shared/ticket/ledger2");
  const f = fakes({
    host: { alive: () => alive, moveOrganiserKey: async (m) => void (f.log.push(`moveKey:${m.ids.length}`), (alive = false)) },
    io: { organiserKeysDue: async () => ({ ledger: LEDGER, ids: Array.from({ length: MAX_ORGANISER_KEY_IDS * 2 + 1 }, (_, i) => "0x" + (i + 1).toString(16).padStart(64, "0")) }) },
  });
  const keys = await f.steps.keysOf(NEW);
  await assert.rejects(f.steps.after.organiser(keys, ctx()), (e: Error) => e instanceof RemovalStoppedError);
  assert.equal(f.log.filter((l) => l.startsWith("moveKey:")).length, 1, "the piece already sent, no other");
});

test("F4: a website's deploy is not sent once the account changed after its pointer (Fable 12-07 sign-off)", async () => {
  let alive = true;
  const f = fakes({ host: { alive: () => alive }, io: { sites: async () => [{ siteId: "s2-a", siteFeedSigner: OLD0.address }] } });
  f.feeds.set(at(OLD0.address, siteConfigTopic("s2-a")), { value: { siteId: "s2-a" } });
  const { keys } = await copy(f, true);
  f.io.publishSitePointer = async (site) => {
    f.log.push(`publish:${site.siteId}`);
    alive = false;
    return { ok: true };
  };
  await assert.rejects(f.steps.moveSite(keys, ctx(), "s2-a"), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(f.log.includes("publish:s2-a"));
  assert.ok(!f.log.some((l) => l.startsWith("deploy")), JSON.stringify(f.log));
});

test("F4: receipts are not moved once the account changed here (with receipts switched on)", async () => {
  const flags = FEATURES as { holdingReceiptsAllowed: boolean };
  const was = flags.holdingReceiptsAllowed;
  flags.holdingReceiptsAllowed = true;
  try {
    const live = fakes();
    const keys = await live.steps.keysOf(NEW);
    await live.steps.after.receipts(keys, ctx());
    assert.ok(live.log.some((l) => l.startsWith("receipts:")), "moved while signed in");
    const dead = fakes({ host: { alive: () => false } });
    await assert.rejects(dead.steps.after.receipts(keys, ctx()), (e: Error) => e instanceof RemovalStoppedError);
    assert.ok(!dead.log.some((l) => l.startsWith("receipts:")));
  } finally {
    flags.holdingReceiptsAllowed = was;
  }
});

test("F4 at send time: the new key is bound to THIS account - its check follows the host, not a snapshot", async () => {
  let alive = true;
  let check: (() => boolean) | null = null;
  const f = fakes({ host: { alive: () => alive }, io: { bindWrites: (_owner, a) => ((check = a), () => {}) } });
  f.steps.bindWrites("0x" + "f1".repeat(20));
  assert.equal(check!(), true);
  alive = false;
  assert.equal(check!(), false);
});

// ── The live I/O's wiring (source): pacing, routes, the hold ──

const LIVE = readFileSync(new URL("../src/lib/keyring/rotate-live.ts", import.meta.url), "utf8");
const liveIO = LIVE.slice(LIVE.indexOf("export function liveRotationIO("));

test("live I/O: every removal write is paced - feeds, events, websites' and pages' feed updates, likes", () => {
  assert.match(liveIO, /writeContentFeed\(\{ signerPrivKey, topic, data, route, paceWhenBusy: true,/);
  assert.match(liveIO, /signEventFeedSoc\(feed, signer, knownVersion, orderKeyRef, \{ paceWhenBusy: true \}\)/);
  assert.match(liveIO, /\(await writeStatement\(signer, kind, subject, value, \{ paceWhenBusy: true \}\)\)\.ok/);
  // ...and the flag reaches the write and its subject index (never a transport: only tests pick where a chunk goes).
  const core = readFileSync(new URL("../src/lib/social/social-core.ts", import.meta.url), "utf8");
  assert.match(core, /route: k\.route,\n\s+\.\.\.\(opts\.paceWhenBusy \? \{ paceWhenBusy: true \} : \{\}\),\n\s+transport: opts\.transport,/);
  assert.match(core, /addToSubjectIndex\(signer, subject, k, \{ \.\.\.\(opts\.paceWhenBusy \? \{ paceWhenBusy: true \} : \{\}\), transport: opts\.transport \}\)/);
  const idx = readFileSync(new URL("../src/lib/social/subject-index.ts", import.meta.url), "utf8");
  assert.match(idx, /knownVersion,\n\s+\.\.\.\(opts\.paceWhenBusy \? \{ paceWhenBusy: true \} : \{\}\),\n\s+transport: opts\.transport,/);
  const vw = readFileSync(new URL("../src/lib/swarm/verified-write.ts", import.meta.url), "utf8");
  assert.match(vw, /\.\.\.\(args\.paceWhenBusy \? \{ paceWhenBusy: true \} : \{\}\),\n\s+transport: args\.transport,\n\s+\}\);\n\s+return verifyLanded/);
  const sites = readFileSync(new URL("../src/lib/api/sites.ts", import.meta.url), "utf8");
  assert.equal((sites.match(/\.\.\.\(paced \? \{ paceWhenBusy: true \} : \{\}\)|\.\.\.\(opts\.paced \? \{ paceWhenBusy: true \} : \{\}\)/g) ?? []).length, 2, "deploySite and deployEventPage pace their feed update");
  // And the moves ask for it (behaviour above: paced=true).
  assert.match(LIVE, /wocoAppUrl: io\.appUrl, site, events: read\.data\.copies, parentAddress: parent, paced: true \}/);
});

test("live I/O: settings write on Etherna as the builder's, reads ask each family's node; the hold names the owner", () => {
  assert.match(liveIO, /if \(family === "site" && write\) return feedRouteFor\(ETHERNA_GATEWAY_URL\);/);
  assert.match(liveIO, /\{ event: FEED_ROUTES\.event, site: FEED_ROUTES\.site, profile: FEED_ROUTES\.profile, notice: FEED_ROUTES\.privacyNotice, names: FEED_ROUTES\.names \}\[family\]/);
  // The names list is read by the names rule (a race-jammed head read past, a stuck one refused), on its own route.
  assert.match(liveIO, /namesToCopy: async \(signer, topic\) => \{[\s\S]*?return namesListToCopy\(liveNamesFeedIO, signer, topic\);/);
  assert.match(liveIO, /holdWrites: \(owner\) => holdWritesBy\(owner\),/);
  assert.match(liveIO, /siteGateway: ETHERNA_GATEWAY_URL,/);
  // No settings re-write when moving a website: the pointer only.
  assert.doesNotMatch(LIVE, /\bpublishSite\(/);
  assert.doesNotMatch(LIVE, /import\.meta\.env\.VITE_[A-Z_]+ \?\?/, "env read through buildEnv only (node-safe)");
});

test("5b4b-1b: the server's read of the removal starts at the flip's receipt, and the safe-head wait is the host's (absent on the Kernel)", () => {
  const between = (a: string, b: string) => {
    const i = LIVE.indexOf(a);
    assert.ok(i >= 0, a);
    return LIVE.slice(i, LIVE.indexOf(b, i));
  };
  // Fable 5b4b-1 Q7: a read only - the records still wait for it AND for the safe head - so the removed passkey's
  // sessions do not last the wait longer. Started with the flip's own block, the one the after steps reuse.
  const flip = between("flip: async (going, ring, move) => {", "adopt: (chain)");
  // Not for "Finish removing" (nobody taken off here): the run's one answer is then asked about the owed keys.
  assert.match(flip, /const r = await h\.flip\(going, ring, move\);\n(\s+\/\/[^\n]*\n)*\s+if \(safe && r\.block && going\.length > 0\) void safeServerSaw\(r\.block, going\)\.catch\(\(\) => \{\}\);\n\s+return r;/);
  // The wait is passed through as given; a Kernel host has none, so the sequencer skips it.
  assert.match(LIVE, /confirmFlip: h\.confirmFlip \? \(f\) => h\.confirmFlip!\(f\) : undefined,/);
});

test("events left on an old key are moved from ANY passkey at its unlock, once per ring, never on a partial read", () => {
  const KEYS = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  // On the Kernel. Under Safe (5b4b-1) the account key replaced the catch-up: the unlock only reads it.
  assert.match(KEYS, /void removalLeftHere\(h, seedAddr\)\.then\(\(\) => \(h\.safe\(\) \? accountKeyAtUnlock\(h\) : organiserKeysLeftBehind\(h, seedAddr\)\)\)/);
  const start = KEYS.indexOf("async function moveKeysLeftBehind(");
  const fn = KEYS.slice(start, KEYS.indexOf("\n}\n", start));
  assert.match(fn, /\(u\.chain\?\.gen \?\? 0\) < 1\) return/, "generation 0 never moved");
  assert.match(fn, /h\.deviceRole\(\) \|\| !\(await h\.currentKeysConfirmed\(\)\)\) return/, "only a co-owner on confirmed keys");
  assert.match(fn, /if \(await hasPendingRotation\(seedAddr\)\) return/, "a removal finishing here moves them itself");
  assert.match(fn, /organiserKeysDue\(u\.parent, key, deployment, \{ strict: true \}\)/, "only on a whole read");
  assert.match(fn, /derived\.privateKey\.fill\(0\)/, "only the address is kept");
  // The mark only after every move, and only for the ring it checked.
  const moves = fn.indexOf("flows.moveOrganiserKey(");
  const mark = fn.indexOf("setItem(organiserKeysMark(seedAddr), ring)");
  assert.ok(moves > 0 && mark > moves, "marked before the moves landed");
  // The chain's anchor, re-read before each op and the mark: a removal elsewhere mid-scan
  // must never see its events moved back to the key the removed passkey holds.
  assert.match(fn, /\(await readAnchor\(h, u\.parent, \{ fresh: true \}\)\) === ring/);
  assert.match(fn, /if \(!\(await stillHere\(\)\)\) return;\s*await flows\.moveOrganiserKey\(/);
  assert.match(fn, /if \(await stillHere\(\)\) globalThis\.localStorage\?\.setItem\(organiserKeysMark\(seedAddr\), ring\)/);
  inOrder(fn, "if (enrolling) await enrolling", "const ring = ", "the ring is read before this passkey's enrolment lands");
  assert.match(KEYS, /if \(movingKeys\) await movingKeys\.catch\(\(\) => \{\}\);/, "a removal waits for a catch-up op");
});
