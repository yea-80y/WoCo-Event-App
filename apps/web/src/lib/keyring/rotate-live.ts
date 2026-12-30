/**
 * The real steps `rotate.ts` sequences when a passkey is removed (#186). Lazy: loaded
 * on the tap, never with a page.
 *
 * The account's own events and site configs are read straight from Swarm under the
 * signer this device holds (only the lists of ids come from the platform indexes), so
 * what is re-signed is exactly what the organiser signed.
 *
 * Everything outside this device goes through {@link RotationIO}: `liveRotationIO` loads the
 * real modules on first use, and a test passes fakes, so these steps run under node (Fable
 * sign-off 12-07 S2: source pins did not catch R1).
 */
import { ETHERNA_GATEWAY_URL, FEATURES, SUB_ENS_DEPLOYMENTS, eventPageFeedTopic, multisiteFeedTopic } from "@woco/shared";
import type { ApiResponse, EventFeed, Site, SiteEventCopies, SiteEventEntry } from "@woco/shared";
import { buildEnv } from "../build-env.js";
import { bindWritesTo, holdWritesBy } from "../swarm/write-hold.js";
import { keepCarriedHold, takeCarriedHold } from "./carried-hold.js";
import type { ContentFeedSigner } from "../swarm/content-feed.js";
import type { AccountChain } from "../auth/account-chain.js";
import type { DeployEventPageResult, DeploySiteResult } from "../api/sites.js";
import type { SocialDeps } from "../auth/upgrade-to-passkey.js";
import type { PasskeyKeys } from "./members.js";
import {
  RemovalStoppedError,
  type AfterContext,
  type CopyUnit,
  type FinishPlan,
  type FinishProgress,
  type NamedEvent,
  type NewKeys,
  type PendingRotation,
  type RotationKeyMove,
  type RotationProgress,
  type RotationSteps,
} from "./rotate.js";
import type { OrganiserKeyMove } from "../auth/co-owner-calls.js";
import type { SafeAccountKeyMove } from "../auth/safe-account.js";
import type { NamesListCopy } from "../sub-ens/names-list.js";

/**
 * A removal on a Safe account (5b4b): the account's own chain on Base for its anchor and owners, ledger v3's
 * account key in the flip (every event at once, so nothing is left for the "organiser" step to find), and the
 * server's read of the removal before any device record goes (rule 14).
 */
export interface SafeRotationHost {
  readAnchor(): Promise<string | null | "error">;
  readCoOwners(): Promise<string[] | "error">;
  /** The new generation's account key: null only when no ledger is pinned. */
  accountKeyMove(newOrganiserKey: string): SafeAccountKeyMove | null;
  /** True once the server reports a read at or past `minBlock` without any of `gone`; false when it never did. */
  serverSaw(minBlock: number, gone: readonly string[]): Promise<boolean>;
  /** The account's passkeys from a read at or above `minBlock`, lower case; "error" when unread (or every RPC behind). */
  listedAt(minBlock: number): Promise<string[] | "error">;
  /** Each of `going`'s device record now: its grant's nonce, null for none, keyed lower case. "error" when unread. */
  grantNonces(going: readonly string[]): Promise<Record<string, string | null> | "error">;
  /** Ledger v3's account key from a read at or above `minBlock`, lower case; null for none; "error" when unread. */
  accountKeyAt(minBlock: number): Promise<string | null | "error">;
}

/** What the auth store lends a removal: its state, and the steps only it can take. */
export interface RotationHost {
  parent: string;
  self: PasskeyKeys;
  seed: string;
  chain: AccountChain | null;
  /**
   * The signer and secrets a removal to generation `nextGen` moves from: `nextGen - 1` and every one before it.
   * Never "current": a removal resumed after this device adopted its ring holds the new generation as current,
   * and read under it, the steps found only what they had already moved (Fable 12-07 F1). Throws when this
   * device never held that generation.
   */
  leaving(nextGen: number): { signer: ContentFeedSigner; secrets: string[] };
  /** The flip: `going` off the list and the anchor onto `ring`, in one op - with `move`, the events' key too. */
  flip(going: string[], ring: { prev: string | null; next: string }, move: RotationKeyMove | null): Promise<{ confirmed: boolean; block?: number }>;
  /** Under Safe: the wait for Base's safe head to hold the flip (5b4b-1b). */
  confirmFlip?: RotationSteps["confirmFlip"];
  /** Under Safe: whether an error `flip` threw leaves its op able to have landed (`safeFlipMayHaveLanded`). */
  flipMayHaveLanded?(e: unknown): boolean;
  /** Under Safe; absent = the Kernel's readers and per-event moves. */
  safe?: SafeRotationHost;
  /** Events onto the account's organiser key, in one op of their own. */
  moveOrganiserKey(move: OrganiserKeyMove): Promise<void>;
  adopt(chain: AccountChain): Promise<void>;
  signTypedDataAsHolder(typed: unknown): Promise<string>;
  /** `bind` (Safe): the record it was planned against - a record written since is left alone, and that is done. */
  removeRecord(key: string, bind?: { grantNonce: string | null }): Promise<void>;
  /** Still this account, signed in here (Fable 12-07 F4): false = send and save nothing more. */
  alive(): boolean;
  progress(p: RotationProgress): void;
  finishProgress(p: FinishProgress): void;
}

/** Which feeds of the account: where each is stamped, and the node its reads ask. */
export type OwnFeedFamily = "event" | "site" | "profile" | "notice" | "names";

export type OwnFeedRead<T> = { status: "found"; value: T; scanClean: boolean } | { status: "absent" } | { status: "unavailable" };

/** Everything the steps read and write outside this device. */
export interface RotationIO {
  apiUrl: string;
  appUrl: string;
  /** Where the account's websites, their settings and pointer feeds are stored. */
  siteGateway: string;
  /** The event ids the platform's creator index lists for `parent`; null when unread. */
  eventIds(parent: string): Promise<string[] | null>;
  /** The account's websites from its directory; null when unread. */
  sites(): Promise<{ siteId: string; siteFeedSigner?: string | null }[] | null>;
  readFeed<T>(signer: string, topic: string, family: OwnFeedFamily, opts: { thorough: boolean }): Promise<OwnFeedRead<T>>;
  /** The account's names list under `signer`, as a removal carries it (`namesListToCopy`): throws, with words, when it must not pass. */
  namesToCopy(signer: string, topic: string): Promise<NamesListCopy>;
  /** Paced: a removal can pass the relay's budget of a minute. `knownVersion`: written there with no probe. */
  writeFeed(args: { signerPrivKey: string; topic: string; data: unknown; family: Exclude<OwnFeedFamily, "event">; knownVersion?: number }): Promise<void>;
  /** An event feed under the next generation's signer and order key; paced. */
  writeEvent(feed: EventFeed, signer: ContentFeedSigner, orderKeyRef: string, knownVersion: number | undefined): Promise<void>;
  /** The event's seated ticket types' states, to the new signer; nothing for an event with none. */
  copySeats(feed: EventFeed, oldSigner: string, newSignerPrivKey: string, fresh: boolean): Promise<void>;
  holdWrites(owner: string): () => void;
  /** Writes signed by `owner` refused at send time once `alive()` is false (F4, `write-hold.ts`). */
  bindWrites(owner: string, alive: () => boolean): () => void;
  siteEvents(siteId: string): Promise<SiteEventEntry[] | null>;
  readSiteEvents(site: Site, events: SiteEventEntry[]): Promise<ApiResponse<{ copies: SiteEventCopies }>>;
  publishSitePointer(site: Site, events: SiteEventEntry[], signer: string, gatewayUrl: string): Promise<{ ok: boolean; code?: string; error?: string }>;
  deploySite(
    siteId: string,
    opts: { apiUrl: string; gatewayUrl: string; wocoAppUrl: string; site: Site; events: SiteEventCopies; parentAddress: string; paced: true },
    signer: ContentFeedSigner,
  ): Promise<ApiResponse<DeploySiteResult>>;
  deployEventPage(
    eventId: string,
    opts: { apiUrl: string; gatewayUrl: string; subEnsLabel: string; paced: true },
    signer: ContentFeedSigner,
  ): Promise<ApiResponse<DeployEventPageResult> & { feedSigned: boolean }>;
  /** A passkey holder may point this name at a website with no tap (`pointerBlockedReason` is null). */
  mayPointSilently(label: string): Promise<boolean>;
  pointName(label: string, target: string, expected: { owner: string; topic: string }, sign: (typed: unknown) => Promise<string>): Promise<unknown>;
  refreshKeyring(): Promise<{ ok: boolean; data?: { ref: string; gen: number } | null; error?: string }>;
  /** `ref` names the flip's ring, or one built on it. */
  ringBuiltOn(ref: string | null, flip: { prev: string | null; next: string; gen: number }): Promise<boolean>;
  /** The account's ledger2 events not on `key` (`organiserKeysDue`); null with no ledger in this build. */
  organiserKeysDue(parent: string, key: string, opts: { strict: boolean; extraIds: string[] }): Promise<{ ledger: string; ids: string[] } | null>;
  marketingList(): Promise<{ sealedList?: unknown } | null>;
  uploadMarketingList(sealed: unknown, emails: string[]): Promise<void>;
  moveReceipts(fromSecrets: string[], toSecret: string): Promise<void>;
  /** Likes and follows; its writes are paced. */
  social(): Promise<SocialDeps>;
}

const BYTES32 = /^0x[0-9a-f]{64}$/;

function bytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function hex(b: Uint8Array): string {
  let s = "0x";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

const unique = <T>(xs: readonly T[]) => [...new Set(xs)];

export function liveRotationSteps(h: RotationHost, io: RotationIO = liveRotationIO()): RotationSteps {
  const parent = h.parent.toLowerCase();
  const self = h.self.address.toLowerCase();
  // Before the flip a removal always moves to this device's generation + 1 (rotate.ts); after it, to the pending
  // removal's own generation, which each after-step is given.
  const leavingNow = () => h.leaving((h.chain?.gen ?? 0) + 1);
  // Nothing more is sent once another account (or none) is signed in here: its session would sign it (F4).
  const guard = () => {
    if (!h.alive()) throw new RemovalStoppedError();
  };

  /**
   * Point a WoCo name at a deploy this removal just made - signed by the HOLDER with no
   * tap, so only when every value is pinned to what this device knows (#186): the name is
   * the one in the organiser's OWN signed copy (never the server's reply), the deploy's
   * feed is the organiser's and this device signed its update under the new key, and the
   * target is the feed manifest worked out HERE for the new signer and the topic this
   * device derives (`pointNameAtFeed`) - not fetched, since a fresh feed's manifest can
   * take minutes to reach our gateway. Anything else is not signed: the name keeps
   * pointing where it did, and the done screen says to point it again.
   */
  async function repoint(
    ownLabel: string | undefined,
    deploy: { feedManifestHash?: string; subEns?: unknown },
    signedUnderNewKey: boolean,
    expected: { owner: string; topic: string },
  ): Promise<void> {
    const p = deploy.subEns as { status?: string; label?: string; target?: string } | undefined;
    if (p?.status !== "awaiting_signature") return;
    const ok =
      !!ownLabel &&
      p.label === ownLabel &&
      signedUnderNewKey &&
      typeof deploy.feedManifestHash === "string" &&
      /^[0-9a-f]{64}$/.test(deploy.feedManifestHash) &&
      p.target === deploy.feedManifestHash &&
      (await io.mayPointSilently(ownLabel));
    if (!ok) throw new Error(`the name ${ownLabel ?? p.label ?? "(unknown)"} was not re-pointed: the deploy did not match what this device signed`);
    guard();
    await io.pointName(ownLabel!, p.target!, expected, (typed) => h.signTypedDataAsHolder(typed));
  }

  /**
   * The account's own feed, read straight from Swarm under `signer` - not through the
   * server, so what is re-signed is exactly what the organiser signed. Thorough: "absent"
   * here decides what is copied, and an unreadable feed stops the removal before anything
   * changes (a skipped event would be unreadable after the flip). Only the lists of ids
   * come from the platform indexes.
   */
  async function readOwn<T>(signer: string, topic: string, family: "event" | "site"): Promise<T | null> {
    const res = await io.readFeed<T>(signer, topic, family, { thorough: true });
    // A found version from an inconclusive scan may not be the newest: copying it
    // could move an older version, so it stops the removal like an unreadable one.
    if (res.status === "unavailable" || (res.status === "found" && !res.scanClean)) {
      throw new Error("Couldn't read all of your events and websites - nothing was changed. Try again.");
    }
    return res.status === "found" ? res.value : null;
  }

  // The old signer's events, as the copy read them: the flip's key move needs their ids seconds later. Filled by
  // the copy's units; complete once the copy is (the key move runs after it).
  const eventsRead = new Map<string, EventFeed[]>();

  /**
   * The account's ledger2 events not yet on `key`, in the order they should move. Found
   * from the CHAIN - registrations naming this account, by a sponsor or by itself
   * (`ledger2-scan`) - never from the platform's index (Fable consult 2026-11-01); with
   * `ownFeedSigners`, the ids the copy step already read from the account's own feeds
   * are added, at no cost and with no failure of their own. Null with no ledger here.
   * Polarity (`strict`): `organiserKeysDue`. Strict, the after-step stays pending, is
   * retried at every open and is reported unfinished until a complete scan says nothing
   * is due.
   */
  async function organiserKeyDue(
    key: string,
    opts: { ownFeedSigners: string[]; strict: boolean },
  ): Promise<{ ledger: string; ids: string[] } | null> {
    const extraIds: string[] = [];
    // The chain is the source; the feeds only add to it.
    for (const signer of opts.ownFeedSigners) {
      for (const feed of eventsRead.get(signer.toLowerCase()) ?? []) {
        for (const s of feed.series ?? []) {
          const id = s.onChainEventId?.toLowerCase();
          if (id && BYTES32.test(id)) extraIds.push(id);
        }
      }
    }
    // The chain read last, so the fewest events can be registered between it and the flip.
    return io.organiserKeysDue(parent, key, { strict: opts.strict, extraIds });
  }

  /** The account's events under `signer`, one at a time - only for a removal that kept no plan (finishPlan). */
  async function ownEvents(signer: string): Promise<EventFeed[]> {
    const { eventContentTopic } = await import("@woco/shared/swarm/soc");
    const ids = await io.eventIds(parent);
    if (!ids) throw new Error("Couldn't read your events - nothing was changed. Try again.");
    const out: EventFeed[] = [];
    for (const id of unique(ids)) {
      const feed = await readOwn<EventFeed>(signer, eventContentTopic(id), "event");
      // Absent under this signer: platform-signed or another account's - not moved.
      if (!feed || feed.eventId !== id || feed.deleted) continue;
      out.push(feed);
    }
    return out;
  }

  // Every website the directory lists with a signer: whose it is under which key is read from Swarm, never from
  // the entry's signer - the entry is written fire-and-forget and can stay behind a removal, and a site filtered
  // out on it would keep its settings under keys the account has left (Fable 12-07 F1).
  async function ownSites(): Promise<string[]> {
    const res = await io.sites();
    if (!res) throw new Error("Couldn't read your websites - nothing was changed. Try again.");
    return unique(res.filter((s) => !!s.siteFeedSigner).map((s) => s.siteId));
  }

  /** The site's settings under `signer`; null when a complete read finds none there (not saved under that key). */
  async function ownSiteConfig(siteId: string, signer: string): Promise<Site | null> {
    const { siteConfigTopic } = await import("@woco/shared/site/topics");
    const site = await readOwn<Site>(signer, siteConfigTopic(siteId), "site");
    if (!site) return null;
    if (site.siteId !== siteId) throw new Error("Couldn't read one of your websites - nothing was changed. Try again.");
    return site;
  }

  // The settings the copy wrote under the new signer, so a website moved in the same run is not read again.
  const copiedSites = new Map<string, Site>();

  const safe = h.safe;
  // Rule 14 under Safe: the device records go only once the server has read the removal. One answer per block and
  // set of keys: the records step reuses the server step's, a failure included (both are retried at the next open),
  // and a question about other keys - the lock-out's, which adds the owed ones to the flip's early question - is
  // asked again (Fable PR 3a sign-off S1). Asked only about the passkeys still off at or above the flip's block: one
  // added back since is on every later read, so the server would never be seen without it (Fable 5b4b-2 consult Q4).
  const serverSaw = new Map<string, Promise<void>>();
  function safeServerSaw(minBlock: number, going: readonly string[]): Promise<void> {
    if (!safe) return Promise.resolve();
    const asked = `${minBlock}:${[...new Set(going.map((g) => g.toLowerCase()))].sort().join(",")}`;
    let saw = serverSaw.get(asked);
    if (!saw) {
      saw = (async () => {
        const listed = await safe.listedAt(minBlock);
        if (listed === "error") throw new Error("the account's passkeys could not be read");
        const off = going.filter((g) => !listed.includes(g.toLowerCase()));
        if (off.length === 0) return;
        if (!(await safe.serverSaw(minBlock, off))) throw new Error("the server has not seen the removal yet");
      })();
      serverSaw.set(asked, saw);
    }
    return saw;
  }

  const readCoOwners: RotationSteps["readCoOwners"] = safe
    ? () => safe.readCoOwners()
    : async () => {
        const r = await (await import("../auth/kernel-account.js")).readCoOwners(parent);
        return r === "error" || r === null ? "error" : r;
      };

  return {
    parent,
    self,
    seed: h.seed,
    chain: h.chain,
    readAnchor: safe ? () => safe.readAnchor() : async () => (await import("../auth/kernel-account.js")).readRingAnchor(parent),
    readCoOwners,
    fetchRing: async (ref) => (await import("./ring-read.js")).fetchKeyRing(ref),
    selfMember: async () => (await import("./members.js")).memberOf(parent, h.self),
    newSecret: () => {
      const s = crypto.getRandomValues(new Uint8Array(32));
      try {
        return hex(s);
      } finally {
        s.fill(0);
      }
    },
    keysOf: async (secret) => {
      const [{ accountKeysOf }, { deriveOrganiserKey }] = await Promise.all([
        import("@woco/shared/keyring/account-secret"),
        import("@woco/shared/crypto/organiser-key"),
      ]);
      const k = accountKeysOf(bytes(secret));
      const organiser = deriveOrganiserKey(secret);
      try {
        return {
          secret,
          feedSigner: k.feedSigner,
          orderKeyRef: k.orderKeyRef,
          orderPublicKey: k.orderKey.publicKey,
          organiserKey: organiser.address,
        };
      } finally {
        organiser.privateKey.fill(0);
      }
    },
    loadPending: async () => {
      const { openPendingRotation } = await import("./pending-rotation.js");
      return (await openPendingRotation(self, parent, h.self.seedKek)) as PendingRotation | null;
    },
    savePending: async (p) => {
      const { storePendingRotation } = await import("./pending-rotation.js");
      await storePendingRotation(self, parent, p, h.self.seedKek);
    },
    clearPending: async () => {
      const { clearPendingRotation } = await import("./pending-rotation.js");
      await clearPendingRotation(self);
    },

    holdWrites: () => io.holdWrites(leavingNow().signer.address),
    // Safe only: the Kernel's flip has no proof of a never-landed op, so its hold ends with the run, as before.
    carriedHold: safe ? { take: () => takeCarriedHold(parent), keep: (release, at) => keepCarriedHold(parent, release, at) } : undefined,
    flipMayHaveLanded: safe && h.flipMayHaveLanded ? (e) => h.flipMayHaveLanded!(e) : undefined,
    bindWrites: (signer) => io.bindWrites(signer, () => h.alive()),
    alive: () => h.alive(),

    // One unit per event, website and profile feed, each a read under the old signer then a write under the new
    // one. `fresh` (S' made in this call): every write at version 0 - nothing can be under a signer that new, and a
    // probe past it is two searches for chunks that cannot exist. Otherwise each write probes (rotate.ts).
    copyUnits: async (keys, { fresh }) => {
      const [{ eventContentTopic, profileDataContentTopic, profileAvatarContentTopic }, { siteConfigTopic }, { organiserNoticeContentTopic }] =
        await Promise.all([
          import("@woco/shared/swarm/soc"),
          import("@woco/shared/site/topics"),
          import("@woco/shared/legal/organiser-notice"),
        ]);
      const known = fresh ? 0 : undefined;
      const old = leavingNow().signer.address;
      const [ids, sites] = await Promise.all([io.eventIds(parent), io.sites()]);
      if (!ids) throw new Error("Couldn't read your events - nothing was changed. Try again.");
      if (!sites) throw new Error("Couldn't read your websites - nothing was changed. Try again.");
      const feeds: EventFeed[] = [];
      eventsRead.set(old.toLowerCase(), feeds);
      const units: CopyUnit[] = [];

      for (const id of unique(ids)) {
        units.push({
          label: `event ${id}`,
          run: async () => {
            const feed = await readOwn<EventFeed>(old, eventContentTopic(id), "event");
            // Absent under this signer: platform-signed or another account's - not moved.
            if (!feed || feed.eventId !== id) return;
            // Deleted since an earlier attempt copied it: that copy is live under S', so the deletion moves too
            // (Fable 12-07 Q1). A fresh S' has no copy to cover.
            if (feed.deleted && fresh) return;
            const next = {
              ...feed,
              creatorFeedSigner: keys.feedSigner.address as typeof feed.creatorFeedSigner,
              ...(feed.encryptionKeyRef !== undefined ? { encryptionKeyRef: keys.orderKeyRef } : {}),
            };
            await io.writeEvent(next, keys.feedSigner, keys.orderKeyRef, known);
            if (feed.deleted) return;
            feeds.push(feed);
            // Seated ticket types' holds and confirmations move with the event (S6): left
            // behind, the new signer's would read as never written once the flip lands.
            await io.copySeats(feed, old, keys.feedSigner.privKey, fresh);
            return {
              event: true as const,
              ...(feed.subEnsLabel ? { page: { eventId: id, label: feed.subEnsLabel, ...(feed.gatewayUrl ? { gatewayUrl: feed.gatewayUrl } : {}) } } : {}),
            };
          },
        });
      }

      for (const siteId of unique(sites.filter((s) => !!s.siteFeedSigner).map((s) => s.siteId))) {
        units.push({
          label: `website ${siteId}`,
          run: async () => {
            const site = await ownSiteConfig(siteId, old);
            if (!site) {
              console.warn(`[keyring] website ${siteId}: none saved under the keys being left - not moved`);
              return;
            }
            const written = { ...site, updatedAt: Date.now() };
            await io.writeFeed({ signerPrivKey: keys.feedSigner.privKey, topic: siteConfigTopic(siteId), data: written, family: "site", knownVersion: known });
            copiedSites.set(siteId, written);
            return { site: siteId };
          },
        });
      }

      // Profile and avatar: lenient, as everywhere they are read.
      for (const topic of [profileDataContentTopic(parent), profileAvatarContentTopic(parent)]) {
        units.push({
          label: "profile",
          run: async () => {
            const r = await io.readFeed<unknown>(old, topic, "profile", { thorough: false });
            if (r.status === "found") await io.writeFeed({ signerPrivKey: keys.feedSigner.privKey, topic, data: r.value, family: "profile", knownVersion: known });
          },
        });
      }
      // The organiser's privacy notice moves with them: the server reads it under the
      // ring's signer from here on, and a notice left under the old one would read as
      // "not confirmed" (and the removed passkey could still rewrite that copy).
      units.push({
        label: "privacy notice",
        run: async () => {
          const topic = organiserNoticeContentTopic(parent);
          // THOROUGH, and "couldn't tell" stops the rotation: a lenient null here would
          // drop a confirmed notice, leaving the only copy with the removed passkey.
          const notice = await io.readFeed<unknown>(old, topic, "notice", { thorough: true });
          if (notice.status === "unavailable") throw new Error("Couldn't read your privacy notice to move it - try again.");
          if (notice.status === "found") await io.writeFeed({ signerPrivKey: keys.feedSigner.privKey, topic, data: notice.value, family: "notice", knownVersion: known });
        },
      });
      // The account's names list (Safe only: under the Kernel the server's scan is the list, and none is ever
      // written). After the flip it is the only record of which names are the account's (plan G1), so it moves
      // under the events' rule: anything uncertain stops the removal (Fable 12-15, Q3).
      if (safe) {
        const [{ namesRecordTopic }, { SUB_ENS_CHAIN_ID }] = await Promise.all([
          import("@woco/shared/sub-ens/names-record"),
          import("../sub-ens/rpc.js"),
        ]);
        const topic = namesRecordTopic(SUB_ENS_CHAIN_ID, SUB_ENS_DEPLOYMENTS[SUB_ENS_CHAIN_ID].registry, parent);
        units.push({
          label: "names list",
          run: async () => {
            const list = await io.namesToCopy(old, topic);
            if (list.status === "found") await io.writeFeed({ signerPrivKey: keys.feedSigner.privKey, topic, data: list.value, family: "names", knownVersion: known });
          },
        });
      }
      return units;
    },

    storeRing: async ({ gen, secret, prevRing, members }) => {
      const [{ buildKeyRing, NO_RING }, { storeKeyRing }, { accountKeysOf }] = await Promise.all([
        import("@woco/shared/keyring/ring"),
        import("./members.js"),
        import("@woco/shared/keyring/account-secret"),
      ]);
      const prior: (Uint8Array | null)[] = [bytes(h.seed)];
      for (let g = 1; g < gen; g++) {
        const s = h.chain?.secrets[g - 1] ?? "";
        prior.push(s ? bytes(s) : null);
      }
      const secretBytes = bytes(secret);
      try {
        const ring = await buildKeyRing({
          parent,
          gen,
          prev: prevRing ? `0x${prevRing}` : NO_RING,
          secret: secretBytes,
          prior: prior.slice(0, gen),
          members,
        });
        return await storeKeyRing(ring, accountKeysOf(secretBytes).orderKey.publicKey);
      } finally {
        secretBytes.fill(0);
        for (const p of prior) p?.fill(0);
      }
    },

    organiserKeyMove: async (keys) => {
      // Ledger v3: the account key, always when a ledger is pinned - nothing to find or list (Fable 5b4 Q3 a).
      if (safe) return safe.accountKeyMove(keys.organiserKey);
      const due = await organiserKeyDue(keys.organiserKey, { ownFeedSigners: [leavingNow().signer.address], strict: false });
      if (!due || due.ids.length === 0) return null;
      const { ORGANISER_KEY_IDS_WITH_FLIP } = await import("@woco/shared/ticket/ledger2");
      return { ledger: due.ledger, ids: due.ids.slice(0, ORGANISER_KEY_IDS_WITH_FLIP), key: keys.organiserKey };
    },

    flip: async (going, ring, move) => {
      const r = await h.flip(going, ring, move);
      // Only a read, so it starts at the receipt (Fable 5b4b-1 Q7): the records still wait for it and for the safe
      // head, and the removed passkey's sessions do not outlast the wait. The after steps reuse this answer when they
      // ask about the same keys; with keys owed they ask about those too, and that is a question of its own.
      // Not for "Finish removing" (nothing taken off here): its lock-out asks about the owed keys (PR 3 rule 1.6).
      if (safe && r.block && going.length > 0) void safeServerSaw(r.block, going).catch(() => {});
      return r;
    },
    confirmFlip: h.confirmFlip ? (f) => h.confirmFlip!(f) : undefined,
    listedAfterFlip: safe ? (minBlock) => safe.listedAt(minBlock) : undefined,
    grantNoncesOf: safe ? (going) => safe.grantNonces(going) : undefined,
    adopt: (chain) => h.adopt(chain),

    after: {
      server: async (_keys: NewKeys, ctx: AfterContext) => {
        await safeServerSaw(ctx.flipBlock, ctx.going);
        const res = await io.refreshKeyring();
        if (!res.ok) throw new Error(res.error ?? "refresh failed");
        // Told once it names the ring just set, or one built on it (a passkey given keys, a device that added
        // itself): the same generation's keys, or a later removal's. Else it is retried at the next open.
        const ref = res.data?.ref ?? null;
        const told = ref === ctx.ring || (await io.ringBuiltOn(ref, { prev: ctx.prevRing, next: ctx.ring, gen: ctx.gen }));
        if (!told) throw new Error("the server has not seen the new keys yet");
      },
      // The removed passkeys' device records, off the list first (#746 order) - the
      // flip already did that.
      records: async (_keys: NewKeys, { going, flipBlock, grantNonces }) => {
        await safeServerSaw(flipBlock, going);
        // Only those still off the account (a passkey added back since keeps its record) - under Safe from a read at or
        // above the flip's block, each revoke naming the record it was planned against.
        const { removeRecordsOffList } = await import("./rotate.js");
        const listed = safe ? () => safe.listedAt(flipBlock) : readCoOwners;
        return removeRecordsOffList(going, listed, (key) =>
          h.removeRecord(key, grantNonces ? { grantNonce: grantNonces[key.toLowerCase()] ?? null } : undefined),
        );
      },
      // What the flip could not carry: past one op's worth, registered between its read
      // and its landing, or missed by a chain read that failed then. Chain only, read
      // afresh each time, and never cleared on a partial read (`strict`).
      organiser: async (keys: NewKeys, run: AfterContext) => {
        // The flip set the account key: every event follows it, registered before or after. Nothing is moved from
        // here - but the step is done only once a read at or above the flip's block shows the NEW key there. Any
        // other key (the op landed, the key did not follow: `accountKeyIssue`) leaves events on a key the removed
        // passkey may derive, so "Passkey removed" is never said (Fable 12-07 sign-off, nit 6). Retried each open.
        if (safe) {
          const key = await safe.accountKeyAt(run.flipBlock);
          if (key === "error") throw new Error("the account's events key could not be read");
          if (key?.toLowerCase() !== keys.organiserKey.toLowerCase()) throw new Error("the account's events key is not the new one yet");
          return;
        }
        const due = await organiserKeyDue(keys.organiserKey, { ownFeedSigners: [], strict: true });
        if (!due) return;
        const { MAX_ORGANISER_KEY_IDS } = await import("@woco/shared/ticket/ledger2");
        for (let i = 0; i < due.ids.length; i += MAX_ORGANISER_KEY_IDS) {
          guard();
          await h.moveOrganiserKey({ ledger: due.ledger, ids: due.ids.slice(i, i + MAX_ORGANISER_KEY_IDS), key: keys.organiserKey });
        }
      },
      list: async (keys: NewKeys, run: AfterContext) => {
        const [{ listSealContext, sealBoxJsonCompressed }, { orderKeysOf, openJsonWithAnyKey }] = await Promise.all([
          import("@woco/shared/crypto/sealed-box"),
          import("./order-keys.js"),
        ]);
        const resp = await io.marketingList();
        // None, or on record but not found: nothing to re-seal, and a lost list must not block the removal.
        if (!resp?.sealedList) return;
        const ctx = listSealContext(parent);
        // The old generations' keys and the new one's: a list sealed since the flip (a buyer added in the background,
        // or this step's own upload before a run stopped) is sealed to the new key, and must not stop the step for
        // good (Fable sign-off 12-07 R1).
        const from = [...h.leaving(run.gen).secrets, keys.secret];
        const { secretKeys } = await orderKeysOf({ current: keys.secret, all: from });
        const payload = await openJsonWithAnyKey<{ version: 1; contacts: { email: string }[] }>(secretKeys, resp.sealedList, ctx);
        const sealed = await sealBoxJsonCompressed(keys.orderPublicKey, payload, ctx);
        // Signed by whoever is signed in here: never another account's list under this one's (F4).
        guard();
        await io.uploadMarketingList(sealed, payload.contacts.map((c) => c.email));
      },
      // Ticket receipts the account saved (spec-receipt-note 5.1): re-sealed under the new
      // generation at its own topics, so receipts saved from now on are out of the removed
      // passkey's reach. What it already opened, it keeps. Every generation this device
      // holds is read, so a receipts step an earlier removal left unfinished is carried too.
      receipts: async (keys: NewKeys, ctx: AfterContext) => {
        // Dark until receipts are switched on: none can exist before.
        if (!FEATURES.holdingReceiptsAllowed) return;
        guard();
        await io.moveReceipts(h.leaving(ctx.gen).secrets, keys.secret);
      },
      social: async (keys: NewKeys, ctx: AfterContext) => {
        const social = await io.social();
        const old = h.leaving(ctx.gen).signer.address;
        for (const kind of ["like", "follow"] as const) {
          const subjects = await social.readLive(old, kind);
          if (subjects === "unavailable") throw new Error(`${kind}s unreadable`);
          for (const subject of subjects) {
            // A statement under the new keys already stands (moved by an earlier run, or changed since the flip):
            // a like withdrawn after the flip is never brought back from the old keys (Fable sign-off 12-07 S1).
            const now = await social.readStatement(keys.feedSigner.address, kind, subject);
            if (now === "unavailable") throw new Error(`${kind}s unreadable`);
            if (now !== null) continue;
            guard();
            if (!(await social.write(keys.feedSigner, kind, subject, true))) throw new Error(`${kind} not moved`);
          }
        }
      },
    },

    // Only for a removal that kept no plan: today's discovery, websites from the directory and named events from
    // the account's events under the new signer.
    finishPlan: async (keys): Promise<FinishPlan> => {
      const sites = await ownSites();
      const pages: NamedEvent[] = (await ownEvents(keys.feedSigner.address))
        .filter((f) => !!f.subEnsLabel)
        .map((f) => ({ eventId: f.eventId, label: f.subEnsLabel!, ...(f.gatewayUrl ? { gatewayUrl: f.gatewayUrl } : {}) }));
      return { sites, pages };
    },

    // The settings are already under the new signer (the copy, before the flip): the pointer only, never a second
    // write of them; then a deploy, its feed update (signed in deploySite under the key it is given), the name.
    moveSite: async (keys, _ctx, siteId) => {
      // Our own copy under the new signer - nobody else can have written it. None: the copy before the flip found
      // none of ours under the old keys, or the site was saved there after the copy - and after the flip the
      // removed passkey can write under those keys, so it is not copied now either.
      const site = copiedSites.get(siteId) ?? (await ownSiteConfig(siteId, keys.feedSigner.address));
      if (!site) {
        console.warn(`[keyring] website ${siteId}: not copied before the flip - not moved`);
        return;
      }
      const events = await io.siteEvents(siteId);
      if (!events) throw new Error(`site ${siteId} events unreadable`);
      // The addresses its events have already: the settings, which are not written here, hold no others. One event that
      // cannot be read does not hold the site back on the feed the removed passkey can still sign: its page is back at
      // the next publish.
      const read = await io.readSiteEvents(site, events);
      if (!read.data) throw new Error(read.error ?? `site ${siteId} events not read`);
      guard();
      const pub = await io.publishSitePointer(site, events, keys.feedSigner.address, io.siteGateway);
      // A site from before ids proved their owner: refused before the server reads or writes anything, and nobody
      // can save it again - nothing to move, and it must not stop the sites after it.
      if (!pub.ok && pub.code === "SITE_ID_RETIRED") return;
      if (!pub.ok) throw new Error(pub.error ?? `site ${siteId} not republished`);
      guard();
      const dep = await io.deploySite(
        siteId,
        { apiUrl: io.apiUrl, gatewayUrl: io.siteGateway, wocoAppUrl: io.appUrl, site, events: read.data.copies, parentAddress: parent, paced: true },
        keys.feedSigner,
      );
      if (!dep.ok || !dep.data) throw new Error(dep.error ?? `site ${siteId} not redeployed`);
      await repoint(site.subEnsLabel, dep.data, !!dep.data.multisiteFeed, {
        owner: keys.feedSigner.address,
        topic: multisiteFeedTopic(siteId),
      });
    },

    movePage: async (keys, _ctx, page) => {
      guard();
      const dep = await io.deployEventPage(
        page.eventId,
        { apiUrl: io.apiUrl, gatewayUrl: page.gatewayUrl ?? io.siteGateway, subEnsLabel: page.label, paced: true },
        keys.feedSigner,
      );
      if (!dep.ok || !dep.data) throw new Error(dep.error ?? `page ${page.eventId} not redeployed`);
      await repoint(page.label, dep.data, dep.feedSigned && dep.data.feedOwner === "client", {
        owner: keys.feedSigner.address,
        topic: eventPageFeedTopic(page.eventId),
      });
    },

    progress: (p) => h.progress(p),
    finishProgress: (p) => h.finishProgress(p),
  };
}

/** The live wiring: each module loaded on its first use. */
export function liveRotationIO(): RotationIO {
  // Reads ask each family's node; a website's settings are WRITTEN on Etherna, where the builder keeps them.
  const routeOf = async (family: OwnFeedFamily, write = false) => {
    const { FEED_ROUTES, feedRouteFor } = await import("../swarm/gateways.js");
    if (family === "site" && write) return feedRouteFor(ETHERNA_GATEWAY_URL);
    return { event: FEED_ROUTES.event, site: FEED_ROUTES.site, profile: FEED_ROUTES.profile, notice: FEED_ROUTES.privacyNotice, names: FEED_ROUTES.names }[family];
  };
  return {
    apiUrl: buildEnv(() => import.meta.env.VITE_API_URL) ?? "http://localhost:3001",
    appUrl: buildEnv(() => import.meta.env.VITE_APP_URL) ?? "https://woco.eth.limo",
    siteGateway: ETHERNA_GATEWAY_URL,
    eventIds: async (parent) => {
      const { getEventsByCreatorResult } = await import("../api/events.js");
      const res = await getEventsByCreatorResult(parent);
      return res.ok ? (res.data ?? []).map((e) => e.eventId) : null;
    },
    sites: async () => {
      const { getCreatorSites } = await import("../api/sites.js");
      const res = await getCreatorSites();
      return res.ok ? (res.data ?? []) : null;
    },
    readFeed: async <T>(signer: string, topic: string, family: OwnFeedFamily, opts: { thorough: boolean }) => {
      const [{ readContentFeedResult }, route] = await Promise.all([import("../swarm/content-feed.js"), routeOf(family)]);
      const res = await readContentFeedResult<T>(signer, topic, { route, thorough: opts.thorough, ...(family === "notice" ? { skipLegacy: true } : {}) });
      if (res.status === "found") return { status: "found", value: res.value, scanClean: res.scanClean };
      return res.status === "absent" ? { status: "absent" } : { status: "unavailable" };
    },
    namesToCopy: async (signer, topic) => {
      const [{ namesListToCopy }, { liveNamesFeedIO }] = await Promise.all([import("../sub-ens/names-list.js"), import("../sub-ens/names-record-io.js")]);
      return namesListToCopy(liveNamesFeedIO, signer, topic);
    },
    writeFeed: async ({ signerPrivKey, topic, data, family, knownVersion }) => {
      const [{ writeContentFeed }, route] = await Promise.all([import("../swarm/content-feed.js"), routeOf(family, true)]);
      await writeContentFeed({ signerPrivKey, topic, data, route, paceWhenBusy: true, ...(knownVersion !== undefined ? { knownVersion } : {}) });
    },
    writeEvent: async (feed, signer, orderKeyRef, knownVersion) => {
      const { signEventFeedSoc } = await import("../api/events.js");
      await signEventFeedSoc(feed, signer, knownVersion, orderKeyRef, { paceWhenBusy: true });
    },
    copySeats: async (feed, oldSigner, newSignerPrivKey, fresh) => {
      const seats = await import("../creator/seating/seat-state.js");
      if (seats.seatedSeriesIds(feed).length === 0) return;
      await seats.copySeatStates(await seats.liveSeatStateIO(), feed, oldSigner, newSignerPrivKey, undefined, { fresh });
    },
    holdWrites: (owner) => holdWritesBy(owner),
    bindWrites: (owner, alive) => bindWritesTo(owner, alive),
    siteEvents: async (siteId) => {
      const { getSiteEvents } = await import("../api/sites.js");
      const res = await getSiteEvents(siteId);
      return res.ok ? (res.data?.events ?? []) : null;
    },
    publishSitePointer: async (site, events, signer, gatewayUrl) => {
      const { publishSitePointer } = await import("../api/sites.js");
      return publishSitePointer(site, events, signer, gatewayUrl);
    },
    readSiteEvents: async (site, events) => (await import("../api/site-events.js")).readSiteEvents(site, events),
    deploySite: async (siteId, opts, signer) => (await import("../api/sites.js")).deploySite(siteId, opts, signer),
    deployEventPage: async (eventId, opts, signer) => (await import("../api/sites.js")).deployEventPage(eventId, opts, signer),
    mayPointSilently: async (label) => (await import("../sub-ens/pointer-policy.js")).pointerBlockedReason("passkey", "site", "client", true, label) === null,
    pointName: async (label, target, expected, sign) => (await import("../sub-ens/pointer.js")).pointNameAtFeed(label, target, expected, sign),
    refreshKeyring: async () => (await import("../api/client.js")).authPost<{ ref: string; gen: number } | null>("/api/keyring/refresh", {}),
    ringBuiltOn: async (ref, flip) => {
      const [{ builtOnFlip, ringLinkReader }, { fetchKeyRing }] = await Promise.all([import("./ring-lineage.js"), import("./ring-read.js")]);
      return builtOnFlip(ringLinkReader(fetchKeyRing), ref, flip);
    },
    organiserKeysDue: async (parent, key, opts) => {
      const { ledgerWithEventKeys, organiserKeysDue } = await import("./organiser-event-scan.js");
      const deployment = await ledgerWithEventKeys();
      if (!deployment) return null;
      return organiserKeysDue(parent, key, deployment, opts);
    },
    marketingList: async () => (await import("../api/marketing.js")).getMarketingList(),
    uploadMarketingList: async (sealed, emails) => {
      const { uploadMarketingList } = await import("../api/marketing.js");
      await uploadMarketingList(sealed as Parameters<typeof uploadMarketingList>[0], emails);
    },
    moveReceipts: async (fromSecrets, toSecret) => {
      const [{ holdingGenKeysOf, moveHoldingCopies }, { liveHoldingFeedIO }] = await Promise.all([
        import("../holding/account-copy.js"),
        import("../holding/holding-io.js"),
      ]);
      const from = await Promise.all(fromSecrets.map((s) => holdingGenKeysOf(s)));
      await moveHoldingCopies(from, await holdingGenKeysOf(toSecret), liveHoldingFeedIO);
    },
    social: async () => {
      const [{ liveSocialDeps }, { writeStatement }] = await Promise.all([
        import("../auth/upgrade-to-passkey-live.js"),
        import("../social/social-core.js"),
      ]);
      const deps = await liveSocialDeps();
      return {
        ...deps,
        // Paced: a few hundred likes pass the relay's budget of a minute, while websites move beside them.
        write: async (signer, kind, subject, value) => (await writeStatement(signer, kind, subject, value, { paceWhenBusy: true })).ok,
      };
    },
  };
}
