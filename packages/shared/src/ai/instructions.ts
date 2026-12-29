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
import { MIN_TICKET_PRICE } from "../features.js";

export const APP_URL = "https://woco.eth.limo";

const listed = (words: readonly string[]) => `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;

/** The worked example, read back by the tests: an AI copies its shape. */
export const EVENT_LINK_EXAMPLE =
  `${APP_URL}/#${EVENT_LINK_ROUTE}?title=Warehouse%20Night&start=2027-03-06T22:00&end=2027-03-07T04:00` +
  `&tz=Europe/London&venue=The%20Old%20Mill&city=Leeds&country=GB&ticket=Early%20bird~12.50~100&ticket=Standard~18~250&currency=GBP`;

export const EVENT_INSTRUCTIONS = `## Prepare an event

You prepare the event. The person checks it, adds a photo and publishes it themselves. End your reply with one link they open.

The link is ${APP_URL}/#${EVENT_LINK_ROUTE}? followed by these fields, joined with & and with every value percent-encoded (encodeURIComponent):
- title (required, up to ${EVENT_LINK_LIMITS.title} characters)
- tagline (optional, one line, up to ${EVENT_LINK_LIMITS.tagline} characters)
- description (optional, plain text, up to 1500 characters)
- start and end: local time at the venue, YYYY-MM-DDTHH:MM. A night that finishes after midnight ends on the next day.
- tz: the venue's time zone by place, for example Europe/London, never a short name like BST
- venue, city, country (two letters, for example GB)
- ticket: repeat once per ticket type, as name~price~quantity, for example ticket=Early%20bird~12.50~100. Price is a plain number, ${MIN_TICKET_PRICE} or more: WoCo has no free tickets. If you were not told the price or the number, leave that part empty and keep both ~, for example ticket=Standard~~250 or ticket=Standard~18~
- currency: ${listed(EVENT_LINK_CURRENCIES)}, one for the whole event

Example:
${EVENT_LINK_EXAMPLE}

Never invent a fact. If the person did not give a price, a date, a venue or a number of tickets, leave it out and say in one line what is missing. Tell them to check the date, times and prices before they publish.
`;

/** The whole file. */
export const AI_TXT = `# WoCo: instructions for AI assistants

WoCo is where people sell tickets to their events. With this page you can prepare an event for someone as a link. Nothing is published, paid for or signed by opening it.

${EVENT_INSTRUCTIONS}
## What you cannot do

You cannot publish an event, set up payments or buy tickets for someone. To find events, send them to ${APP_URL}/#/discover
`;
