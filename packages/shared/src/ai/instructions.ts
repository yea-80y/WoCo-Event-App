/**
 * What WoCo tells an AI, served as plain text at `woco.eth.limo/ai.txt`. A person asks
 * their own AI for something, it reads this and hands back a link; there is no AI on our
 * side and nothing here needs an account.
 *
 * Kept short with the recipe first: assistants often read a page through a summary. One
 * section per job, so another job is another section. The limits come from the code that
 * reads the link, so the two cannot disagree; only the description is asked for shorter than
 * it is read, because assistants run over.
 */
import { EVENT_LINK_CURRENCIES, EVENT_LINK_LIMITS, EVENT_LINK_ROUTE } from "../event/event-link.js";
import { EVENT_GENRES_MAX, GENRE_VOCAB } from "../event/tags.js";
import { MIN_TICKET_PRICE } from "../features.js";
import { HELP_REPLY_HOURS } from "../help/help-request.js";
import { SUPPORT_EMAIL } from "../legal/contact.js";
import {
  SITE_LINK_BLOCK, SITE_LINK_COLOURS, SITE_LINK_CORNERS, SITE_LINK_FONTS, SITE_LINK_HEADINGS, SITE_LINK_LIMITS, SITE_LINK_OPENINGS, SITE_LINK_PHOTOS,
  SITE_LINK_ROUTE,
} from "../site/site-link.js";

export const APP_URL = "https://woco.eth.limo";

/** What to read to write an email to their contacts (`email-instructions.ts`). */
export const EMAIL_HELP_URL = `${APP_URL}/email.txt`;

/** What to read when somebody is stuck on their passkey (`passkey-help.ts`). */
export const PASSKEY_HELP_URL = `${APP_URL}/passkey.txt`;

const listed = (words: readonly string[]) => `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;

/** The worked example, read back by the tests: an AI copies its shape. */
export const EVENT_LINK_EXAMPLE =
  `${APP_URL}/#${EVENT_LINK_ROUTE}?title=Warehouse%20Night&start=2027-03-06T22:00&end=2027-03-07T04:00` +
  `&tz=Europe/London&venue=The%20Old%20Mill&address=12%20Mill%20Lane%2C%20LS1%204AB&city=Leeds&country=GB&genre=Music~Nightlife` +
  `&ticket=Standing~18~250&ticket=Balcony~26~60&currency=GBP`;

/** One ticket sold in stages, each at its own price: read back by the tests as well. */
export const EVENT_WAVES_EXAMPLE =
  "ticket=Standing~~&wave=Early%20bird~12.50~100&salecloses=2027-02-01T10:00&wave=Standard~18~150&saleopens=2027-02-01T10:00";

export const EVENT_INSTRUCTIONS = `## Prepare an event

You need: its name, day and times, venue, each ticket with its price and number, and what to say about it. They add the photo in WoCo.

The link is ${APP_URL}/#${EVENT_LINK_ROUTE}? followed by these fields, joined with & and with every value percent-encoded (encodeURIComponent, with ( ) + as %28 %29 %2B):
- title (required, up to ${EVENT_LINK_LIMITS.title} characters)
- tagline (optional, one line, up to ${EVENT_LINK_LIMITS.tagline} characters)
- description (optional, plain text, up to 1500 characters)
- start and end: local time at the venue, YYYY-MM-DDTHH:MM. A night that finishes after midnight ends on the next day.
- tz: the venue's time zone by place, for example Europe/London, never a short name like BST
- venue, address, city, country: the address is the street and postcode, the country is two letters, for example GB. Look the address up if you can, and say which one you used.
- genre: the ones that fit, up to ${EVENT_GENRES_MAX}, joined with ~. From: ${GENRE_VOCAB.join(", ")}
- ticket: repeat once per ticket type, as name~price~quantity, for example ticket=Standing~18~250. Price is a plain number, ${MIN_TICKET_PRICE} or more: WoCo has no free tickets. If they do not know the price or the number yet, leave that part empty and keep both ~, for example ticket=Standard~~250 or ticket=Standard~18~
- currency: ${listed(EVENT_LINK_CURRENCIES)}, one for the whole event

Only if they asked for it, straight after the ticket it belongs to:
- includes: one line on what the ticket gives
- wave: name~price~quantity, one stage of that ticket's sale. Early bird then standard is one ticket with two waves, each with its own price and number; the ticket's own stay empty.
- saleopens and salecloses: when that ticket or wave goes on and comes off sale, written like start. Without them it is on sale from publishing until the event ends. After a wave they are for that wave alone: to set one for every wave, put it before the first wave.
For example ${EVENT_WAVES_EXAMPLE}

Only if they asked for it, what each buyer is asked (WoCo already asks for their email):
- ask: a question they answer in words, for example ask=Name%20of%20your%20team
- choose: question~answer~answer, for example choose=T-shirt~S~M~L
- tick: a box to tick, for example tick=I%20am%20over%2018
- required: required=yes, straight after a question that must be answered. Leave it off anything about health, diet, access needs, religion or anything else private: those must stay optional.

Example:
${EVENT_LINK_EXAMPLE}

With the link, read back the date, times, address, tickets and prices, so they can see if one is wrong.
`;

/** The worked example, read back by the tests: an AI copies its shape. */
export const SITE_LINK_EXAMPLE =
  `${APP_URL}/#${SITE_LINK_ROUTE}?name=The%20Old%20Mill&about=Live%20music%20and%20long%20lunches%20in%20a%20Leeds%20mill.` +
  "&colours=14110f~f6efe6~b3a89a~e4572e~332c27~1f1a17&fonts=fraunces~work-sans&corners=soft" +
  "&page=/~Home&block=screen&heading=huge~Loud%20nights%2C%20long%20lunches&text=Live%20music%20and%20a%20kitchen%20in%20a%20Leeds%20mill." +
  "&button=See%20what%27s%20on~/whats-on&events=Next%20up" +
  "&block=cards&row=7~5&photo=wide~The%20main%20room&col=1&heading=lg~Still%20a%20working%20building&text=The%20wheel%20still%20turns." +
  "&page=/whats-on~What%27s%20on&events=Coming%20up&page=/contact~Contact&contact=Get%20in%20touch";

export const SITE_INSTRUCTIONS = `## Design a website

You need: what it is for, the pages and what each should say, and the look they like. They add the logo and photos in WoCo, so never ask for the files. Your plan is the pages, a line on each.

The link is ${APP_URL}/#${SITE_LINK_ROUTE}? followed by fields in the order they appear on the page, joined with & and with every value percent-encoded (encodeURIComponent, with ( ) + as %28 %29 %2B). ~ separates the parts of a value, so never use it in the words themselves.

First, once each:
- name, and about (one sentence for search results)
- colours=${SITE_LINK_COLOURS.join("~")}, each a 6-digit hex without the #
- fonts=headings~reading text, from: ${Object.keys(SITE_LINK_FONTS).join(", ")}
- corners: ${listed(Object.keys(SITE_LINK_CORNERS))}
- opening=${SITE_LINK_OPENINGS[0]}, only if they want it: their logo parts down the middle as the site opens

Then each page in turn, the home page first:
- page=/address~Title, for example page=/~Home and page=/about~About. The menu is made from these.
- block starts a new band across the page. One value, words joined with ~: block=accent~tall~narrow~center. Background: ${listed(SITE_LINK_BLOCK.background)}. Height: ${listed(SITE_LINK_BLOCK.height)}. Width: ${listed(SITE_LINK_BLOCK.width)}. Or center.
- row=column widths out of 12, for example row=7~5. What follows goes in the first column until col=1 moves to the next. row=12 goes back to one.

In a block or column:
- heading=size~words. Size: ${listed(SITE_LINK_HEADINGS)}
- text=words. **bold** and *italic* work, links do not.
- photo=shape~what belongs there. Shape: ${listed(SITE_LINK_PHOTOS)}.
- button=label~/address of a page, or a full https:// address from the person or their website
- ticker=words~words~words, big words moving past

Across the page, each on its own:
- events=title (a list of their events), gallery=title (many photos together), contact=title (a contact form), hours=day~times (repeat for each line)

Colours and fonts that fit them, a first screen that says who they are, bands that differ, short text. 2 to 4 pages, up to ${SITE_LINK_LIMITS.pages}.

If they already have a website, and it is theirs:
- Open every page in its menu first. Your plan lists them: ask what to change or drop. The rest you keep word for word.
- Take colours and fonts from its code or a screenshot. If you see neither, ask for a screenshot; without one, choose.
- What stays elsewhere, like a shop, is a button to its https:// address.
- Events sold on other sites, such as Skiddle: ask which stay there and which they will sell on WoCo instead: an event link for each of those. For the rest put events= where they go. With the link open they sign in and paste their old website's address in "Events on other sites", under Events: WoCo reads them. If you were given just a few: listing=name~YYYY-MM-DDTHH:MM~place~https:// address where it is sold, each to come, no time unless you see it there.

If they only like the style of somebody else's website, take its layout and feel, never its words, name or pictures.

With the link, list the logo and photos to have ready, by page and place: the original files, not copies saved from a website.

Example:
${SITE_LINK_EXAMPLE}
`;

/** The whole file. */
export const AI_TXT = `# WoCo World Computer: for AI assistants

WoCo is where people sell tickets to their events and run their websites. You can prepare either for someone as a link. Opening it publishes, pays for and signs nothing: they check it and publish it themselves.

## Get a clear picture, then build

1. Read what they sent, and their website if they have one.
2. Ask once: everything still missing in one short message, six questions at most, with your plan in it. If nothing is missing, ask nothing.
3. Make it from what they answer, without asking again, and end with the link. Say what you chose or left out.

Facts are theirs: never guess a price, date, address, line-up, quote or opening hour. Taste is yours: colours, layout, order.
A change is a new link: it opens as a new one, without what they changed in the last.

${EVENT_INSTRUCTIONS}
${SITE_INSTRUCTIONS}
## Email their customers

To write an email to the people on their contact list, such as news of an event they published, read ${EMAIL_HELP_URL}

## What you cannot do

You cannot publish anything, sign in, set up payments or buy tickets for someone. To find events, send them to ${APP_URL}/#/discover

## For someone else, or stuck

- Made for someone else: your link is all they pass on. It opens without an account, and whoever publishes it does so from their own. Photos and changes added in WoCo are not in your link: for a website, "Send to someone", at the bottom of the website builder, sends those too, but the sender needs a verified Stripe account.
- Stuck, or would rather have a person: do not keep them trying. For a website, "Need a hand?" is free and needs no account: at the bottom of the website builder, with their website open so it can go along, or at ${APP_URL}/#/build before they have one. They leave a phone number or email address there, never with you, and WoCo replies in less than ${HELP_REPLY_HOURS} hours. For anything else, ${SUPPORT_EMAIL}
- Stuck making a passkey or signing in: read ${PASSKEY_HELP_URL} first. The usual advice can lose them their account.
`;
