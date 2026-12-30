import { ETHERNA_GATEWAY_URL, WOCO_GATEWAY_URL } from "@woco/shared";

/**
 * The visitor's own Bee node, when that is where this page was opened: a node serves a page under
 * `/bzz/<address>/` and answers `/bytes` and `/chunks` beside it. Null on a name, on a domain and
 * on the two gateways every page already asks.
 *
 * What it returns is checked like anybody else's, so it can add an answer and never change one. A
 * node that has not found something yet says "not found" like one that never will: its misses prove nothing.
 */
export function ownNodeUrl(location: Pick<Location, "origin" | "pathname"> | undefined = globalThis.location): string | null {
  if (!location || !/^https?:\/\//.test(location.origin ?? "") || !location.pathname.startsWith("/bzz/")) return null;
  return location.origin === WOCO_GATEWAY_URL || location.origin === ETHERNA_GATEWAY_URL ? null : location.origin;
}
