/** The live wiring of refresh-account.ts and publish-again.ts, loaded when there may be something to publish. */
import { siteConfigTopic, type PageBehind, type PagesBehind, type Site, type SiteEventAnswer } from "@woco/shared";
import { authGet, authPost } from "../../api/client.js";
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
import { refreshAccount } from "./refresh-account.js";
import type { Published, RefreshIO, Tries } from "./refresh-run.js";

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
    deploy: (site, events, settingsVersion) =>
      deploySite(siteId, { apiUrl, wocoAppUrl, gatewayUrl, site, events, settingsVersion, parentAddress, background: true }, signer),
  };
}

async function publishEventPageAgain({ id, label }: PageBehind, signer: ContentFeedSigner): Promise<Published> {
  const res = await deployEventPage(id, { apiUrl, gatewayUrl, subEnsLabel: label, background: true }, signer);
  return res.ok && res.feedSigned ? null : refusal(res);
}

export function refreshPagesOf(parent: string, io: Pick<RefreshIO, "say" | "wait">, tried: Tries): Promise<void> {
  const signedIn = () => auth.parent?.toLowerCase() === parent;
  return refreshAccount({
    signedIn,
    mayAsk: () => signedIn() && auth.hasSession && canOrganise(auth.doors) && !auth.removalProgress && !auth.pendingRemoval,
    signer: () => auth.getContentFeedSignerIfPresent(),
    behind: () => authGet<PagesBehind>("/api/sites/mine/behind", undefined, QUIET),
    publish: (page, signer) => (page.kind === "site" ? publishSiteAgain(page.id, siteIO(page.id, signer, parent)) : publishEventPageAgain(page, signer)),
    bind: bindWritesTo,
  }, io, tried);
}
