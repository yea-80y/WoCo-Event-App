/**
 * An event's own file on a website, `events/summer-party-1a2b3c4d`: the event as words and as
 * data, as on a single-event page (event-page-details.ts), in the website's look. It names its
 * event by the whole id, so the file at an address is only ever about that one event.
 */
import { eventLdObject } from "../event/jsonld.js";
import { eventImageUrl } from "./event-page.js";
import { eventPageWordsHtml, parseEventPageDetails, type EventPageShown } from "./event-page-details.js";
import { EVENT_FILES_MARK } from "./page-paths.js";
import { fillTemplate, HIDDEN_WORDS, siteBrand, SITE_CONFIG_FILE, withBrand } from "./page-html.js";
import { canonicalPageUrl, jsonForInlineScript } from "./render.js";
import type { SiteEventCopy } from "./site-events.js";
import type { Site } from "./types.js";

/** The event as data, in a block of its own that the site's script reads and no browser runs. */
const DATA_OPEN = '<script type="application/json" id="woco-event-data">';

/**
 * The event an event's file was published with, out of the file's HTML, or null when it holds
 * none or is about another. For the page itself, and for one a visitor goes to without loading it.
 */
export function eventInFile(html: string, eventId: string): EventPageShown | null {
  const from = html.indexOf(DATA_OPEN);
  const to = from < 0 ? -1 : html.indexOf("</script>", from);
  if (to < 0) return null;
  try {
    const { eventId: about, title, imageHash, ...details } = JSON.parse(html.slice(from + DATA_OPEN.length, to)) as Record<string, unknown>;
    const event = parseEventPageDetails(details);
    const image = typeof imageHash === "string" && /^[0-9a-f]{64}$/.test(imageHash) ? { imageHash } : {};
    return about === eventId && typeof title === "string" && event ? { title, ...image, ...event } : null;
  } catch {
    return null;
  }
}

const COLOUR = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([0-9.,%/ deg]{1,40}\))$/i;

/** The site's own colours for the words, or null when one of them is not plainly a colour. */
function look(site: Site): string | null {
  const { bg, text, muted, border } = site.theme.palette;
  if (![bg, text, muted, border].every((c) => typeof c === "string" && COLOUR.test(c))) return null;
  return (
    // `html` too: the stylesheet that comes after these words has a `:root` of its own.
    `html:root{--bg:${bg};--text:${text};--text-secondary:${muted}}` +
    ".page-words{max-width:none;padding:0 0 5rem}" +
    `.page-words nav{display:flex;align-items:center;gap:1.75rem;box-sizing:border-box;height:61px;padding:0 1.5rem;overflow:hidden;border-bottom:1px solid ${border}}` +
    ".page-words nav p{margin:0;white-space:nowrap}.page-words nav a{color:inherit;text-decoration:none}" +
    ".page-words main{padding-top:2.75rem}"
  );
}

/** `contentGatewayUrl`: where event pictures are, which can be another gateway than the site's. `nav`: `siteNavHtml`. */
export function renderEventFileHtml(input: { template: string; site: Site; gatewayUrl: string; contentGatewayUrl: string; path: string; event: SiteEventCopy; nav: string }): string {
  const { site, path, event: { eventId, head } } = input;
  const brand = siteBrand(site);
  const name = head.title.trim();
  const imageUrl = eventImageUrl(head, input.contentGatewayUrl);
  const shown: EventPageShown = { title: name, ...(head.imageHash ? { imageHash: head.imageHash } : {}), ...head.event };
  const ld = head.ld && eventLdObject(head.ld, {
    name,
    description: head.description,
    url: canonicalPageUrl(site.subEnsLabel, path),
    imageUrl,
    organiserName: brand,
    status: head.event.cancelled ? "cancelled" : undefined,
  });
  const style = look(site);
  // The site's files are linked from its root, one level up: before anything that is linked. The
  // config before the site's own script, which runs after it, and neither holds the words back.
  const template = input.template.replace(EVENT_FILES_MARK, () =>
    `<base href="../">\n    <meta name="woco-event-file" content="${eventId}">\n    <script defer src="./${SITE_CONFIG_FILE}"></script>`);
  return fillTemplate({
    template, site, gatewayUrl: input.gatewayUrl,
    head: { title: withBrand(name, brand), description: head.description ?? "", path, imageUrl },
    scripts: `${DATA_OPEN}${jsonForInlineScript({ eventId, ...shown })}</script>` +
      (ld ? `\n  <script type="application/ld+json" data-woco-seo="event">${jsonForInlineScript(ld)}</script>` : ""),
    words: `${style ? "" : HIDDEN_WORDS}${eventPageWordsHtml(shown, imageUrl, { nav: input.nav, look: style ?? "" })}`,
  });
}
