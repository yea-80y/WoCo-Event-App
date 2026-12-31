/**
 * The live wiring of refresh-run.ts and publish-again.ts, loaded when there may be something to
 * publish. Nobody pressed a button for it, so it only uses a session and a feed key already open on
 * this device, never asks for either, and stops when the account changes or its passkeys do.
 */
import { siteConfigTopic, type PagesBehind, type Site, type SiteEventAnswer } from "@woco/shared";
import { authGet, authPost } from "../../api/client.js";
import { NotAuthenticatedError } from "../../api/not-authenticated.js";
import { readSiteEvents } from "../../api/site-events.js";
import { deployEventPage, deploySite, getSiteEvents } from "../../api/sites.js";
import { auth } from "../../auth/auth-store.svelte.js";
import { canOrganise } from "../../auth/organiser-account.js";
import { buildEnv } from "../../build-env.js";
import { postSignedSoc } from "../../swarm/client-soc.js";
import { readContentFeedWriteBase, type ContentFeedSigner } from "../../swarm/content-feed.js";
import { ETHERNA_GATEWAY_URL as gatewayUrl, FEED_ROUTES } from "../../swarm/gateways.js";
import { writeAtNextVersion } from "../../swarm/verified-write.js";
import { bindWritesTo } from "../../swarm/write-hold.js";
import { publishSiteAgain, refusal, type SiteIO } from "./publish-again.js";
import { withPublishLock } from "./publish-lock.js";
import { refreshPages, type PageRef, type Published, type RefreshIO } from "./refresh-run.js";

const QUIET = { establish: false };
const apiUrl = buildEnv(() => import.meta.env.VITE_API_URL) ?? "http://localhost:3001";
const wocoAppUrl = buildEnv(() => import.meta.env.VITE_APP_URL) ?? "https://woco.eth.limo";
const NOT_SAVED = "The website's settings could not be saved just now";

function siteIO(siteId: string, signer: ContentFeedSigner, parentAddress: string): SiteIO {
  const topic = siteConfigTopic(siteId);
  const route = FEED_ROUTES.site;
  return {
    settings: () => readContentFeedWriteBase<Site>(signer.address, topic, { route }),
    list: () => getSiteEvents(siteId),
    said: (site, events) =>
      readSiteEvents(site, events, (eventIds) =>
        authPost<{ at: number; answers: SiteEventAnswer[] }>("/api/sites/event-copies", { eventIds }, undefined, QUIET)),
    save: async (site, onto) => {
      const { written } = await writeAtNextVersion<Site, Site>({
        signerPrivKey: signer.privKey,
        ownerAddress: signer.address,
        topic,
        route,
        base: onto,
        build: (now) => {
          // Saved from another device since: the next try starts from that one.
          if (now !== onto.read) throw new Error(NOT_SAVED);
          return site;
        },
        inconclusive: NOT_SAVED,
        transport: (body) => postSignedSoc(body, QUIET),
      });
      return written.version;
    },
    deploy: (site, events) =>
      deploySite(siteId, { apiUrl, wocoAppUrl, gatewayUrl, site, events, parentAddress, background: true }, signer),
  };
}

async function publishEventPageAgain({ id, label }: PageRef, signer: ContentFeedSigner): Promise<Published> {
  const res = await deployEventPage(id, { apiUrl, gatewayUrl, subEnsLabel: label, background: true }, signer);
  return res.ok && res.feedSigned ? null : refusal(res);
}

export async function refreshPagesOf(parent: string, { say, wait }: Pick<RefreshIO, "say" | "wait">): Promise<void> {
  const signedIn = () => auth.parent?.toLowerCase() === parent;
  // A passkey removal publishes the account's pages itself, under its new keys.
  const mayAsk = () => signedIn() && auth.hasSession && canOrganise(auth.doors) && !auth.removalProgress && !auth.pendingRemoval;

  await refreshPages({
    wait,
    say: (status) => void (signedIn() && say(status)),
    async ask() {
      if (!mayAsk()) return "stop";
      const res = await authGet<PagesBehind>("/api/sites/mine/behind", undefined, QUIET).catch((e: unknown) =>
        e instanceof NotAuthenticatedError ? "stop" as const : null);
      if (!mayAsk()) return "stop";
      if (res === null || res === "stop") return res;
      if (res.ok) return res.data ?? null;
      const status = res.status ?? 500;
      return status < 500 && status !== 429 ? "stop" : null;
    },
    publish: (page) =>
      withPublishLock<Published>(async () => {
        const signer = await auth.getContentFeedSignerIfPresent();
        // No key open on this device: the button asks for it.
        if (!signer || !mayAsk()) return {};
        const unbind = bindWritesTo(signer.address, signedIn);
        try {
          return await (page.kind === "site" ? publishSiteAgain(page.id, siteIO(page.id, signer, parent)) : publishEventPageAgain(page, signer));
        } finally {
          unbind();
        }
      }, { taken: "busy" }).catch((e: unknown): Published => {
        console.warn(`[pages] ${page.kind} ${page.id} not published again:`, e);
        return {};
      }),
  });
}
