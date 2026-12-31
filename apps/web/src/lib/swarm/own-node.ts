/**
 * Reading from the visitor's own Bee node, for the whole app. A node serves a page under `/bzz/<address>/` and answers
 * `/bytes` and `/chunks` beside it, so a page opened there asks that node too: it works with nothing of ours running.
 *
 * Nobody waits for it. Both are asked at the same moment and the first that has the thing is the answer. A node gives
 * what it holds in 1-6 ms, what it must find in 0.5-1.9 s, and says "not found" after 3-4.5 s; our gateway
 * answers in 0.2 s either way (measured 2026-12-30). A page opened anywhere else makes the one request it always made.
 *
 * What a node returns is checked like anybody else's, so it can add an answer and never change one.
 */
import { ETHERNA_GATEWAY_URL, WOCO_GATEWAY_URL } from "@woco/shared";

/**
 * The node this page came from; null on a name, on a domain and on the two gateways every page already asks. It may be
 * somebody else's gateway: it served the page's own script, and is given no more trust than that.
 */
export function ownNodeUrl(location: Pick<Location, "origin" | "pathname"> | undefined = globalThis.location): string | null {
  if (!location || !/^https?:\/\//.test(location.origin ?? "") || !location.pathname.startsWith("/bzz/")) return null;
  return location.origin === WOCO_GATEWAY_URL || location.origin === ETHERNA_GATEWAY_URL ? null : location.origin;
}

/** What an answer says: the thing itself, that there is none, or nothing either way (down, busy, limited). */
export type Verdict = "found" | "none" | "unsure";

export interface EitherNodeOptions {
  /** `after`: ask the own node only once our gateway has failed. For sealed personal data, which a node would keep. */
  own?: "beside" | "after";
  /** Ends the own node's search too. */
  signal?: AbortSignal;
}

/**
 * `read` from our gateway and from the visitor's own node. Our "there is none" stands at once, as it always did; the own
 * node's proves nothing. When ours cannot say, the own node's find is waited for; without one, ours is the answer.
 */
export async function fromEitherNode<T>(
  read: (nodeUrl: string, signal?: AbortSignal) => Promise<T>,
  verdict: (answer: T) => Verdict,
  { own = "beside", signal }: EitherNodeOptions = {},
): Promise<T> {
  const ours = read(WOCO_GATEWAY_URL);
  const node = ownNodeUrl();
  if (!node) return ours;

  const unless = (no: boolean, answer: T): T => { if (no) throw new Error("no answer here"); return answer; };
  const stop = new AbortController();
  signal?.addEventListener("abort", () => stop.abort(), { once: true });
  let found = false;
  const settled = ours.then((a) => unless(verdict(a) === "unsure", a));
  const askNode = async (): Promise<T> => {
    const answer = unless(false, await read(node, stop.signal));
    found = verdict(answer) === "found";
    return unless(!found, answer);
  };
  // A search nobody needs any more would hold one of the few connections the page's own files load through.
  settled.then(() => { if (!found) stop.abort(); }, () => {});
  return Promise.any([settled, own === "after" ? settled.catch(askNode) : askNode()]).catch(() => ours);
}

const BY_ADDRESS = /^\/(?:bytes|chunks)\/[0-9a-f]{64}(?:\?|$)/i;

/**
 * `fetch` for anything read from our gateway by its Swarm address. Use it for every such read
 * (`test/one-swarm-reader.test.ts`); any other address goes straight to `fetch`.
 */
export function swarmFetch(input: RequestInfo | URL, init?: RequestInit, own?: EitherNodeOptions["own"]): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const path = url.startsWith(WOCO_GATEWAY_URL) ? url.slice(WOCO_GATEWAY_URL.length) : "";
  if (!BY_ADDRESS.test(path)) return fetch(input, init);
  return fromEitherNode(
    (nodeUrl, signal) => fetch(nodeUrl + path, signal ? { ...init, signal } : init),
    (r) => (r.ok ? "found" : r.status === 404 || r.status === 403 ? "none" : "unsure"),
    { own, signal: init?.signal ?? undefined },
  );
}

/** Each page's entry calls this once: the page's pictures come from the own node too. Nothing is loaded without one. */
export function startOwnNode(): void {
  const node = ownNodeUrl();
  if (node) void import("./own-node-pictures.js").then((m) => m.watchPictures(node), () => {});
}
