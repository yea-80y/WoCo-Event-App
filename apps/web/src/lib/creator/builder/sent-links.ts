/** The links an account made on this device, so each can be copied again or turned off. Newest first. */
import { sentSecretIn } from "@woco/shared/site/sent-site-keys";

export interface SentLink { link: string; id: string; until: number; at: number }

const PREFIX = "woco:sent-links:";
const keyFor = (owner: string, siteId: string) => `${PREFIX}${owner.toLowerCase()}:${siteId}`;

/** Those of one website that still work. */
export function sentLinks(owner: string, siteId: string, now = Date.now()): SentLink[] {
  try {
    const all = JSON.parse(localStorage.getItem(keyFor(owner, siteId)) ?? "[]") as SentLink[];
    return Array.isArray(all) ? all.filter((l) => l && typeof l.link === "string" && !!sentSecretIn(l.link) && l.until > now) : [];
  } catch {
    return [];
  }
}

function write(owner: string, siteId: string, links: SentLink[]): boolean {
  try {
    if (links.length > 0) localStorage.setItem(keyFor(owner, siteId), JSON.stringify(links));
    else localStorage.removeItem(keyFor(owner, siteId));
    return true;
  } catch {
    return false;
  }
}

/** False: this browser will not remember it, so the person has to copy it now. */
export const rememberSent = (owner: string, siteId: string, made: SentLink): boolean => write(owner, siteId, [made, ...sentLinks(owner, siteId)]);

/** The website got its lasting id: what was sent of it can still be turned off. */
export function moveSent(owner: string, from: string, to: string): void {
  const links = sentLinks(owner, from);
  if (links.length > 0 && write(owner, to, [...links, ...sentLinks(owner, to)])) write(owner, from, []);
}

export const forgetSent = (owner: string, siteId: string, id: string): boolean => write(owner, siteId, sentLinks(owner, siteId).filter((l) => l.id !== id));
