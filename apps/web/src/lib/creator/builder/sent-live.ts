import type { Site } from "@woco/shared";
import { fetchPiece, sendPiece, turnOffSent } from "../../api/sent-sites.js";
import { ETHERNA_GATEWAY_URL, WOCO_GATEWAY_URL } from "../../swarm/gateways.js";
import { swarmFetch } from "../../swarm/own-node.js";
import { fetchOldPicture } from "../reader/fetch-old.js";
import { openSent, sendSite, type SentCarrier } from "./sent-site.js";

const live: SentCarrier = {
  send: sendPiece,
  fetch: fetchPiece,
  drop: turnOffSent,
  /** Our gateway has those of published websites. The store they are all in does not let a browser read it, so our server asks. */
  stored: async (ref) => {
    const near = await swarmFetch(`${WOCO_GATEWAY_URL}/bytes/${ref}`).catch(() => null);
    return near?.ok ? near.blob() : fetchOldPicture(`${ETHERNA_GATEWAY_URL}/bytes/${ref}`, () => true);
  },
};

type Said = (done: number, of: number) => void;
export const sendNow = (site: Site, said: Said) => sendSite(site, live, said);
export const openNow = (secret: string, said: Said) => openSent(secret, live, said);
