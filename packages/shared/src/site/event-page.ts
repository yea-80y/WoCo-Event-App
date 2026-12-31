/**
 * Rendering a single-event page (#1032 slice 5): the same pure functions for the
 * browser's build and the server's admitting rebuild, as `render.ts` is for
 * websites. Moved verbatim from apps/server (lib/site/deploy-config.ts,
 * routes/site.ts); `test/fixtures/event-page-render-vectors.json` holds the
 * server's output from before the move.
 *
 * The page head carries the event's title and image (icon + share preview) baked
 * in at publish, for crawlers that run no script, and since #55 its description and
 * its schema.org Event (date, place, prices). Their inputs are the organiser's own
 * event fields, so they are parsed strictly (`parseEventPageHead`) and every one is
 * escaped for where it lands. A head with neither renders the bytes it always did.
 */

import { EVENT_DESCRIPTION_MAX, eventLdObject, parseEventLdFacts, type EventLdFacts } from "../event/jsonld.js";
import {
  canonicalLinkLine,
  canonicalPageUrl,
  escapeHtmlAttribute,
  injectBeforeHeadClose,
  jsonForInlineScript,
  siteConfigScript,
  withDocumentTitle,
} from "./render.js";
import { EVENT_DETAILS_MARK, eventPageWordsHtml, parseEventPageDetails, type EventPageDetails, type EventPageShown } from "./event-page-details.js";
import { APP_ROOT } from "./page-html.js";

/** An event page's index document in the runtime (`apps/web/dist-site`). */
export const EVENT_PAGE_INDEX_DOCUMENT = "site.html";
/** The longest event title a page head takes. */
export const EVENT_PAGE_TITLE_MAX = 200;
/** Chat crawlers ignore relative URLs, so the share fallback is the app's own copy. */
const DEFAULT_APP_URL = "https://woco.eth.limo";

/**
 * What the head is rendered from: the event's title and image, as the event holds
 * them, and (#55) its description and schema.org facts as final display values —
 * the server projects them (`eventLdFacts`), so no fee rule or vocabulary sits on
 * the path two separately deployed renders must agree on.
 */
export interface EventPageHead {
  title?: string;
  imageHash?: string;
  /** The tagline, else the description's opening (`eventMetaDescription`). */
  description?: string;
  ld?: EventLdFacts;
  /** What the page shows before any script or server answers (event-page-details.ts). */
  event?: EventPageDetails;
}

/** The `window.SITE_CONFIG` an event page carries. Key order is part of the bytes. */
export interface EventPageConfig {
  apiUrl: string;
  gatewayUrl: string;
  contentGatewayUrl: string;
  eventId: string;
  eventSigner: string;
}

export function eventPageDeployConfig(c: EventPageConfig): EventPageConfig {
  return { apiUrl: c.apiUrl, gatewayUrl: c.gatewayUrl, contentGatewayUrl: c.contentGatewayUrl, eventId: c.eventId, eventSigner: c.eventSigner };
}

/**
 * A head a browser sends with its build, or null. Strict and non-normalising: a
 * title of 1-200 characters (whitespace is trimmed by the render, never here), an
 * image reference absent or 64 LOWERCASE hex and not all zero, a description absent
 * or 1-300 characters, facts absent or exactly `parseEventLdFacts`'s shape, details absent
 * or exactly `parseEventPageDetails`'s - and with either a title that is not blank, since a
 * schema.org Event and a page must have a name. Nothing else.
 */
export function parseEventPageHead(v: unknown): EventPageHead & { title: string } | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "title" && k !== "imageHash" && k !== "description" && k !== "ld" && k !== "event") return null;
  if (typeof o.title !== "string" || o.title.length < 1 || o.title.length > EVENT_PAGE_TITLE_MAX) return null;
  const head: EventPageHead & { title: string } = { title: o.title };
  if (o.imageHash !== undefined) {
    if (typeof o.imageHash !== "string" || !/^[0-9a-f]{64}$/.test(o.imageHash) || /^0+$/.test(o.imageHash)) return null;
    head.imageHash = o.imageHash;
  }
  if (o.description !== undefined) {
    if (typeof o.description !== "string" || o.description.length < 1 || o.description.length > EVENT_DESCRIPTION_MAX) return null;
    head.description = o.description;
  }
  if (o.ld !== undefined) {
    const ld = parseEventLdFacts(o.ld);
    if (!ld || !o.title.trim()) return null;
    head.ld = ld;
  }
  if (o.event !== undefined) {
    const event = parseEventPageDetails(o.event);
    if (!event || !o.title.trim()) return null;
    head.event = event;
  }
  return head;
}

/** A loop, not `/\/+$/`: some of these come from a request body, and on a long run of slashes with
 *  anything after it that pattern's time grows with the square of the run. */
export function stripTrailingSlash(raw: string): string {
  const s = raw.trim();
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}

/** The event's own picture, or undefined when it has none. */
export function eventImageUrl(event: EventPageHead | null, contentGatewayUrl: string): string | undefined {
  const ref = event?.imageHash ?? "";
  return /^[0-9a-f]{64}$/i.test(ref) && !/^0+$/.test(ref) ? `${stripTrailingSlash(contentGatewayUrl)}/bytes/${ref}` : undefined;
}

/** The template's own icon links, taken out before any organiser text goes in: that is never searched for one. */
const withoutIcons = (template: string): string =>
  template.replace(/(?<!\s)\s*<link\b[^>]*\brel=["']?(?:shortcut )?icon["']?[^>]*>/gi, "");

/**
 * The title, icon + share tags baked into a single-event page. The event's own image
 * when it has one, WoCo's logo (bundled in dist-site) otherwise - the same rule
 * `deployHeadLines` (render.ts) applies to a site's logo. Any icon link the
 * template carries is dropped before (`withoutIcons`), so the event's is the only one a browser
 * or the iOS home screen can pick. The `<title>` is written here, not only by the
 * runtime, because crawlers that run no script read the HTML as served (#70), and
 * so is the canonical when the page is published under a WoCo name (`name`, the
 * label the deploy carries).
 *
 * #55: the description goes in the description, og and twitter tags, and the facts
 * in ONE `application/ld+json` block marked `data-woco-seo="event"`, the block the
 * page's runtime replaces with live values (`lib/seo/head.ts`) rather than adding a
 * second Event. Its JSON escapes every `<` (`jsonForInlineScript`), so organiser
 * text can neither close the element nor open a comment in it. Its `url` is the
 * canonical, or absent; its image is the event's own, never the logo fallback.
 */
export function withEventPageHead(
  html: string,
  event: EventPageHead | null,
  contentGatewayUrl: string,
  name?: string,
): string {
  const imageUrl = eventImageUrl(event, contentGatewayUrl);
  const image = escapeHtmlAttribute(imageUrl ?? "./logo.png");
  const share = image === "./logo.png" ? `${DEFAULT_APP_URL}/logo.png` : image;
  const rawTitle = event?.title?.trim() ?? "";
  const title = escapeHtmlAttribute(rawTitle);
  const rawDescription = event?.description ?? "";
  const description = escapeHtmlAttribute(rawDescription);
  const ld = event?.ld && rawTitle
    ? eventLdObject(event.ld, {
        name: rawTitle,
        description: rawDescription || undefined,
        url: canonicalPageUrl(name),
        imageUrl,
        status: event.event?.cancelled ? "cancelled" : undefined,
      })
    : null;
  const lines = [
    `  <link rel="manifest" href="./manifest.json">`,
    `  <link rel="icon" href="${image}">`,
    `  <link rel="apple-touch-icon" href="${image}">`,
    canonicalLinkLine(name),
    description ? `  <meta name="description" content="${description}">` : "",
    `  <meta property="og:type" content="website">`,
    title ? `  <meta property="og:title" content="${title}">` : "",
    description ? `  <meta property="og:description" content="${description}">` : "",
    `  <meta property="og:image" content="${share}">`,
    `  <meta name="twitter:card" content="summary_large_image">`,
    title ? `  <meta name="twitter:title" content="${title}">` : "",
    description ? `  <meta name="twitter:description" content="${description}">` : "",
    `  <meta name="twitter:image" content="${share}">`,
    ld ? `  <script type="application/ld+json" data-woco-seo="event">${jsonForInlineScript(ld)}</script>` : "",
  ].filter(Boolean).join("\n");
  return injectBeforeHeadClose(withDocumentTitle(html, title), lines);
}

/**
 * An event page's HTML: the runtime's template, the config script, then the head. With details,
 * and a runtime that takes them (`EVENT_DETAILS_MARK`), the event is in the page too, as words
 * where the page will draw itself and as data in the config.
 */
export function renderEventPageHtml(input: { template: string; config: EventPageConfig; head: EventPageHead | null; name?: string }): string {
  const { head } = input;
  let template = withoutIcons(input.template);
  let config: EventPageConfig & { eventPage?: EventPageShown } = input.config;
  if (head?.event && template.includes(EVENT_DETAILS_MARK)) {
    if (!template.includes(APP_ROOT)) throw new Error("site runtime: the template has nowhere for the page");
    const shown: EventPageShown = { title: head.title?.trim() ?? "", ...(head.imageHash ? { imageHash: head.imageHash } : {}), ...head.event };
    const words = eventPageWordsHtml(shown, eventImageUrl(head, config.contentGatewayUrl));
    template = template.replace(APP_ROOT, () => `<div id="app">${words}</div>`);
    config = { ...config, eventPage: shown };
  }
  const withConfig = injectBeforeHeadClose(template, `  ${siteConfigScript(config)}`);
  return withEventPageHead(withConfig, input.head, input.config.contentGatewayUrl, input.name);
}

/** WoCo's own colours (apps/web/public/manifest.json): a page's install surface. */
const EVENT_PAGE_THEME = "#0B0B09";

/**
 * The PWA web manifest an event page carries as `manifest.json`, rendered per page
 * like a website's (#1032 slice 5): the release's own manifest.json is the APP's
 * and is never linked from a page. Icons are the runtime's (released under icons/).
 */
export function eventPagePwaManifest(head: EventPageHead | null): Record<string, unknown> {
  const name = head?.title?.trim() || "Event";
  return {
    name,
    short_name: name,
    start_url: `./${EVENT_PAGE_INDEX_DOCUMENT}`,
    display: "standalone",
    background_color: EVENT_PAGE_THEME,
    theme_color: EVENT_PAGE_THEME,
    icons: [
      { src: "./icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "./icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
