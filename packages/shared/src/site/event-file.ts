/**
 * An event's own file on a website, `events/summer-party-1a2b3c4d`: the event as words and as
 * data, as on a single-event page (event-page-details.ts), in the website's look. It names its
 * event by the whole id, so the file at an address is only ever about that one event.
 */
import { eventLdObject } from "../event/jsonld.js";
import { eventImageUrl } from "./event-page.js";
import { eventPageWordsHtml, type EventPageShown } from "./event-page-details.js";
import { EVENT_FILES_MARK } from "./page-paths.js";
import { fillTemplate, HIDDEN_WORDS, siteBrand, SITE_CONFIG_FILE, withBrand } from "./page-html.js";
import { siteNavHtml } from "./page-words.js";
import { canonicalPageUrl, jsonForInlineScript, setGlobalJs } from "./render.js";
import type { SiteEventCopy } from "./site-events.js";
import type { Site } from "./types.js";

/** What `window.SITE_EVENT` holds in an event's own file. */
export interface SiteEventShown extends EventPageShown {
  eventId: string;
}

const COLOUR = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([0-9.,%/ deg]{1,40}\))$/i;

/** The site's own colours for the words, or null when one of them is not plainly a colour. */
function look(site: Site): string | null {
  const { bg, text, muted, border } = site.theme.palette;
  if (![bg, text, muted, border].every((c) => typeof c === "string" && COLOUR.test(c))) return null;
  return (
    `:root{--bg:${bg};--text:${text};--text-secondary:${muted}}` +
    ".page-words{max-width:none;padding:0 0 5rem}" +
    `.page-words nav{display:flex;align-items:center;gap:1.75rem;box-sizing:border-box;height:61px;padding:0 1.5rem;overflow:hidden;border-bottom:1px solid ${border}}` +
    ".page-words nav p{margin:0;white-space:nowrap}.page-words nav a{color:inherit;text-decoration:none}" +
    ".page-words main{padding-top:2.75rem}"
  );
}

/** `contentGatewayUrl`: where event pictures are, which can be another gateway than the site's. */
export function renderEventFileHtml(input: { template: string; site: Site; gatewayUrl: string; contentGatewayUrl: string; path: string; event: SiteEventCopy }): string {
  const { site, path, event: { eventId, head } } = input;
  const brand = siteBrand(site);
  const name = head.title.trim();
  const imageUrl = eventImageUrl(head, input.contentGatewayUrl);
  const shown: SiteEventShown = { eventId, title: name, ...(head.imageHash ? { imageHash: head.imageHash } : {}), ...head.event };
  const ld = head.ld && eventLdObject(head.ld, {
    name,
    description: head.description,
    url: canonicalPageUrl(site.subEnsLabel, path),
    imageUrl,
    organiserName: brand,
    status: head.event.cancelled ? "cancelled" : undefined,
  });
  const style = look(site);
  // The site's files are linked from its root, one level up. Before anything that is linked.
  const template = input.template.replace(EVENT_FILES_MARK, () => `<base href="../">\n    <meta name="woco-event-file" content="${eventId}">`);
  return fillTemplate({
    template, site, gatewayUrl: input.gatewayUrl,
    head: { title: withBrand(name, brand), description: head.description ?? "", path, imageUrl },
    scripts: `<script defer src="./${SITE_CONFIG_FILE}"></script>\n  <script>${setGlobalJs("SITE_EVENT", shown)}</script>` +
      (ld ? `\n  <script type="application/ld+json" data-woco-seo="event">${jsonForInlineScript(ld)}</script>` : ""),
    words: `${style ? "" : HIDDEN_WORDS}${eventPageWordsHtml(shown, imageUrl, { nav: siteNavHtml(site), look: style ?? "" })}`,
  });
}
