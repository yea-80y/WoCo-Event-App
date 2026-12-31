/**
 * A website published again as its organiser last published it, read from their own signed settings
 * and never from a design in progress: only what its events say is new. The steps; refresh-live.ts
 * has the wiring.
 */
import type { ApiResponse, Site, SiteEventCopies, SiteEventEntry, SiteEventsIndex } from "@woco/shared";
import type { readSiteEvents } from "../../api/site-events.js";
import { DEPLOY_IN_PROGRESS_CODE } from "../../api/storage-busy.js";
import type { ContentFeedWriteBase } from "../../swarm/content-feed.js";
import type { Published } from "./refresh-run.js";

export interface SiteIO {
  /** The settings feed, read so that a save can follow it. */
  settings(): Promise<ContentFeedWriteBase<Site>>;
  list(): Promise<ApiResponse<SiteEventsIndex>>;
  said(site: Site, events: SiteEventEntry[]): ReturnType<typeof readSiteEvents>;
  /** Saves right after what `onto` read, and nowhere else; the version it took. */
  save(site: Site, onto: ContentFeedWriteBase<Site>): Promise<number>;
  deploy(site: Site, events: SiteEventCopies): Promise<ApiResponse<unknown>>;
}

/** A refusal in the server's own words is worth showing; a fault is not. */
export const refusal = (res: ApiResponse<unknown>): Published =>
  res.code === DEPLOY_IN_PROGRESS_CODE ? "busy" : (res.status ?? 500) < 500 && res.error ? { error: res.error } : {};

const sameNames = (a: Record<string, string> = {}, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(b).every(([id, name]) => a[id] === name);

export async function publishSiteAgain(siteId: string, io: SiteIO): Promise<Published> {
  let base = await io.settings();
  for (let round = 0; round < 3; round++) {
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
    const res = await io.deploy(site, copies);
    if (!res.ok) return refusal(res);
    // A newer design published from another device meanwhile is now behind this one: it goes out again.
    base = await io.settings();
    if (base.read.status !== "found" || base.read.version <= version) return null;
  }
  return "busy";
}
