/**
 * Publishing a site the browser built (#1032 slice 3).
 *
 * The client renders its site and lays out a collection that LINKS the shared
 * runtime release (`@woco/shared/site/collection`), then sends the six objects it
 * built. This server builds the same collection from the same inputs and the
 * release it holds, and stores the client's objects only when they are identical,
 * byte for byte: nothing reaches the site origin that the server did not render
 * itself. Admission is a rebuild, not a parse, so there is no manifest parser
 * here for a client to argue with. Since slice 4 it is the only way a site is
 * published: the server holds no copy of the runtime.
 */

import {
  buildEventPageCollection,
  buildSiteCollection,
  sameSiteObjects,
  SITE_EVENT_FILES_MAX_BYTES,
  SITE_FILES_MAX_BYTES,
  SITE_HTML_MAX_BYTES,
  type SiteCollection,
  type SiteRenderUrls,
} from "@woco/shared/site/collection";
import { mantarayNodeAddress, resolveMantarayPath } from "@woco/shared/swarm/mantaray";
import { bytesTreeRoot } from "@woco/shared/swarm/bytes-tree";
import { SITE_EVENTS_MAX, SITE_PAGES_MAX, SITE_RUNTIME_INDEX_DOCUMENT } from "@woco/shared";
import type { EventPageConfig, EventPageHead, Site, SiteEventCopies, SiteRuntimeLine, SiteRuntimeRelease, SiteRuntimeRoot, SiteRuntimeStore } from "@woco/shared";
import type { Context } from "hono";
import { BEE_URL } from "../../config/swarm.js";
import { siteRuntimeReleases } from "./runtime-release.js";
import { ETHERNA_FETCH_BASE } from "../etherna/gateway.js";
import { ensureEthernaToken, getCachedEthernaToken } from "../etherna/auth.js";
import { readCapped } from "../http/read-capped.js";
import { postPlainBytes, saveLevel } from "../swarm/plain-bytes.js";
import { saveForEtherna } from "../swarm/bytes.js";
import { ethernaPaused } from "../etherna/breaker.js";
import type { BatchSelection } from "../etherna/batch-router.js";
import { expectedFeedManifestHash, feedManifestChildChunk, feedManifestRootChunk } from "@woco/shared/swarm/feed-manifest";
import { calculateCacAddress, encodeSpan } from "@woco/shared/swarm/soc";
import { bytesToHex } from "@noble/hashes/utils.js";

/** Everything a build needs from one store's copy of a release. */
export interface SiteRuntimeKit {
  version: number;
  /** Which runtime: websites ("site") or single-event pages ("eventPage"). */
  line: SiteRuntimeLine;
  store: SiteRuntimeStore;
  release: SiteRuntimeRoot;
  rootNode: Uint8Array;
  template: string;
}

const NODE_MAX_BYTES = 4096;
const TEMPLATE_MAX_BYTES = 64 * 1024;
const READ_TIMEOUT_MS = 20_000;
/** What a deploy body can make us decode: per page or event its HTML and leaf, and the nodes between them. */
export const CLIENT_COLLECTION_MAX_OBJECTS = 16 + 4 * (SITE_PAGES_MAX + SITE_EVENTS_MAX);
/** Everything a build may hold, and the small nodes that join it up. */
export const CLIENT_COLLECTION_MAX_BYTES = SITE_FILES_MAX_BYTES + SITE_EVENT_FILES_MAX_BYTES + SITE_HTML_MAX_BYTES;

export function storeForTarget(target: "etherna" | "wocoBee"): SiteRuntimeStore {
  return target === "etherna" ? "etherna" : "woco";
}

async function ethernaAuth(): Promise<Record<string, string>> {
  await ensureEthernaToken();
  const token = getCachedEthernaToken();
  if (!token) throw new Error("Etherna token unavailable");
  return { Authorization: `Bearer ${token}` };
}

async function readNode(url: string, headers: Record<string, string>, store: string): Promise<Uint8Array> {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`release node ${store} ${r.status}`);
  return readCapped(r, NODE_MAX_BYTES, "release manifest node");
}

/**
 * The live readers: manifest nodes from the store itself, the template bytes from our
 * bee. An Etherna node Etherna cannot serve is read from our bee (#912): Etherna's
 * chunks reach the network, and every node is checked against its address below, so
 * where the bytes came from does not matter - only that a deploy during an outage
 * still has its release.
 */
export const liveKitReads = {
  async node(store: SiteRuntimeStore, address: string): Promise<Uint8Array> {
    if (store !== "etherna") return readNode(`${BEE_URL}/bytes/${address}`, {}, store);
    // Etherna paused after a slow failure (breaker.ts): straight to our bee, not 20 s a node.
    if (ethernaPaused() !== null) return readNode(`${BEE_URL}/bytes/${address}`, {}, "etherna (our bee)");
    try {
      return await readNode(`${ETHERNA_FETCH_BASE}/bytes/${address}`, await ethernaAuth(), store);
    } catch (err) {
      console.warn(`[site-runtime] Etherna could not serve release node ${address.slice(0, 12)}…, reading it from our bee: ${(err as Error)?.message ?? err}`);
      return readNode(`${BEE_URL}/bytes/${address}`, {}, "etherna (our bee)");
    }
  },
  async template(wocoRoot: string, indexDocument: string): Promise<Uint8Array> {
    const r = await fetch(`${BEE_URL}/bzz/${wocoRoot}/${indexDocument}`, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (!r.ok) throw new Error(`release template ${r.status}`);
    return readCapped(r, TEMPLATE_MAX_BYTES, "release template");
  },
};

/**
 * One kit per store and release root, loaded once. The root node must hash to the
 * root the verified descriptor names, and the template must hash to the entry
 * `multi-site.html` resolves to under THAT store's root (each node on the way
 * checked against its address), so every byte of a kit is the signed release's.
 * The bytes come from our bee's copy for both stores: the same build. A template
 * a store erasure-coded would not match a plain `/bytes` hash and fails closed
 * (single-chunk today, ~400 B, so it does not arise).
 */
export function createSiteRuntimeKits(reads: typeof liveKitReads = liveKitReads) {
  const cache = new Map<string, Promise<SiteRuntimeKit>>();
  return {
    kit(release: SiteRuntimeRelease, line: SiteRuntimeLine, store: SiteRuntimeStore): Promise<SiteRuntimeKit> {
      const lineRelease = release.runtimes[line];
      const root = lineRelease.roots[store];
      if (!root) return Promise.reject(new Error(`release v${release.version} has no ${line} ${store} root`));
      const index = SITE_RUNTIME_INDEX_DOCUMENT[line];
      const key = `${line}:${store}:${root.root}`;
      let p = cache.get(key);
      if (!p) {
        p = (async () => {
          const [rootNode, templateBytes] = await Promise.all([reads.node(store, root.root), reads.template(lineRelease.roots.woco.root, index)]);
          if (mantarayNodeAddress(rootNode) !== root.root) throw new Error(`release ${line} ${store} root node does not match its address`);
          const entry = await resolveMantarayPath(rootNode, index, (a) => reads.node(store, a));
          if (bytesTreeRoot(templateBytes) !== entry) throw new Error(`release ${line} ${store} template does not match its root`);
          const template = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(templateBytes);
          return { version: release.version, line, store, release: root, rootNode, template };
        })();
        // A failed load is retried on the next publish, never cached.
        p.catch(() => cache.delete(key));
        cache.set(key, p);
      }
      return p;
    },
  };
}

export const siteRuntimeKits = createSiteRuntimeKits();

/**
 * GET .../runtime/kit/:store - what a browser needs to build a page of `line` on
 * the current release: the store's release root node and the template. Nothing
 * here is trusted by a deploy, which rebuilds from its own copy; the browser
 * checks the node against the descriptor's root itself. Public, a minute's cache.
 */
export async function serveRuntimeKit(c: Context, line: SiteRuntimeLine): Promise<Response> {
  const store = c.req.param("store");
  if (store !== "woco" && store !== "etherna") return c.json({ ok: false, error: "unknown store" }, 400);
  const release = siteRuntimeReleases.peek() ?? (await siteRuntimeReleases.get());
  if (!release) return c.json({ ok: false, error: "No site runtime release is available", code: "RUNTIME_RELEASE_UNAVAILABLE" }, 503);
  try {
    const kit = await siteRuntimeKits.kit(release, line, store);
    c.header("Cache-Control", "public, max-age=60");
    return c.json({
      ok: true,
      data: {
        version: kit.version,
        line,
        store,
        release: kit.release,
        rootNode: Buffer.from(kit.rootNode).toString("base64"),
        template: kit.template,
      },
    });
  } catch (e) {
    console.warn(`[runtime/kit] ${line} ${store}: ${e instanceof Error ? e.message : String(e)}`);
    return c.json({ ok: false, error: "The site runtime is unavailable right now", code: "RUNTIME_RELEASE_UNAVAILABLE" }, 503);
  }
}

/** The deploy body's `collection`, decoded and bounded. Null when malformed. */
export function decodeClientCollection(raw: unknown): { runtimeVersion: number; objects: Uint8Array[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as { runtimeVersion?: unknown; objects?: unknown };
  if (!Number.isSafeInteger(c.runtimeVersion) || (c.runtimeVersion as number) < 1) return null;
  if (!Array.isArray(c.objects) || c.objects.length === 0 || c.objects.length > CLIENT_COLLECTION_MAX_OBJECTS) return null;
  let total = 0;
  const objects: Uint8Array[] = [];
  for (const o of c.objects) {
    if (typeof o !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(o)) return null;
    total += Math.floor((o.length * 3) / 4);
    if (total > CLIENT_COLLECTION_MAX_BYTES) return null;
    objects.push(new Uint8Array(Buffer.from(o, "base64")));
  }
  return { runtimeVersion: c.runtimeVersion as number, objects };
}

export type CollectionVerdict =
  | { ok: true; collection: SiteCollection }
  | { ok: false; code: "RUNTIME_RELEASE_CHANGED" | "COLLECTION_MISMATCH"; error: string };

/**
 * The one admission rule for every page kind: the server's own `build` (from its
 * own inputs and kit) must equal the client's objects byte for byte, and only the
 * server's build is returned for storing.
 */
export function admitBuild(input: {
  kit: SiteRuntimeKit;
  received: { runtimeVersion: number; objects: Uint8Array[] };
  build: () => SiteCollection;
}): CollectionVerdict {
  if (input.received.runtimeVersion !== input.kit.version) {
    return { ok: false, code: "RUNTIME_RELEASE_CHANGED", error: `the site runtime is now v${input.kit.version}` };
  }
  let expected: SiteCollection;
  try {
    expected = input.build();
  } catch (e) {
    return { ok: false, code: "COLLECTION_MISMATCH", error: e instanceof Error ? e.message : "page could not be built" };
  }
  if (!sameSiteObjects(expected, input.received.objects)) {
    // Shown to the organiser as is. The usual cause is an app tab older than the
    // server's renderer, which a reload fixes (#55).
    return { ok: false, code: "COLLECTION_MISMATCH", error: "This page was built by an older version of the app - reload the page, then publish again." };
  }
  return { ok: true, collection: expected };
}

/** Rebuild the site from the server's own inputs; admit the client's objects only if identical. */
export function admitClientCollection(input: {
  kit: SiteRuntimeKit;
  site: Site;
  urls: SiteRenderUrls;
  received: { runtimeVersion: number; objects: Uint8Array[] };
  /** The browser says it stored each page at its own address; an older app does not. */
  pagePaths?: boolean;
  /** The same for `/events`. */
  eventPaths?: boolean;
  /** The events it built pages for, checked by the caller (site-event-copies.ts). */
  events?: SiteEventCopies;
}): CollectionVerdict {
  return admitBuild({
    kit: input.kit,
    received: input.received,
    build: () => buildSiteCollection({ pagePaths: input.pagePaths, eventPaths: input.eventPaths, events: input.events, site: input.site, urls: input.urls, template: input.kit.template, release: input.kit.release, releaseRootNode: input.kit.rootNode }),
  });
}

/**
 * Rebuild a single-event page from the server's own config, the browser's checked
 * head and the deploy's checked name (#1032 slice 5, canonical #70).
 */
export function admitClientEventPage(input: {
  kit: SiteRuntimeKit;
  config: EventPageConfig;
  head: EventPageHead;
  name?: string;
  received: { runtimeVersion: number; objects: Uint8Array[] };
}): CollectionVerdict {
  if (input.kit.line !== "eventPage") throw new Error("an event page is built on the eventPage line");
  return admitBuild({
    kit: input.kit,
    received: input.received,
    build: () =>
      buildEventPageCollection({
        config: input.config,
        head: input.head,
        name: input.name,
        template: input.kit.template,
        release: input.kit.release,
        releaseRootNode: input.kit.rootNode,
      }),
  });
}

/** Where one deploy stores its parts: each must land at the address the server computed. */
export interface DeployStore {
  put(data: Uint8Array, address: string): Promise<"etherna" | "woco">;
}

/**
 * One deploy's store. Each part goes with `/bytes` at the level `saveLevel` gives a
 * part whose address is already computed: 1 for a part of one chunk (the same
 * address, plus two replicas), 0 for a larger one (parity would change its address:
 * an index document past 4,096 bytes). The store must answer the address we computed. Six
 * one-chunk parts took 2.3 s at level 0 and 2.5 s at level 1 on Etherna (2026-11-21).
 * Not deferred on Etherna: bee's default returns once the node
 * holds the chunks and pushes them in the background, so every other reader waits -
 * measured 2026-09-21 on 5 MB collections, 326 s deferred vs 171 s without until the
 * page opened from our bee (#613).
 *
 * On Etherna through the one bytes save layer (`saveForEtherna`, #912 slice 2b): with
 * the rail on, a part Etherna cannot take is stamped on WoCo and moved back to
 * `failover.parent`'s batch. Once one part has gone to WoCo the rest go straight
 * there - the breaker ignores a fast failure, so a 503 would otherwise cost every
 * part two tries. Parts already on Etherna stay there: each is content-addressed, so
 * a reader cannot tell which batch stamped it.
 */
export function deployStore(selection: BatchSelection, failover?: { parent?: string }): DeployStore {
  let detoured = false;
  return {
    async put(data, address) {
      if (selection.target !== "etherna") {
        const reference = await postPlainBytes("wocoBee", selection.batchId, data, { level: saveLevel(data.length, true), timeoutMs: READ_TIMEOUT_MS * 3, deferred: false });
        if (reference !== address) throw new Error(`site object stored at ${reference.slice(0, 12)}, expected ${address.slice(0, 12)}`);
        return "woco";
      }
      const { landed } = await saveForEtherna(data, selection, {
        failover,
        expected: address,
        deferred: false,
        // The deploy offers its root once (a root's offer serves what it links).
        offer: false,
        // With the rail off, what a deploy always gave Etherna: one try, the page waits on it
        // (with it on, the save layer's short failover try applies).
        ethernaBudget: { attempts: 1, timeoutMs: READ_TIMEOUT_MS * 3 },
        skipEtherna: detoured,
      });
      if (landed === "woco") detoured = true;
      return landed;
    },
  };
}

const PARTS_AT_ONCE = 4;

/** Whose parts these are, and where they are meant to go. */
export interface DeployOf {
  /** `site:<id>` or `event:<id>`. */
  page: string;
  batchId: string;
  target: BatchSelection["target"];
}

/**
 * The parts each page was last published with, by address, and the batch that holds them all. An
 * event's change leaves most of a website's files as they are, and those are not sent again: a site
 * with 124 events is some 500 parts, and one event's change a handful. In memory only: after a
 * restart, or on another batch, the next publish sends everything.
 */
const lastParts = new Map<string, { batchId: string; addresses: Set<string> }>();
const LAST_PARTS_MAX = 100;

/**
 * Store a deploy's objects, root last, so the root never exists before what it points
 * at. Resolves to the bytes stored and where the root landed: only a root on Etherna
 * is offered now; one on WoCo is offered when the sweep moves it back.
 */
export async function uploadSiteObjects(
  store: DeployStore,
  collection: SiteCollection,
  of?: DeployOf,
): Promise<{ bytes: number; rootLanded: "etherna" | "woco" }> {
  let bytes = 0;
  const last = of && lastParts.get(of.page);
  const have = last?.batchId === of?.batchId ? last?.addresses : undefined;
  const all = collection.objects.slice(0, -1);
  const parts = all.filter((o) => !have?.has(o.address));
  const root = collection.objects.at(-1)!;
  /** One stamped on WoCo in an outage is not on the page's own batch: then nothing is remembered. */
  let onItsBatch = true;
  const put = async (o: { data: Uint8Array; address: string }) => {
    const landed = await store.put(o.data, o.address);
    if (of && landed !== storeForTarget(of.target)) onItsBatch = false;
    bytes += o.data.length;
    return landed;
  };
  let next = 0;
  const putNext = async () => { await put(parts[next++]!); };
  // The first alone: it is what finds Etherna down, so the rest go straight to WoCo.
  if (parts.length) await putNext();
  // Then a few at a time: one by one, a ten-page site would wait several seconds more.
  let failed = false;
  const workers = Array.from({ length: PARTS_AT_ONCE }, async () => {
    while (!failed && next < parts.length) await putNext().catch((e: unknown) => { failed = true; throw e; });
  });
  // Every upload has ended before a failure is answered, so a retry never runs beside them.
  const refused = (await Promise.allSettled(workers)).find((r) => r.status === "rejected");
  if (refused) throw refused.reason;
  const rootLanded = await put(root);
  if (of) {
    lastParts.delete(of.page); // and back in as the latest
    if (onItsBatch) lastParts.set(of.page, { batchId: of.batchId, addresses: new Set(all.map((o) => o.address)) });
    if (lastParts.size > LAST_PARTS_MAX) lastParts.delete(lastParts.keys().next().value!);
  }
  return { bytes, rootLanded };
}

/**
 * Store the manifest of `ownerHex`'s feed at `topicHex` ourselves, built as bee builds
 * it (`@woco/shared/swarm/feed-manifest`, equal to every manifest Etherna made in
 * production), instead of asking Etherna's `POST /feeds` - which an outage refuses.
 * The "/" child first (a name's lookup reads it; never left to a stranger's stamp),
 * then the root. Resolves to the manifest's address.
 */
export async function storeFeedManifest(store: DeployStore, ownerHex: string, topicHex: string): Promise<string> {
  const owner = ownerHex.toLowerCase().replace(/^0x/, "");
  const child = feedManifestChildChunk().subarray(8);
  await store.put(child, bytesToHex(calculateCacAddress(encodeSpan(child.length), child)));
  const root = feedManifestRootChunk(owner, topicHex.toLowerCase()).subarray(8);
  const address = expectedFeedManifestHash(owner, topicHex.toLowerCase());
  await store.put(root, address);
  return address;
}

/** The pointer update's body: the root chunk, span then node (`SiteCollection.rootNode`, ≤ 4096). */
export function collectionRootChunk(collection: SiteCollection): Uint8Array {
  const span = encodeSpan(collection.rootNode.length);
  const chunk = new Uint8Array(span.length + collection.rootNode.length);
  chunk.set(span);
  chunk.set(collection.rootNode, span.length);
  return chunk;
}
