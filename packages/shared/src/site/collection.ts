/**
 * A published site as a Swarm collection that LINKS the shared runtime release
 * instead of carrying a copy (#1032 slice 3). The site's root is the release's
 * root with two files of its own: the rendered `multi-site.html` and its
 * `manifest.json`. Everything else (`assets/`, `icons/`, `logo.png`, the index
 * document metadata) is the release's own fork record, copied byte for byte, so a
 * site stores six small objects instead of ~9 MB.
 *
 * The browser builds this to publish, and the server builds it again from the
 * same inputs and admits the upload only when the two are identical: a client
 * can never put bytes on the site origin that the server did not render itself.
 * Imported by path (`@woco/shared/site/collection`), so the app loads it only
 * when an organiser publishes.
 */

import { bytesTreeChunks } from "../swarm/bytes-tree.js";
import {
  encodeMantarayFork,
  encodeMantarayNode,
  layOutMantarayPaths,
  mantarayNodeAddress,
  parseMantarayNode,
  MANTARAY_TYPE_EDGE,
  MANTARAY_TYPE_METADATA,
  MANTARAY_TYPE_PATH_SEPARATOR,
  MANTARAY_TYPE_VALUE,
  type MantarayPath,
} from "../swarm/mantaray.js";
import { isEthernaGatewayUrl, isWocoGatewayUrl, WOCO_GATEWAY_URL } from "../swarm/feed-routes.js";
import { isSiteRuntimeFileType, SITE_RUNTIME_INDEX_DOCUMENT, type SiteRuntimeRoot, type SiteRuntimeStore } from "./runtime-release.js";
import { renderSiteHtml, siteConfigJs, sitePwaManifest } from "./render.js";
import { EVENT_FILES_MARK, EVENT_PATHS_MARK, PAGE_PATHS_MARK, SITE_EVENT_LISTS_MAX, SITE_HTML_MAX_BYTES } from "./page-paths.js";
import { renderPageHtml, sitePages, SITE_CONFIG_FILE } from "./page-html.js";
import { renderEventFileHtml } from "./event-file.js";
import { eventAddresses } from "./event-paths.js";
import { siteNavHtml } from "./page-words.js";
import { cardAbout, eventsShown, isEventList, SITE_EVENTS_FILE } from "./events-grid.js";
import { cardsOf, type SiteEventCopies } from "./site-events.js";
import { eventPagePwaManifest, renderEventPageHtml, type EventPageConfig, type EventPageHead } from "./event-page.js";
import type { Site } from "./types.js";

export const SITE_INDEX_DOCUMENT = SITE_RUNTIME_INDEX_DOCUMENT.site;
/** Both per-site files start with "m", so they hang off one "m" edge, as bee lays them out. */
const SITE_FILES_EDGE = "m";
const HTML_TYPE = "text/html; charset=utf-8";
const JSON_TYPE = "application/json";
export { SITE_HTML_MAX_BYTES };
/** A site's own files together: its menu is in every page, so 100 pages could each repeat a huge one. */
export const SITE_FILES_MAX_BYTES = 3 * SITE_HTML_MAX_BYTES;
/** Its events' files together, beside those. One is about 10 KB, and 60 KB with the longest description. */
export const SITE_EVENT_FILES_MAX_BYTES = 6 * SITE_HTML_MAX_BYTES;

/** One stored object, written with `/bytes` and addressed by its plain (redundancy 0) tree root. */
export interface SiteCollectionObject {
  address: string;
  data: Uint8Array;
}

export interface SiteCollection {
  /** The site's manifest root, 64 hex. */
  root: string;
  /** Root node bytes (≤ 4096): what a client-owned pointer feed update carries. */
  rootNode: Uint8Array;
  /** Every new object, the root node last. The rest is linked from the release. */
  objects: SiteCollectionObject[];
}

/** The URLs a site is rendered with: origins only, exactly as the server forwards them. */
export interface SiteRenderUrls {
  apiUrl: string;
  gatewayUrl: string;
  wocoAppUrl: string;
  /** Set for sites stored on Etherna: event images still load from WoCo's bee. */
  contentGatewayUrl?: string;
}

/**
 * Which store a deploy to `gatewayUrl` lands on: the server's batch router sends
 * Etherna's gateway to Etherna and everything else to our bee (batch-router.ts).
 */
export function siteStoreForGateway(gatewayUrl: string): SiteRuntimeStore {
  return isEthernaGatewayUrl(gatewayUrl) && !isWocoGatewayUrl(gatewayUrl) ? "etherna" : "woco";
}

/**
 * The URLs a client renders with: each as its origin (the server forwards parsed
 * origins, deploy-config.ts), and Etherna-stored sites still load event images
 * from WoCo's bee.
 */
export function siteRenderUrls(input: { apiUrl: string; gatewayUrl: string; wocoAppUrl: string }): SiteRenderUrls {
  const gatewayUrl = new URL(input.gatewayUrl).origin;
  return {
    apiUrl: new URL(input.apiUrl).origin,
    gatewayUrl,
    wocoAppUrl: new URL(input.wocoAppUrl).origin,
    ...(siteStoreForGateway(gatewayUrl) === "etherna" ? { contentGatewayUrl: WOCO_GATEWAY_URL } : {}),
  };
}

/** The `window.SITE_CONFIG` object a deploy injects. Key order is part of the bytes. */
export function siteDeployConfig(site: Site, urls: SiteRenderUrls): Record<string, unknown> {
  const config: Record<string, unknown> = { site, gatewayUrl: urls.gatewayUrl, apiUrl: urls.apiUrl, wocoAppUrl: urls.wocoAppUrl };
  if (urls.contentGatewayUrl) config.contentGatewayUrl = urls.contentGatewayUrl;
  return config;
}

/**
 * The release forks a page keeps, checked against the descriptor: every listed
 * edge and file must be in the root exactly as described, plus the root's "/"
 * (index document) record naming `indexDocument`. Anything else in the release
 * root is dropped. `ownFiles` are the names the page writes itself: no kept
 * record may start with the same byte, or the page's own fork would collide.
 */
export function releaseForks(release: SiteRuntimeRoot, rootNode: Uint8Array, indexDocument: string, ownFiles: readonly string[]): Uint8Array[] {
  if (mantarayNodeAddress(rootNode) !== release.root) throw new Error("site runtime: root node does not match its address");
  if (release.indexDocument !== indexDocument) throw new Error("site runtime: unexpected index document");
  const forks = new Map(parseMantarayNode(rootNode).forks.map((f) => [f.prefix, f]));
  const kept: Uint8Array[] = [];

  const slash = forks.get("/");
  if (
    !slash ||
    slash.type !== (MANTARAY_TYPE_VALUE | MANTARAY_TYPE_METADATA) ||
    slash.metadata?.["website-index-document"] !== indexDocument ||
    slash.metadata?.["website-error-document"] !== indexDocument ||
    Object.keys(slash.metadata).length !== 2
  ) {
    throw new Error("site runtime: root has no index document record");
  }
  kept.push(slash.record);

  for (const [prefix, address] of Object.entries(release.edges)) {
    const f = forks.get(prefix);
    if (!f || f.ref !== address || f.type !== (MANTARAY_TYPE_EDGE | MANTARAY_TYPE_PATH_SEPARATOR)) {
      throw new Error(`site runtime: edge ${prefix} is not in the root as described`);
    }
    kept.push(f.record);
  }
  for (const [name, file] of Object.entries(release.files)) {
    const f = forks.get(name);
    const type = f?.metadata?.["Content-Type"];
    if (
      !f ||
      f.type !== (MANTARAY_TYPE_VALUE | MANTARAY_TYPE_METADATA) ||
      type !== file.contentType ||
      !isSiteRuntimeFileType(type) ||
      f.metadata?.Filename !== name ||
      Object.keys(f.metadata!).length !== 2
    ) {
      throw new Error(`site runtime: file ${name} is not in the root as described`);
    }
    kept.push(f.record);
  }
  const own = new Set(ownFiles.map((n) => n.charCodeAt(0)));
  for (const rec of kept) {
    if (own.has(rec[2]!)) throw new Error("site runtime: a shared path collides with the page's own files");
  }
  return kept;
}

function storedObject(data: Uint8Array): SiteCollectionObject {
  return { address: bytesTreeChunks(data).at(-1)!.address, data };
}

/**
 * Build a site's collection. `release` and `releaseRootNode` are the store's
 * release root (our bee and Etherna encode the same build differently);
 * `template` is the release's `multi-site.html`. Throws on any mismatch rather
 * than building something the server would refuse.
 */
export function buildSiteCollection(input: {
  site: Site;
  urls: SiteRenderUrls;
  template: string;
  release: SiteRuntimeRoot;
  releaseRootNode: Uint8Array;
  /** Store each page at its own address, when the release can open one (page-paths.ts). */
  pagePaths?: boolean;
  /** The same for `/events`, which older apps and releases keep as a `#/` page. */
  eventPaths?: boolean;
  /** The site's events: its lists say them, and each has a file, when the release can draw one. */
  events?: SiteEventCopies;
}): SiteCollection {
  if (input.pagePaths && input.template.includes(PAGE_PATHS_MARK)) return buildSiteWithPages(input);
  const kept = releaseForks(input.release, input.releaseRootNode, SITE_INDEX_DOCUMENT, [SITE_INDEX_DOCUMENT, "manifest.json"]);
  const enc = new TextEncoder();
  const html = enc.encode(
    renderSiteHtml({ template: input.template, config: siteDeployConfig(input.site, input.urls), site: input.site, gatewayUrl: input.urls.gatewayUrl }),
  );
  if (html.length > SITE_HTML_MAX_BYTES) throw new Error("site is too large to publish");
  const manifest = enc.encode(JSON.stringify(sitePwaManifest(input.site)));

  const htmlObj = storedObject(html);
  const manifestObj = storedObject(manifest);
  const htmlLeaf = storedObject(encodeMantarayNode(htmlObj.address, []));
  const manifestLeaf = storedObject(encodeMantarayNode(manifestObj.address, []));
  const valueType = MANTARAY_TYPE_VALUE | MANTARAY_TYPE_METADATA;
  const filesNode = storedObject(
    encodeMantarayNode(null, [
      encodeMantarayFork({ type: valueType, prefix: "anifest.json", ref: manifestLeaf.address, metadata: { "Content-Type": JSON_TYPE, Filename: "manifest.json" } }),
      encodeMantarayFork({ type: valueType, prefix: "ulti-site.html", ref: htmlLeaf.address, metadata: { "Content-Type": HTML_TYPE, Filename: SITE_INDEX_DOCUMENT } }),
    ]),
  );
  const rootNode = encodeMantarayNode(null, [...kept, encodeMantarayFork({ type: MANTARAY_TYPE_EDGE, prefix: SITE_FILES_EDGE, ref: filesNode.address })]);
  if (rootNode.length > 4096) throw new Error("site runtime: root node does not fit one chunk");
  const root = storedObject(rootNode);
  return { root: root.address, rootNode, objects: [htmlObj, manifestObj, htmlLeaf, manifestLeaf, filesNode, root] };
}

/**
 * The same site with a file per page. The home page carries the config inline, as before; the
 * others share one config file, so a page costs its own words and head and not a copy of the
 * whole site. The release's directories and files are linked by the addresses its root names.
 */
function buildSiteWithPages(input: Parameters<typeof buildSiteCollection>[0]): SiteCollection {
  const { site, urls, template, release } = input;
  const [slash] = releaseForks(release, input.releaseRootNode, SITE_INDEX_DOCUMENT, []);
  const shared = parseMantarayNode(input.releaseRootNode).forks;
  const enc = new TextEncoder();
  const config = siteDeployConfig(site, urls);
  const files: [name: string, type: string, data: Uint8Array][] = [];
  const eventPaths = input.eventPaths === true && template.includes(EVENT_PATHS_MARK);
  const copies = eventPaths && template.includes(EVENT_FILES_MARK) ? input.events : undefined;
  const cards = copies ? cardsOf(copies) : [];
  let total = 0;
  const add = (name: string, type: string, body: string) => {
    const data = enc.encode(body);
    total += data.length;
    if (data.length > SITE_HTML_MAX_BYTES || total > SITE_FILES_MAX_BYTES) throw new Error("site is too large to publish");
    files.push([name, type, data]);
  };
  // The whole site first: one too large is refused before any page of it is rendered.
  add(SITE_CONFIG_FILE, "text/javascript; charset=utf-8", siteConfigJs(config));
  add("manifest.json", JSON_TYPE, JSON.stringify(sitePwaManifest(site)));
  const when = new Map(copies?.events.map((e) => [e.eventId, e.head.event.when]));
  const events = copies && { at: copies.at, cards: cards.map((c) => ({ ...c, when: when.get(c.eventId)! })) };
  if (copies) {
    const lists = (site.pages ?? []).reduce((n, p) => n + (p?.sections ?? []).filter(isEventList).length, 0);
    if (lists > SITE_EVENT_LISTS_MAX) throw new Error("site has too many lists of events to publish");
    const featured = new Set<string>();
    const shown = eventsShown(site, cards, copies.at, featured);
    const about = new Map(copies.events.map((e) => [e.eventId, featured.has(e.eventId) ? cardAbout(e.head.event.description) : undefined]));
    add(SITE_EVENTS_FILE, JSON_TYPE, JSON.stringify(cards.filter((c) => shown.has(c.eventId)).map((c) => ({ ...c, about: about.get(c.eventId) }))));
  }
  for (const { path, page } of sitePages(site, eventPaths)) {
    add(path || SITE_INDEX_DOCUMENT, HTML_TYPE, renderPageHtml({ template, config, site, gatewayUrl: urls.gatewayUrl, path, page, eventPaths, events }));
  }
  files.push(...eventFiles(input, copies));

  const objects = new Map<string, SiteCollectionObject>(); // two pages alike are one object
  const keep = (data: Uint8Array): string => {
    const o = storedObject(data);
    objects.set(o.address, o);
    return o.address;
  };
  const paths: MantarayPath[] = files.map(([name, type, data]) => {
    const entry = keep(data);
    return { path: name, type: MANTARAY_TYPE_VALUE | MANTARAY_TYPE_METADATA, entry, node: keep(encodeMantarayNode(entry, [])), metadata: { "Content-Type": type, Filename: name } };
  });
  for (const prefix of [...Object.keys(release.edges), ...Object.keys(release.files)]) {
    const f = shared.find((x) => x.prefix === prefix)!; // releaseForks checked it is there, as described
    paths.push({ path: prefix, type: f.type, node: f.ref, ...(f.metadata ? { metadata: f.metadata } : {}) });
  }
  const rootNode = encodeMantarayNode(null, [slash!, ...layOutMantarayPaths(paths, keep)]);
  if (rootNode.length > 4096) throw new Error("site runtime: root node does not fit one chunk");
  const root = storedObject(rootNode);
  objects.delete(root.address);
  return { root: root.address, rootNode, objects: [...objects.values(), root] };
}

/**
 * A file for each event with an address, the latest first. One that does not fit any more has
 * none: its address still opens it, drawn by script from the home page as before event files.
 */
function eventFiles({ site, urls, template }: Parameters<typeof buildSiteCollection>[0], copies: SiteEventCopies | undefined): [string, string, Uint8Array][] {
  const out: [string, string, Uint8Array][] = [];
  const eventAt = eventAddresses(site.eventNames);
  const nav = siteNavHtml(site);
  let left = SITE_EVENT_FILES_MAX_BYTES;
  const latestFirst = [...(copies?.events ?? [])].sort((a, b) => Date.parse(b.head.event.startDate) - Date.parse(a.head.event.startDate));
  for (const event of latestFirst) {
    const path = eventAt.get(event.eventId);
    if (!path) continue;
    const html = renderEventFileHtml({ template, site, gatewayUrl: urls.gatewayUrl, contentGatewayUrl: urls.contentGatewayUrl ?? urls.gatewayUrl, path, event, nav });
    const data = new TextEncoder().encode(html);
    if (data.length > SITE_HTML_MAX_BYTES || data.length > left) continue;
    left -= data.length;
    out.push([path, HTML_TYPE, data]);
  }
  return out;
}

/**
 * Build a single-event page's collection (#1032 slice 5) on the release's
 * `eventPage` line: the release's shared forks plus the page's own `manifest.json`
 * and `site.html`, which start with different bytes and so sit on the root as two
 * forks with their full names, as bee lays them out. Five objects. `name` is the
 * WoCo name the page is published under (its canonical, #70), when it has one.
 */
export function buildEventPageCollection(input: {
  config: EventPageConfig;
  head: EventPageHead | null;
  name?: string;
  template: string;
  release: SiteRuntimeRoot;
  releaseRootNode: Uint8Array;
}): SiteCollection {
  const index = SITE_RUNTIME_INDEX_DOCUMENT.eventPage;
  const kept = releaseForks(input.release, input.releaseRootNode, index, [index, "manifest.json"]);
  const enc = new TextEncoder();
  const html = enc.encode(renderEventPageHtml({ template: input.template, config: input.config, head: input.head, name: input.name }));
  if (html.length > SITE_HTML_MAX_BYTES) throw new Error("page is too large to publish");
  const manifest = enc.encode(JSON.stringify(eventPagePwaManifest(input.head)));

  const htmlObj = storedObject(html);
  const manifestObj = storedObject(manifest);
  const htmlLeaf = storedObject(encodeMantarayNode(htmlObj.address, []));
  const manifestLeaf = storedObject(encodeMantarayNode(manifestObj.address, []));
  const valueType = MANTARAY_TYPE_VALUE | MANTARAY_TYPE_METADATA;
  const rootNode = encodeMantarayNode(null, [
    ...kept,
    encodeMantarayFork({ type: valueType, prefix: "manifest.json", ref: manifestLeaf.address, metadata: { "Content-Type": JSON_TYPE, Filename: "manifest.json" } }),
    encodeMantarayFork({ type: valueType, prefix: index, ref: htmlLeaf.address, metadata: { "Content-Type": HTML_TYPE, Filename: index } }),
  ]);
  if (rootNode.length > 4096) throw new Error("site runtime: root node does not fit one chunk");
  const root = storedObject(rootNode);
  return { root: root.address, rootNode, objects: [htmlObj, manifestObj, htmlLeaf, manifestLeaf, root] };
}

/** True when `received` is exactly `expected.objects`: same count, order and bytes. */
export function sameSiteObjects(expected: SiteCollection, received: Uint8Array[]): boolean {
  if (received.length !== expected.objects.length) return false;
  return expected.objects.every((o, i) => {
    const r = received[i]!;
    return r.length === o.data.length && r.every((b, j) => b === o.data[j]);
  });
}
