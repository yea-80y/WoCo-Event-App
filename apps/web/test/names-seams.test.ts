/**
 * The two entry points for the account's names (Fable 12-15): claiming, adding and releasing
 * (`sub-ens/claim-name.ts`, rule C) and listing (`sub-ens/own-names-source.ts`), against a fake
 * feed, a fake chain and a fake mint.
 *
 * Rule C: a name is minted only once the list provably holds it. The list: never "ok" when it is
 * not known.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { SUB_ENS_DEPLOYMENTS } from "@woco/shared";
import {
  NAMES_RECORD_FORMAT,
  NAMES_RECORD_MAX,
  NAME_GONE_GRACE_SECONDS,
  namesRecordTopic,
  type NamesEntry,
} from "@woco/shared/sub-ens/names-record";
import { addOwnName, claimName, releaseOwnName, restartOwnNames, type NamesWriteDeps } from "../src/lib/sub-ens/claim-name.js";
import { ownNamePointer, ownNames, ownProfileName, type OwnNamesDeps } from "../src/lib/sub-ens/own-names-source.js";
import { NAMES_COPY_STUCK, NAMES_COPY_UNREAD, NAMES_LIST_UNREADABLE, namesListToCopy } from "../src/lib/sub-ens/names-list.js";
import { liveNamesFeedIO, type NamesFeedIO } from "../src/lib/sub-ens/names-record-io.js";
import type { NameRead } from "../src/lib/sub-ens/name-records.js";
import type { ContentFeedResult, ContentFeedWriteBase } from "../src/lib/swarm/content-feed.js";
import type { SpentBy } from "@woco/shared";
import type { FeedRoute } from "../src/lib/swarm/gateways.js";
import { ShownError } from "../src/lib/shown-error.js";

const CHAIN = 8453 as const;
const REGISTRY = SUB_ENS_DEPLOYMENTS[CHAIN].registry;
const ACCOUNT = "0xabcdef0000000000000000000000000000000001";
const OTHER = "0x00000000000000000000000000000000000000b2";
/** Hex letters in it, so a test can write it in another case. */
const SIGNER = { privKey: `0x${"11".repeat(32)}`, address: "0x51500000000000000000000000000000000abcde" };
const TOPIC = namesRecordTopic(CHAIN, REGISTRY, ACCOUNT);
const T = 1_797_607_157;

const list = (...names: NamesEntry[]) => ({ format: NAMES_RECORD_FORMAT, names });

/** The list's feed: one value per version; a version may be spent (will never read, and why) or read absent. */
class FakeFeed implements NamesFeedIO {
  readonly versions: unknown[] = [];
  readonly spent = new Map<number, SpentBy>();
  /** Versions below the head that read absent (a lost chunk, a false 404). */
  readonly lost = new Set<number>();
  /** The head read answers "could not read". */
  down = false;
  /** The head read's scan was inconclusive. */
  dirty = false;
  /** Only this many more head reads are inconclusive. */
  dirtyFor = 0;
  /** Reads of one exact version answer "could not read" (the network, not the feed). */
  readAtDown = false;
  /** Only these versions answer "could not read". */
  readonly readAtDownAt = new Set<number>();
  /** Reads of one exact version throw. */
  readAtThrows = false;
  /** What the read-back says about our save. */
  saveResult: "verified" | "unconfirmed" = "verified";
  /** Another device's list, landing at the version our first attempt aims at. */
  race: unknown = null;
  writes = 0;
  /** Saves begun, written or not. */
  attempts = 0;
  inLock = false;
  readonly outsideLock: string[] = [];

  private head(): ContentFeedResult<unknown> {
    if (this.down) return { status: "unavailable", reason: "down" };
    const top = this.versions.length - 1;
    if (top < 0) return { status: "absent" };
    const spentBy = this.spent.get(top);
    if (spentBy) return { status: "unavailable", reason: "spent", unusableAt: top, spentBy };
    const dirtyOnce = this.dirtyFor > 0;
    if (dirtyOnce) this.dirtyFor--;
    return { status: "found", value: this.versions[top], version: top, scanClean: !this.dirty && !dirtyOnce };
  }

  private base(): ContentFeedWriteBase<unknown> {
    const read = this.head();
    const nextVersion = read.status === "absent" ? 0 : read.status === "found" ? (read.scanClean ? read.version + 1 : null)
      : read.unusableAt !== undefined ? read.unusableAt + 1 : null;
    return { read, nextVersion, owner: SIGNER.address.slice(2), topic: TOPIC, route: {} as FeedRoute };
  }

  async readBase(owner: string, topic: string) {
    if (!this.inLock) this.outsideLock.push("readBase");
    assert.equal(owner, SIGNER.address);
    assert.equal(topic, TOPIC);
    return this.base();
  }

  async readAt(_owner: string, _topic: string, version: number): Promise<ContentFeedResult<unknown>> {
    if (this.readAtThrows) throw new Error("offline");
    if (this.readAtDown || this.readAtDownAt.has(version)) return { status: "unavailable", reason: "down" };
    const spentBy = this.spent.get(version);
    if (spentBy) return { status: "unavailable", reason: "spent", unusableAt: version, spentBy };
    if (version >= this.versions.length || this.lost.has(version)) return { status: "absent" };
    return { status: "found", value: this.versions[version], version, scanClean: true };
  }

  /** As `writeAtNextVersion`: build on the attempt's head; a lost version re-reads and builds again. */
  async write({ base, build }: Parameters<NamesFeedIO["write"]>[0]) {
    if (!this.inLock) this.outsideLock.push("write");
    this.attempts++;
    let b = base;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (b.nextVersion === null) b = this.base();
      if (b.nextVersion === null) throw new Error("inconclusive");
      const value = JSON.parse(JSON.stringify(await build(b.read)));
      if (this.race !== null) {
        this.versions[b.nextVersion] = this.race;
        this.race = null;
        b = this.base();
        continue;
      }
      this.versions[b.nextVersion] = value;
      this.writes++;
      return this.saveResult;
    }
    throw new Error("superseded");
  }

  async exclusive<T>(_signer: string, job: () => Promise<T>) {
    this.inLock = true;
    try {
      return await job();
    } finally {
      this.inLock = false;
    }
  }

  latest(): NamesEntry[] {
    return (this.versions.at(-1) as { names: NamesEntry[] }).names;
  }
}

/** The chain: who holds each name, and the block time a read answers with. */
class FakeChain {
  readonly holders = new Map<string, string>();
  /** The Swarm reference each name points at. */
  readonly hashes = new Map<string, string>();
  time = T;
  down = false;
  readonly asked: string[][] = [];
  read = async (labels: readonly string[]): Promise<NameRead | null> => {
    this.asked.push([...labels]);
    if (this.down) return null;
    return {
      blockTime: this.time,
      records: [...new Set(labels)].map((label) => ({ label, owner: this.holders.get(label) ?? null, points: this.hashes.has(label), swarmHash: this.hashes.get(label) ?? null })),
    };
  };
}

function world(opts: { signer?: () => Promise<typeof SIGNER | null>; safe?: boolean } = {}) {
  const feed = new FakeFeed();
  const chain = new FakeChain();
  const minted: string[] = [];
  const deps: NamesWriteDeps = {
    safe: opts.safe ?? true,
    chainId: CHAIN,
    registry: REGISTRY,
    account: async () => ACCOUNT,
    signer: opts.signer ?? (async () => SIGNER),
    io: feed,
    readChain: chain.read,
    claim: async (label) => {
      minted.push(label);
      // What the mint sees: the list as it stands then.
      return { ok: true, data: { label, ensName: `${label}.woco.eth`, txHash: "0xabc" } };
    },
  };
  return { feed, chain, minted, deps };
}

// --- rule C ---------------------------------------------------------------------------------------

test("C: a claim saves the name, reads it back, then mints - in that order", async () => {
  const { feed, minted, deps } = world();
  let listedAtMint: NamesEntry[] | null = null;
  const claim = deps.claim;
  deps.claim = async (label) => {
    listedAtMint = feed.latest();
    return claim(label);
  };
  const res = await claimName("PunkPub", deps);
  assert.equal(res.ok, true);
  assert.deepEqual(minted, ["PunkPub"]);
  assert.deepEqual(listedAtMint, [{ label: "punkpub" }]);
  assert.deepEqual(feed.outsideLock, []);
});

test("C: nothing is minted when the save could not be confirmed", async () => {
  const { feed, minted, deps } = world();
  feed.saveResult = "unconfirmed";
  const res = await claimName("punkpub", deps);
  assert.equal(res.ok, false);
  assert.match(res.error!, /nothing was claimed/);
  assert.deepEqual(minted, []);
});

test("C: nothing is minted when the list cannot be read", async () => {
  const { feed, minted, deps } = world();
  feed.down = true;
  assert.equal((await claimName("punkpub", deps)).ok, false);
  feed.down = false;
  feed.versions.push(list({ label: "spare" }));
  feed.dirty = true;
  assert.equal((await claimName("punkpub", deps)).ok, false);
  assert.deepEqual(minted, []);
  assert.equal(feed.writes, 0);
});

test("C: nothing is minted while writes are held, and the hold's own message is shown", async () => {
  const { minted, deps } = world({
    signer: async () => {
      throw new ShownError("Your account is being secured - try again in a few minutes.");
    },
  });
  const res = await claimName("punkpub", deps);
  assert.equal(res.error, "Your account is being secured - try again in a few minutes.");
  assert.deepEqual(minted, []);
});

test("C: nothing is minted with no signer, or signed out", async () => {
  const noSigner = world({ signer: async () => null });
  assert.equal((await claimName("punkpub", noSigner.deps)).ok, false);
  assert.deepEqual(noSigner.minted, []);
  const out = world();
  out.deps.account = async () => null;
  assert.equal((await claimName("punkpub", out.deps)).ok, false);
  assert.deepEqual(out.minted, []);
});

test("C: a name already listed on a clean head is minted with no write", async () => {
  const { feed, minted, deps } = world();
  feed.versions.push(list({ label: "punkpub" }));
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.equal(feed.writes, 0);
  assert.deepEqual(minted, ["punkpub"]);
});

test("C: a head from an inconclusive scan is not proof the name is listed", async () => {
  const { feed, minted, deps } = world();
  feed.versions.push(list({ label: "punkpub" }));
  feed.dirty = true;
  assert.equal((await claimName("punkpub", deps)).ok, false);
  assert.deepEqual(minted, []);
});

test("C: a race won by a list this app cannot read is not written over", async () => {
  const { feed, minted, deps } = world();
  feed.versions.push(list({ label: "spare" }));
  feed.race = { format: "woco.names.v2", names: [] };
  assert.equal((await claimName("punkpub", deps)).ok, false);
  assert.deepEqual(feed.versions.at(-1), { format: "woco.names.v2", names: [] });
  assert.deepEqual(minted, []);
});

test("C: a marked name is not 'listed': the claim writes it unmarked first", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "punkpub", gone: T }));
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest(), [{ label: "punkpub" }]);
});

test("C: a list in a format this app cannot read is never written over, and nothing is minted", async () => {
  const { feed, minted, deps } = world();
  feed.versions.push({ format: "woco.names.v2", names: [{ label: "punkpub", owner: "future" }] });
  const res = await claimName("punkpub", deps);
  assert.equal(res.ok, false);
  assert.equal(feed.writes, 0);
  assert.deepEqual(minted, []);
});

test("C: a full list refuses the claim and mints nothing", async () => {
  const { feed, minted, deps } = world();
  feed.versions.push(list(...Array.from({ length: NAMES_RECORD_MAX }, (_, i) => ({ label: `name-${i}` }))));
  const res = await claimName("one-more", deps);
  assert.equal(res.ok, false);
  assert.match(res.error!, /full/);
  assert.deepEqual(minted, []);
});

test("a lost race builds again on the winner's list and keeps its name", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "spare" }));
  feed.race = list({ label: "spare" }, { label: "from-phone" });
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest().map((e) => e.label), ["spare", "from-phone", "punkpub"]);
});

test("a head jammed by a race is built past from the newest version before it", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "spare" }), list({ label: "spare" }, { label: "torn" }));
  feed.spent.set(1, "length");
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest().map((e) => e.label), ["spare", "punkpub"]);
});

test("versions jammed by a race are stepped over, down to the newest that reads", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "spare" }), list({ label: "x" }), list({ label: "y" }));
  feed.spent.set(1, "not-json");
  feed.spent.set(2, "length");
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest().map((e) => e.label), ["spare", "punkpub"]);
});

test("a list jammed all the way down to version 0 is built from nothing", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "x" }), list({ label: "y" }));
  feed.spent.set(0, "length");
  feed.spent.set(1, "length");
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest(), [{ label: "punkpub" }]);
});

/** Each leaves the save less than the list held: refused, nothing written, nothing minted (Fable 12-18, 1). */
const UNCERTAIN: [string, (feed: FakeFeed) => void][] = [
  ["a head with a page that reads absent", (f) => f.spent.set(1, "missing-page")],
  ["a version that reads absent below a jammed head", (f) => (f.versions.push(list({ label: "z" })), f.lost.add(1), f.spent.set(2, "length"))],
  ["a version with a page that reads absent below a jammed head", (f) => (f.versions.push(list({ label: "z" })), f.spent.set(1, "missing-page"), f.spent.set(2, "length"))],
];
for (const [what, setUp] of UNCERTAIN) {
  test(`C: ${what} stops the save - nothing written, nothing minted`, async () => {
    const { feed, minted, deps } = world();
    feed.versions.push(list({ label: "spare" }), list({ label: "spare" }, { label: "confirmed" }));
    setUp(feed);
    const res = await claimName("punkpub", deps);
    assert.equal(res.ok, false);
    // Not "try again" alone: it may never read, and "Your domains" offers to start the list again.
    assert.match(res.error!, /nothing was changed[\s\S]*start your list again/);
    assert.deepEqual(minted, []);
    assert.equal(feed.writes, 0);
  });
  test(`add: ${what} refuses as stuck - nothing written`, async () => {
    const { feed, chain, deps } = world();
    feed.versions.push(list({ label: "spare" }), list({ label: "spare" }, { label: "confirmed" }));
    chain.holders.set("punkpub", ACCOUNT);
    setUp(feed);
    const res = await addOwnName("punkpub", deps);
    assert.equal(res.ok === false && res.why, "stuck");
    assert.equal(feed.writes, 0);
  });
}

test("C: no readable version within the walk stops the save, though version 0 was never reached", async () => {
  const { feed, minted, deps } = world();
  feed.versions.push(list({ label: "spare" }));
  for (let v = 1; v <= 17; v++) {
    feed.versions.push(list({ label: "spare" }, { label: `name-${v}` }));
    feed.spent.set(v, "length");
  }
  const res = await claimName("punkpub", deps);
  assert.match(res.ok ? "" : res.error ?? "", /start your list again/);
  assert.deepEqual(minted, []);
  assert.equal(feed.writes, 0);
  // Sixteen below the head is still in reach.
  feed.spent.delete(1);
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest().map((e) => e.label), ["spare", "name-1", "punkpub"]);
});

test("the save tidies from the chain read it took: marks, then drops after a day, never the name added", async () => {
  const { feed, chain, deps } = world();
  feed.versions.push(list({ label: "released" }, { label: "long-gone", gone: T - NAME_GONE_GRACE_SECONDS }, { label: "mine", gone: T - 10 }));
  chain.holders.set("mine", ACCOUNT);
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest(), [{ label: "released", gone: T }, { label: "mine" }, { label: "punkpub" }]);
  assert.deepEqual(chain.asked, [["released", "long-gone", "mine", "punkpub"]]);
});

test("a chain that could not be read tidies nothing, and the claim still goes ahead", async () => {
  const { feed, chain, minted, deps } = world();
  feed.versions.push(list({ label: "long-gone", gone: T - 5 * NAME_GONE_GRACE_SECONDS }));
  chain.down = true;
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest(), [{ label: "long-gone", gone: T - 5 * NAME_GONE_GRACE_SECONDS }, { label: "punkpub" }]);
  assert.deepEqual(minted, ["punkpub"]);
});

test("under the Kernel stack a claim is the mint alone", async () => {
  const { feed, minted, deps } = world({ safe: false });
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(minted, ["punkpub"]);
  assert.equal(feed.writes, 0);
});

test("saves for one signer take turns in this browser (the live lock)", async () => {
  const order: string[] = [];
  const job = (name: string) => async () => {
    order.push(`${name} in`);
    await new Promise((r) => setTimeout(r, 20));
    order.push(`${name} out`);
  };
  await Promise.all([
    liveNamesFeedIO.exclusive(SIGNER.address, job("a")),
    liveNamesFeedIO.exclusive(SIGNER.address.toUpperCase().replace("0X", "0x"), job("b")),
  ]);
  assert.deepEqual(order, ["a in", "a out", "b in", "b out"]);
});

// --- adding a name you hold -----------------------------------------------------------------------

test("add: only a name the chain says this account holds", async () => {
  const { feed, chain, deps } = world();
  chain.holders.set("theirs", OTHER);
  chain.holders.set("mine", ACCOUNT);
  assert.deepEqual(await addOwnName("theirs", deps), { ok: false, why: "not-held", error: "That name isn't held by this account." });
  assert.equal((await addOwnName("nobody-has", deps)).ok, false);
  assert.equal(feed.writes, 0);
  assert.deepEqual(await addOwnName("Mine", deps), { ok: true });
  assert.deepEqual(feed.latest(), [{ label: "mine" }]);
});

test("add: a chain that could not be read refuses", async () => {
  const { feed, chain, deps } = world();
  chain.down = true;
  const res = await addOwnName("mine", deps);
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.why, "unchecked");
  assert.equal(feed.writes, 0);
});

test("add: a name already listed and held needs no write", async () => {
  const { feed, chain, deps } = world();
  feed.versions.push(list({ label: "mine" }));
  chain.holders.set("mine", ACCOUNT);
  assert.deepEqual(await addOwnName("mine", deps), { ok: true });
  assert.equal(feed.writes, 0);
});

// --- release --------------------------------------------------------------------------------------

test("release: the name leaves the list only after the release went through", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "punkpub" }, { label: "spare" }));
  const seen: NamesEntry[][] = [];
  const txHash = await releaseOwnName("punkpub", async () => {
    seen.push(feed.latest());
    return "0xrelease";
  }, deps);
  assert.equal(txHash, "0xrelease");
  assert.deepEqual(seen, [[{ label: "punkpub" }, { label: "spare" }]]);
  assert.deepEqual(feed.latest().map((e) => e.label), ["spare"]);
});

test("release: a release that failed leaves the list alone", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "punkpub" }));
  await assert.rejects(releaseOwnName("punkpub", async () => { throw new Error("relay refused"); }, deps), /relay refused/);
  assert.equal(feed.versions.length, 1);
});

test("release: a name the list turns out not to hold writes no version that changes nothing", async () => {
  const { feed, chain, deps } = world();
  feed.versions.push(list({ label: "spare" }));
  chain.holders.set("spare", ACCOUNT);
  // The first read cannot say; the save's own re-read is clean and has no "punkpub".
  feed.dirtyFor = 1;
  assert.equal(await releaseOwnName("punkpub", async () => "0xrelease", deps), "0xrelease");
  assert.equal(feed.writes, 0);
  assert.equal(feed.versions.length, 1);
});

test("release: a tidy still rides the removal when it changes something", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "spare" }));
  feed.dirtyFor = 1;
  await releaseOwnName("punkpub", async () => "0xrelease", deps);
  assert.deepEqual(feed.latest(), [{ label: "spare", gone: T }]);
});

test("release: a removal that failed does not fail the release", async () => {
  const { feed, deps } = world();
  feed.versions.push(list({ label: "punkpub" }));
  feed.down = true;
  assert.equal(await releaseOwnName("punkpub", async () => "0xrelease", deps), "0xrelease");
});

// --- the list -------------------------------------------------------------------------------------

function listWorld() {
  const feed = new FakeFeed();
  const chain = new FakeChain();
  let profile: { status: "found"; label: string | null } | { status: "unknown" } = { status: "found", label: null };
  const deps: OwnNamesDeps = {
    safe: true,
    chainId: CHAIN,
    registry: REGISTRY,
    account: async () => ACCOUNT,
    signerAddress: async () => SIGNER.address,
    io: feed,
    readProfileLabel: async () => profile,
    readChain: chain.read,
    server: async () => {
      throw new Error("the server was asked");
    },
  };
  return { feed, chain, deps, setProfile: (p: typeof profile) => { profile = p; } };
}

test("list: the names the chain says this account holds, never the server", async () => {
  const { feed, chain, deps } = listWorld();
  feed.versions.push(list({ label: "mine" }, { label: "theirs" }, { label: "gone", gone: T }));
  chain.holders.set("mine", ACCOUNT);
  chain.holders.set("theirs", OTHER);
  const res = await ownNames(deps);
  assert.deepEqual(res, { status: "ok", rows: [{ label: "mine", ensName: "mine.woco.eth", role: "free" }] });
});

test("list: unknown - never 'no names' - when anything could not be read", async () => {
  const cases: Record<string, (w: ReturnType<typeof listWorld>) => void> = {
    "list unread": (w) => { w.feed.down = true; },
    "inconclusive scan": (w) => { w.feed.versions.push(list({ label: "mine" })); w.feed.dirty = true; },
    "list in another format": (w) => { w.feed.versions.push({ format: "woco.names.v2" }); },
    "chain unread": (w) => { w.feed.versions.push(list({ label: "mine" })); w.chain.down = true; },
    "profile unread": (w) => { w.setProfile({ status: "unknown" }); },
    "no signer on this device": (w) => { w.deps.signerAddress = async () => null; },
    "signed out": (w) => { w.deps.account = async () => null; },
  };
  for (const [what, arrange] of Object.entries(cases)) {
    const w = listWorld();
    arrange(w);
    assert.deepEqual(await ownNames(w.deps), { status: "unknown" }, what);
  }
});

test("list: with no signer address on this device nothing is read at all", async () => {
  const w = listWorld();
  let reads = 0;
  w.deps.io = { readBase: async (...a) => { reads++; return w.feed.readBase(...a); }, readAt: async (...a) => { reads++; return w.feed.readAt(...a); } };
  w.deps.signerAddress = async () => null;
  assert.deepEqual(await ownNames(w.deps), { status: "unknown" });
  assert.equal(reads, 0);
});

test("list: no list and no profile name is ok with no rows, and asks the chain nothing", async () => {
  const { chain, deps } = listWorld();
  assert.deepEqual(await ownNames(deps), { status: "ok", rows: [] });
  assert.deepEqual(chain.asked, []);
});

test("list: the profile name is a row with no list, when the chain says this account holds it", async () => {
  const held = listWorld();
  held.setProfile({ status: "found", label: "me-myself" });
  held.chain.holders.set("me-myself", ACCOUNT);
  assert.deepEqual(await ownNames(held.deps), { status: "ok", rows: [{ label: "me-myself", ensName: "me-myself.woco.eth", role: "profile" }] });

  const theirs = listWorld();
  theirs.setProfile({ status: "found", label: "me-myself" });
  theirs.chain.holders.set("me-myself", OTHER);
  assert.deepEqual(await ownNames(theirs.deps), { status: "ok", rows: [] });
});

test("list: the profile name and the list go in ONE chain read", async () => {
  const { feed, chain, deps, setProfile } = listWorld();
  feed.versions.push(list({ label: "mine" }, { label: "me-myself" }));
  setProfile({ status: "found", label: "me-myself" });
  await ownNames(deps);
  assert.deepEqual(chain.asked, [["mine", "me-myself"]]);
});

test("list: under the Kernel stack the rows are the server's; a failed answer is unknown", async () => {
  const { deps } = listWorld();
  deps.safe = false;
  deps.server = async () => ({ ok: true, data: { names: [{ label: "old", ensName: "old.woco.eth", role: "url", contentHash: "ab".repeat(32) }, { label: "bare", ensName: "bare.woco.eth" }] } });
  assert.deepEqual(await ownNames(deps), {
    status: "ok",
    rows: [
      { label: "old", ensName: "old.woco.eth", role: "url", contentHash: "ab".repeat(32) },
      { label: "bare", ensName: "bare.woco.eth", role: "free" },
    ],
  });
  deps.server = async () => ({ ok: false, error: "down" });
  assert.deepEqual(await ownNames(deps), { status: "unknown" });
  deps.server = async () => { throw new Error("offline"); };
  assert.deepEqual(await ownNames(deps), { status: "unknown" });
});

test("list: a head jammed by a race is read past, by the rule a save builds on", async () => {
  const { feed, chain, deps } = listWorld();
  feed.versions.push(list({ label: "mine" }), list({ label: "mine" }, { label: "raced" }));
  feed.spent.set(1, "length");
  chain.holders.set("mine", ACCOUNT);
  chain.holders.set("raced", ACCOUNT);
  assert.deepEqual(await ownNames(deps), { status: "ok", rows: [{ label: "mine", ensName: "mine.woco.eth", role: "free" }] });
});

test("list: newest versions that read as lost are unknown AND stuck - the screen offers to start the list again", async () => {
  for (const [what, setUp] of UNCERTAIN) {
    const w = listWorld();
    w.feed.versions.push(list({ label: "spare" }), list({ label: "spare" }, { label: "confirmed" }));
    setUp(w.feed);
    assert.deepEqual(await ownNames(w.deps), { status: "unknown", stuck: true }, what);
  }
});

test("an older version the network could not read is 'try again', never stuck: no start-again offered, nothing written", async () => {
  const jammed = (f: FakeFeed) => {
    f.versions.push(list({ label: "mine" }), list({ label: "mine" }, { label: "raced" }));
    f.spent.set(1, "length");
    f.readAtDown = true;
  };
  const l = listWorld();
  jammed(l.feed);
  assert.deepEqual(await ownNames(l.deps), { status: "unknown" });

  const c = world();
  jammed(c.feed);
  const claimed = await claimName("punkpub", c.deps);
  assert.equal(claimed.ok, false);
  assert.doesNotMatch(claimed.error ?? "", /start your list again/);
  assert.deepEqual(c.minted, []);

  const a = world();
  jammed(a.feed);
  a.chain.holders.set("punkpub", ACCOUNT);
  const added = await addOwnName("punkpub", a.deps);
  assert.equal(added.ok === false && added.why, "not-saved");

  const r = world();
  jammed(r.feed);
  assert.equal((await restartOwnNames(r.deps)).status, "refused");
  assert.equal(r.feed.writes, 0);

  const copy = new FakeFeed();
  jammed(copy);
  await assert.rejects(namesListToCopy(copy, SIGNER.address, TOPIC), (e: Error) => e.message === NAMES_COPY_UNREAD);
});

// --- starting the list again ----------------------------------------------------------------------

/** Stuck at its head: version 2's page reads absent, so the newest list cannot be known. */
function stuckWorld() {
  const w = world();
  w.feed.versions.push(list({ label: "old-one" }), list({ label: "old-one" }, { label: "theirs" }, { label: "mine" }), list({ label: "lost-one" }));
  w.feed.spent.set(2, "missing-page");
  w.chain.holders.set("old-one", ACCOUNT);
  w.chain.holders.set("mine", ACCOUNT);
  w.chain.holders.set("theirs", OTHER);
  return w;
}

test("restart: a stuck list starts again with each name an older version lists that the chain says is held - nothing minted", async () => {
  const { feed, chain, minted, deps } = stuckWorld();
  assert.deepEqual(await restartOwnNames(deps), { status: "restarted", kept: 2 });
  assert.deepEqual(feed.latest(), [{ label: "old-one" }, { label: "mine" }]);
  assert.deepEqual(chain.asked, [["old-one", "theirs", "mine"]]);
  assert.deepEqual(minted, []);
  assert.deepEqual(feed.outsideLock, []);
  // And saves work again.
  assert.equal((await claimName("punkpub", deps)).ok, true);
  assert.deepEqual(feed.latest().map((e) => e.label), ["old-one", "mine", "punkpub"]);
});

test("restart: a list that reads - absent, clean, or past a race - is never started again", async () => {
  const cases: Record<string, (f: FakeFeed) => void> = {
    absent: () => {},
    clean: (f) => f.versions.push(list({ label: "mine" })),
    "past a race": (f) => (f.versions.push(list({ label: "mine" }), list({ label: "raced" })), f.spent.set(1, "length")),
  };
  for (const [what, setUp] of Object.entries(cases)) {
    const { feed, deps } = world();
    setUp(feed);
    assert.deepEqual(await restartOwnNames(deps), { status: "reads" }, what);
    assert.equal(feed.attempts, 0, `${what}: not even a save begun`);
  }
});

test("restart: another device's save that lands first is kept - the list reads again, nothing written over it", async () => {
  const { feed, deps } = stuckWorld();
  const theirs = list({ label: "mine" }, { label: "from-the-other-device" });
  feed.race = theirs;
  assert.deepEqual(await restartOwnNames(deps), { status: "reads" });
  assert.equal(feed.writes, 0);
  assert.deepEqual(feed.versions.at(-1), theirs);
});

test("restart: an older version that could not answer, or would not, refuses it - nothing written (Fable 12-28, 1)", async () => {
  const cases: [string, (f: FakeFeed) => void, RegExp][] = [
    // Version 1 is the newest readable one, and lists "mine": stepping over it would drop that name.
    ["the newest readable version could not be read", (f) => f.readAtDownAt.add(1), /Couldn't save your names list/],
    ["no version in reach could answer", (f) => { f.readAtDown = true; }, /Couldn't save your names list/],
    ["a read that throws", (f) => { f.readAtThrows = true; }, /Couldn't save your names list/],
    ["a version in a format this build does not read", (f) => { f.versions[1] = { format: "woco.names.v2", names: [] }; }, /could not be read - nothing was changed/],
    ["a version whose manifest this code never writes", (f) => f.spent.set(1, "page-count"), /could not be read - nothing was changed/],
  ];
  for (const [what, setUp, words] of cases) {
    const { feed, chain, deps } = stuckWorld();
    setUp(feed);
    const res = await restartOwnNames(deps);
    assert.equal(res.status, "refused", what);
    assert.match(res.status === "refused" ? res.error : "", words, what);
    assert.equal(feed.attempts, 0, `${what}: no save begun`);
    assert.deepEqual(chain.asked, [], `${what}: nothing asked of the chain`);
  }
  // Gone versions ARE stepped over: absent, and spent by a race or a page that reads absent.
  for (const gone of ["absent", "length", "missing-page"] as const) {
    const { feed, deps } = stuckWorld();
    if (gone === "absent") feed.lost.add(0);
    else feed.spent.set(0, gone);
    assert.equal((await restartOwnNames(deps)).status, "restarted", gone);
    assert.deepEqual(feed.latest(), [{ label: "old-one" }, { label: "mine" }], gone);
  }
});

test("a manifest this code never writes is another build's list: not stuck, never offered to start again or written over", async () => {
  const setUp = (f: FakeFeed) => {
    f.versions.push(list({ label: "mine" }), list({ label: "mine" }, { label: "two" }));
    f.spent.set(1, "page-count");
  };
  const l = listWorld();
  setUp(l.feed);
  assert.deepEqual(await ownNames(l.deps), { status: "unknown" });

  const c = world();
  setUp(c.feed);
  const claimed = await claimName("punkpub", c.deps);
  assert.equal(claimed.ok ? "" : claimed.error, NAMES_LIST_UNREADABLE);
  assert.deepEqual(c.minted, []);

  const r = world();
  setUp(r.feed);
  assert.deepEqual(await restartOwnNames(r.deps), { status: "refused", error: NAMES_LIST_UNREADABLE });
  assert.equal(r.feed.attempts, 0);

  const copy = new FakeFeed();
  setUp(copy);
  await assert.rejects(namesListToCopy(copy, SIGNER.address, TOPIC), (e: Error) => e.message === NAMES_COPY_UNREAD);

  // Below a race-jammed head too.
  const below = listWorld();
  below.feed.versions.push(list({ label: "mine" }), list({ label: "mine" }), list({ label: "raced" }));
  below.feed.spent.set(1, "page-count");
  below.feed.spent.set(2, "length");
  assert.deepEqual(await ownNames(below.deps), { status: "unknown" });
});

test("restart: a chain that could not be read, a list in another format, or an unread head - nothing written", async () => {
  const down = stuckWorld();
  down.chain.down = true;
  const res = await restartOwnNames(down.deps);
  assert.equal(res.status, "refused");
  assert.match(res.status === "refused" ? res.error : "", /Couldn't check your names/);
  assert.equal(down.feed.writes, 0);

  const other = world();
  other.feed.versions.push({ format: "woco.names.v2" });
  assert.deepEqual(await restartOwnNames(other.deps), { status: "refused", error: NAMES_LIST_UNREADABLE });
  assert.equal(other.feed.writes, 0);

  const unread = world();
  unread.feed.down = true;
  assert.equal((await restartOwnNames(unread.deps)).status, "refused");
  assert.equal(unread.feed.writes, 0);
});

// --- the copy a passkey removal makes -------------------------------------------------------------

test("copy rule: a clean head moves AS READ (even a format this build cannot parse); a race jam moves the list it stands for", async () => {
  const newer = new FakeFeed();
  newer.versions.push({ format: "woco.names.v2", names: [] });
  assert.deepEqual(await namesListToCopy(newer, SIGNER.address, TOPIC), { status: "found", value: { format: "woco.names.v2", names: [] } });

  const jam = new FakeFeed();
  jam.versions.push(list({ label: "mine", gone: 5 }), list({ label: "raced" }));
  jam.spent.set(1, "length");
  assert.deepEqual(await namesListToCopy(jam, SIGNER.address, TOPIC), { status: "found", value: list({ label: "mine", gone: 5 }) });

  assert.deepEqual(await namesListToCopy(new FakeFeed(), SIGNER.address, TOPIC), { status: "absent" });
});

test("the stuck words send the person to Try again before starting the list again (Fable 12-28, 3)", () => {
  assert.match(NAMES_COPY_STUCK, /nothing was changed\. Try again[\s\S]*if it keeps happening, start your list again/);
});

test("copy rule: unread, inconclusive or stuck throws words for the person, so the removal stops", async () => {
  const cases: [string, (f: FakeFeed) => void, string][] = [
    ["unread", (f) => { f.down = true; }, NAMES_COPY_UNREAD],
    ["inconclusive", (f) => { f.dirty = true; }, NAMES_COPY_UNREAD],
    ["stuck", (f) => f.spent.set(1, "missing-page"), NAMES_COPY_STUCK],
    ["race jam over a lost version", (f) => (f.lost.add(0), f.spent.set(1, "length")), NAMES_COPY_STUCK],
  ];
  for (const [what, setUp, words] of cases) {
    const f = new FakeFeed();
    f.versions.push(list({ label: "mine" }), list({ label: "mine" }, { label: "two" }));
    setUp(f);
    await assert.rejects(namesListToCopy(f, SIGNER.address, TOPIC), (e: Error) => e.message === words, what);
  }
  const throwing = { readBase: async () => { throw new Error("offline"); }, readAt: async () => { throw new Error("offline"); } };
  await assert.rejects(namesListToCopy(throwing, SIGNER.address, TOPIC), (e: Error) => e.message === NAMES_COPY_UNREAD);
});

// --- the profile name alone (the member home) ------------------------------------------------------

test("profile name: under Safe the profile's label and ONE chain read of it, no list; another holder's is none", async () => {
  const w = listWorld();
  let reads = 0;
  w.deps.io = { readBase: async () => { reads++; throw new Error("no list read"); }, readAt: async () => { reads++; throw new Error("no list read"); } };
  w.setProfile({ status: "found", label: "me-myself" });
  w.chain.holders.set("me-myself", ACCOUNT);
  assert.deepEqual(await ownProfileName(w.deps), { status: "ok", label: "me-myself" });
  assert.deepEqual(w.chain.asked, [["me-myself"]]);
  assert.equal(reads, 0);
  w.chain.holders.set("me-myself", OTHER);
  assert.deepEqual(await ownProfileName(w.deps), { status: "ok", label: null });

  const none = listWorld();
  assert.deepEqual(await ownProfileName(none.deps), { status: "ok", label: null });
  assert.deepEqual(none.chain.asked, [], "no label, no chain read");
});

test("profile name: unknown when the profile, the chain, the signer or the account could not be read", async () => {
  const cases: Record<string, (w: ReturnType<typeof listWorld>) => void> = {
    "profile unread": (w) => w.setProfile({ status: "unknown" }),
    "chain unread": (w) => { w.setProfile({ status: "found", label: "me-myself" }); w.chain.down = true; },
    "no signer on this device": (w) => { w.deps.signerAddress = async () => null; },
    "signed out": (w) => { w.deps.account = async () => null; },
  };
  for (const [what, arrange] of Object.entries(cases)) {
    const w = listWorld();
    arrange(w);
    assert.deepEqual(await ownProfileName(w.deps), { status: "unknown" }, what);
  }
});

test("profile name: under the Kernel it is the server's row with the profile role", async () => {
  const { deps } = listWorld();
  deps.safe = false;
  deps.server = async () => ({ ok: true, data: { names: [{ label: "site", ensName: "site.woco.eth", role: "url" }, { label: "me", ensName: "me.woco.eth", role: "profile" }] } });
  assert.deepEqual(await ownProfileName(deps), { status: "ok", label: "me" });
  deps.server = async () => ({ ok: true, data: { names: [{ label: "site", ensName: "site.woco.eth", role: "url" }] } });
  assert.deepEqual(await ownProfileName(deps), { status: "ok", label: null }, "never the first name whatever its role");
  deps.server = async () => ({ ok: false, error: "down" });
  assert.deepEqual(await ownProfileName(deps), { status: "unknown" });
});

// --- one name's pointer (the picker's poll) --------------------------------------------------------

test("pointer: under Safe ONE chain read of that one name and no list; another holder's name points nowhere for us", async () => {
  const { chain, deps } = listWorld();
  let reads = 0;
  deps.io = { readBase: async () => { reads++; throw new Error("no list read"); }, readAt: async () => { reads++; throw new Error("no list read"); } };
  chain.holders.set("mine", ACCOUNT);
  chain.hashes.set("mine", "ab".repeat(32));
  assert.deepEqual(await ownNamePointer("Mine", deps), { status: "ok", contentHash: "ab".repeat(32) });
  assert.deepEqual(chain.asked, [["mine"]]);
  assert.equal(reads, 0);
  chain.holders.set("mine", OTHER);
  assert.deepEqual(await ownNamePointer("mine", deps), { status: "ok", contentHash: null });
  chain.down = true;
  assert.deepEqual(await ownNamePointer("mine", deps), { status: "unknown" });
  chain.down = false;
  deps.account = async () => null;
  assert.deepEqual(await ownNamePointer("mine", deps), { status: "unknown" });
});

test("pointer: under the Kernel it is the server's row; a failed answer is unknown", async () => {
  const { deps } = listWorld();
  deps.safe = false;
  deps.server = async () => ({ ok: true, data: { names: [{ label: "old", ensName: "old.woco.eth", contentHash: "cd".repeat(32) }] } });
  assert.deepEqual(await ownNamePointer("OLD", deps), { status: "ok", contentHash: "cd".repeat(32) });
  assert.deepEqual(await ownNamePointer("other", deps), { status: "ok", contentHash: null });
  deps.server = async () => ({ ok: false, error: "down" });
  assert.deepEqual(await ownNamePointer("old", deps), { status: "unknown" });
});
