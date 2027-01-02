import type { Site } from "@woco/shared";
import { sendHelpPiece } from "../../api/help.js";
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
/** With a request for help (`NeedHand.svelte`), signed in or not. One whose request never comes is deleted there. */
export const sendToUs = (site: Site, said: Said) => sendSite(site, { ...live, send: sendHelpPiece, drop: async () => {} }, said);
/** `key`: only on the link in our own inbox, for one that came with a request for help. */
export const openNow = (secret: string, said: Said, key = "") => openSent(secret, { ...live, fetch: (id, n) => fetchPiece(id, n, key) }, said);
