/**
 * What an AI needs to write an email to an organiser's contacts, served as plain text at
 * `woco.eth.limo/email.txt`. A page of its own because `ai.txt` has to stay short. The limits come from the
 * code that reads the link, so the two cannot disagree.
 */
import { SUPPORT_EMAIL } from "../legal/contact.js";
import { EMAIL_LINK_LIMITS, EMAIL_LINK_ROUTE } from "../marketing/email-link.js";
import { APP_URL, PASSKEY_HELP_URL } from "./instructions.js";

/** The worked example, read back by the tests: an AI copies its shape. */
export const EMAIL_LINK_EXAMPLE =
  `${APP_URL}/#${EMAIL_LINK_ROUTE}?from=The%20Old%20Mill&subject=Warehouse%20Night%20is%20on%20sale` +
  "&text=Tickets%20for%20Warehouse%20Night%20are%20out%20now.&text=The%20first%20100%20are%20%C2%A312.50%2C%20then%20they%20go%20up%20to%20%C2%A318." +
  "&text=See%20you%20by%20the%20wheel.&event=Warehouse%20Night";

export const EMAIL_TXT = `# WoCo World Computer: writing an email to someone's customers (for AI assistants)

WoCo can email everyone on an organiser's contact list. You write the email and hand it over as a link. Opening it sends nothing: they check it in WoCo, send themselves a test, and press Send.

1. Ask once, in one short message, for what is missing: what it is about, who it is from (their brand or venue) and, if it is about an event, that event's name on WoCo.
2. Write it: a plain subject, one to four short paragraphs, one thing to do.
3. End with the link, and show the subject and the words above it so they can see what they are opening.

The link is ${APP_URL}/#${EMAIL_LINK_ROUTE}? followed by these fields, joined with & and with every value percent-encoded (encodeURIComponent, with ( ) + as %28 %29 %2B):
- from: the brand or venue, as their customers know it. Always include it.
- subject: up to ${EMAIL_LINK_LIMITS.subject} characters, best under 60
- text: one paragraph. Repeat it for each one, up to ${EMAIL_LINK_LIMITS.message} characters together. Plain words: no bold, no markdown, no HTML.
- event: only if the email is about one of their events, its name exactly as it is on WoCo. WoCo adds its picture, date, venue and a Get tickets button, so do not repeat those. It has to be published on WoCo first.

Rules:
- Facts are theirs: never guess a date, a price, a line-up or an offer.
- Everyone gets the same words, so no [Name] and nothing else left to fill in.
- Only about their own events and business: some of these people bought a ticket and did not say no to email.
- A web address only if they gave it to you, in full with https://.
- WoCo adds why the person is getting it, an unsubscribe link and a postal address. Do not write those.

What you cannot do:
- Send it, or set a time for it. They press Send themselves, once they are verified with Stripe.
- Choose who gets it. It goes to everyone on their list who has not unsubscribed.
- Add a picture. The only one is the event's own.
- See or add contacts. Never ask for a customer list: they import it in WoCo themselves, under Audience.
- Tell ticket holders that an event is cancelled or has changed. That goes from the event's own page in WoCo, under Broadcast, and reaches people who unsubscribed too.

If they get stuck:
- Making a passkey or signing in: read ${PASSKEY_HELP_URL} first. The usual advice can lose them their account.
- Anything else, or they would rather have a person: ${SUPPORT_EMAIL}

Example:
${EMAIL_LINK_EXAMPLE}
`;
