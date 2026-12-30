/**
 * Has WoCo taken this down? Asked beside a page's own read, because that read comes from Swarm,
 * where nothing can be removed.
 *
 * True only when our server says so. No answer, an older server, or "can't tell just now" is false:
 * showing a page must never depend on our server being up.
 */

import type { ContentVerdict } from "@woco/shared";
import { get } from "../api/http.js";
import { cacheDel, cacheKey } from "../cache/cache.js";

const TIMEOUT_MS = 8_000;

export async function takenDown(kind: "event" | "site" | "account", id: string, apiUrl?: string): Promise<boolean> {
  try {
    const r = await get<{ verdict: ContentVerdict }>(`/api/verdict?${kind}=${encodeURIComponent(id)}`, apiUrl, { timeoutMs: TIMEOUT_MS });
    return r.data?.verdict === "removed";
  } catch {
    return false;
  }
}

/** Drops this device's copy, or the next visit would paint it before the answer arrives. */
export function forgetEvent(eventId: string): void {
  cacheDel(cacheKey.event(eventId));
}
