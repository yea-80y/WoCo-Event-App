/**
 * One account's pages published again (refresh-run.ts) by nobody's press of a button: only with a
 * session and a key already open on this device, never asking for either, one publish at a time, and
 * not once the account has changed or its passkeys are being changed. refresh-live.ts has the wiring.
 */
import type { ApiResponse, PageBehind, PagesBehind } from "@woco/shared";
import { NotAuthenticatedError } from "../../api/not-authenticated.js";
import type { ContentFeedSigner } from "../../swarm/content-feed.js";
import { withPublishLock } from "./publish-lock.js";
import { refreshPages, type Published, type RefreshIO, type Tries } from "./refresh-run.js";

export interface Account {
  signedIn(): boolean;
  /** Its session is open, it may organise, and no passkey is being taken off it: that publishes its pages itself. */
  mayAsk(): boolean;
  /** The key its pages are signed with, if it is open on this device. */
  signer(): Promise<ContentFeedSigner | null>;
  behind(): Promise<ApiResponse<PagesBehind>>;
  publish(page: PageBehind, signer: ContentFeedSigner): Promise<Published>;
  /** What is signed with this key is refused from the moment `alive` says no; the answer ends that. */
  bind(owner: string, alive: () => boolean): () => void;
}

export async function refreshAccount(
  account: Account,
  { say, wait }: Pick<RefreshIO, "say" | "wait">,
  tried: Tries,
  lock: typeof withPublishLock = withPublishLock,
): Promise<void> {
  await refreshPages({
    wait,
    say: (status) => void (account.signedIn() && say(status)),
    async ask() {
      if (!account.mayAsk()) return "stop";
      const res = await account.behind().catch((e: unknown) => (e instanceof NotAuthenticatedError ? ("stop" as const) : null));
      if (!account.mayAsk()) return "stop";
      if (res === null || res === "stop") return res;
      if (res.ok) return res.data ?? null;
      const status = res.status ?? 500;
      return status < 500 && status !== 429 ? "stop" : null;
    },
    publish: (page) =>
      lock<Published>(async () => {
        const signer = await account.signer();
        if (!signer || !account.mayAsk()) return "locked";
        const unbind = account.bind(signer.address, account.signedIn);
        try {
          return await account.publish(page, signer);
        } finally {
          unbind();
        }
      }, { taken: "busy" }).catch((e: unknown): Published => {
        console.warn(`[pages] ${page.kind} ${page.id} not published again:`, e);
        return {};
      }),
  }, tried);
}
