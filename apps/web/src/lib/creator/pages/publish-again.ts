/**
 * A website published again as its organiser last saved it for publishing, read from their own signed
 * settings and never from a design in progress: only what its events say is new. The steps;
 * refresh-live.ts has the wiring.
 */
import type { ApiResponse, Site, SiteEventCopies, SiteEventEntry, SiteEventsIndex } from "@woco/shared";
import type { readSiteEvents } from "../../api/site-events.js";
import { isStorageBusy } from "../../api/storage-busy.js";
import type { ContentFeedWriteBase } from "../../swarm/content-feed.js";
import type { Published } from "./refresh-run.js";

export interface SiteIO {
  /** The settings feed, read so that a save can follow it. */
  settings(): Promise<ContentFeedWriteBase<Site>>;
  list(): Promise<ApiResponse<SiteEventsIndex>>;
  said(site: Site, events: SiteEventEntry[]): ReturnType<typeof readSiteEvents>;
  /** Saves right after what `onto` read, and nowhere else; the version it took. */
  save(site: Site, onto: ContentFeedWriteBase<Site>): Promise<number>;
  /** `settingsVersion`: which settings `site` is. The server refuses it once others were saved. */
  deploy(site: Site, events: SiteEventCopies, settingsVersion: number): Promise<ApiResponse<unknown>>;
}

const SETTINGS_CHANGED_CODE = "SITE_SETTINGS_CHANGED";

export function refusal(res: ApiResponse<unknown>): Published {
  if (isStorageBusy(res) || res.code === SETTINGS_CHANGED_CODE) return "busy";
  // The server's words are for whoever looks into it: the organiser is told what to do (pages-words.ts).
  console.warn("[pages] refused:", res.status, res.code, res.error);
  return res.code ? { code: res.code } : {};
}

const sameNames = (a: Record<string, string> = {}, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(b).every(([id, name]) => a[id] === name);

export async function publishSiteAgain(siteId: string, io: SiteIO): Promise<Published> {
  for (let round = 0; ; round++) {
    const base = await io.settings();
    const { read } = base;
    // Not for certain the last one saved: an earlier design would go online.
    if (read.status !== "found" || !read.scanClean || read.value.siteId !== siteId) return {};
    const list = await io.list();
    // A published site has a list, also an empty one: none (`updatedAt` 0) is a read that missed it.
    if (!list.ok || !list.data?.updatedAt) return {};
    const said = await io.said(read.value, list.data.events);
    if (!said.ok || !said.data) return refusal(said);
    const { names: eventNames, copies } = said.data;
    let { value: site, version } = read;
    if (!sameNames(site.eventNames, eventNames)) {
      site = { ...site, eventNames, updatedAt: Date.now() };
      version = await io.save(site, base);
    }
    const res = await io.deploy(site, copies, version);
    if (res.ok) return null;
    // A newer design was saved on another device since these were read: that one, once.
    if (res.code !== SETTINGS_CHANGED_CODE || round > 0) return refusal(res);
  }
}
