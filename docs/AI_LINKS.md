# AI by link

A person asks their own AI (Claude, ChatGPT, any other) to prepare something on WoCo: "Use the WoCo app, woco.eth.limo, to
make my website". The front page's text sends the AI to the page for the job, so nobody has to name a file: `/ai.txt` for an
event or a website (`/llms.txt` is the same), `/email.txt` for an email, `/passkey.txt` for somebody stuck signing in. It writes what it
prepared into a link and hands that back. The person opens the link, checks and edits it, and publishes with their own
passkey. There is no AI on our side, no connector and no account for the AI.

`ai.txt` covers two jobs, an event and a website. It opens with how to go about either (owner, 31 December 2026): read what the person sent, ask for all that is missing in one short message with the plan in it, then make the link. Facts are
asked for and never guessed; matters of taste are suggested. For events already on sale somewhere else it asks which stay
there and which move to WoCo.

## The event link

```
https://woco.eth.limo/#/creator/events/new?title=...&start=2027-03-06T22:00&tz=Europe/London&ticket=Early%20bird~12.50~100
```

- **After the `#`**, so the details never reach a server: not ours, not the gateway's. Inside a chat app on
  Android the "open in your browser" hand-off would have to move them into the address, so it is not offered there.
- **Plain fields, not JSON.** Measured in December 2026 across three Claude models: plain fields came back right
  every time (18 of 18), JSON packed into a link broke in 2 of 6.
- `packages/shared/src/event/event-link.ts` is the one description of it. The form reads links with it, and
  `packages/shared/src/ai/instructions.ts` writes `ai.txt` from its limits (only the description is asked for shorter
  than it is read, because assistants run over). Anything else that lets an AI prepare an event reuses this file.
- **A few fields repeat, and belong to what is written before them**: `includes`, `wave`, `saleopens` and
  `salecloses` to a `ticket`, `required` to a question (`ask`, `choose`, `tick`). One that follows nothing is left out
  and said.
- **Waves**: one ticket sold in stages, early bird then standard. Each has its own price, number and dates, and is
  published as a ticket type of its own, so 20 is the limit on both together. Until a wave gives a date of its own it
  has its ticket's.
- **Questions for buyers**: at most 10. The email WoCo always asks for is not repeated, and a question that `event/order-field-kinds.ts`
  recognises as private, by its words or its answers, stays optional whatever the link says. That list is in English
  and cannot know every wording, so the organiser confirms each question and sees which must be answered.

## The website link

```
https://woco.eth.limo/#/creator/sites/new?name=...&colours=...&page=/~Home&block=screen&heading=huge~Loud%20nights&page=/contact~Contact&contact=Get%20in%20touch
```

- **The look first, then the pages in the order they are read.** A few fields set the name, colours, fonts and
  corners; after that each field adds the next thing down the page. An AI writes it as it would describe the page.
- `packages/shared/src/site/site-link.ts` is the one description of it, and `ai.txt` is written from its lists.
  It rebuilds the same sections a person makes by hand in the builder, so everything it gives can be edited there.
- **Colours are made readable** (`site/colour.ts`): if the words would not show on the background, they are
  changed, whatever the link asked for.
- Photos are empty boxes that say what belongs there. A contact form comes without its email address. There is no
  field for a map, an embed, a logo, code or styling.
- **A website the person already has** can be remade: the assistant reads it, keeps its pages, words and order, and picks
  the nearest colours and fonts. Tried in December 2026 on two live sites, a shop and a music venue. Assistants read a
  page's words well but often cannot see its colours, so they are told to say they guessed and ask for a screenshot.
  Photos, the logo and a shop's basket do not come across.
- **`listing=name~date~place~address`** is an event sold on another site. It belongs to the whole website, not to a place on a
  page, and shows in every events list beside its WoCo events (docs/SITE_BUILDER.md, "Events on other sites").
- If the person only likes somebody else's website, the assistant takes its layout and feel, and asks for the words,
  photos and movement each place needs before it makes the link.
- **`opening=split`** turns on the builder's own logo opening. A movement is always one we made, chosen by name.
- The same link always gives the same design, so it can be recognised when it is opened again.

## The email link

```
https://woco.eth.limo/#/creator/audience/email?from=...&subject=...&text=...&text=...&event=Warehouse%20Night
```

- **An email to the organiser's contacts, written for them to send.** `packages/shared/src/marketing/email-link.ts` is the one
  description of it. Words only: no field says who gets it, and none holds HTML, a button or a picture.
- It opens the composer on the Audience page filled in, with the preview open. Signed out, or before Stripe is verified,
  it can be read.
- `event` is a name, matched to one of the organiser's own events still to come. If none or two match, they pick.
- **Before Send** (`lib/creator/audience/email-checks.ts`): blanks left to fill in, an event that is missing, over or
  cancelled, a subject already sent in the last week. Every address in the words is listed and has to be agreed to.
- **Opening it sends nothing.** A link whose email went out from this browser says so, and has to become a new email to
  go again.
- Emails not sent yet are kept in the browser, per account (`lib/creator/audience/email-drafts.ts`). A link never replaces one.
  One sent or deleted in another tab closes in this one: that, and the sent record, are what stop the same email going twice.
- Its instructions are a page of their own, `woco.eth.limo/email.txt` (`ai/email-instructions.ts`), which `ai.txt` points to.

## For someone else, or stuck

`ai.txt` ends with what an AI says when the page is for somebody else (its own link is all they pass on; "Send to someone" takes photos
and changes too, for a sender verified with Stripe), when a person is wanted ("Need a hand?", their phone number typed there and never
in a link), and when a passkey is the trouble (`/passkey.txt`). The builder says the same before the button is pressed.

## Nothing in a link is trusted

Whoever wrote it is unknown.

- The length is checked first. Every field is then rebuilt from a known name and rule; anything else is ignored.
- There is no field for payment, payout or fee settings.
- Every address a website's buttons and events lead to outside the site is shown to the person, by where it really goes, and
  Publish waits until they agree to them.
- What cannot be read is left blank and said, never guessed. A ticket type with no number stays blank, and one with
  a single number that could be its price or its count has both blank. Parts we do not read are named.
- A time zone is a place (`Europe/London`). Short names are refused: a browser takes BST as Bangladesh.
- Text is only ever shown as text.
- Opening a link publishes, signs, pays and connects nothing, and sends its words nowhere: the venue is looked up
  only once the organiser presses "Find it on the map" or uses the search box.

## What the person does with an event

1. **Opens it, signed in or not** (an account that cannot host yet is shown how first). The event form shows it
   filled in. `lib/creator/events/prepared-event.ts` turns the venue's clock into this device's, which the date
   boxes use.
2. **Adds a photo and picks the venue**: "Find it on the map" looks up the link's own words, and they tap the match.
   Where the map has only the road or the town, the link's venue name and house number are kept
   (`lib/creator/events/link-place.ts`); where it has nothing, the boxes for typing it in are already filled.
3. **Confirms the list**: date, time zone, venue, ticket numbers, prices, when each is on sale, what buyers are asked,
   refund terms. It is worked out from what
   publish will send, not from the link. The tick is for exactly what is shown: any change takes it away, and it
   cannot be given while something is blank or a sale would already be over. Publishing stops if anything changed between the press and the sending.
4. **Publishes**, with the same rules as any event: signed in, Stripe verified.

## What the person does with a website

1. **Opens it, signed in or not.** The builder shows the website, with a list of what only they can do: photos, the
   contact form's email address, which events to show, the dates of those on other sites, opening hours to check. It also shows the description search
   results will use, which is on no page. The list is worked out from the design as it stands (`lib/creator/builder/prepared-site.ts`), so doing something takes it off. The logo and each empty photo box stand on their own, with a button that puts the picture straight in.
2. **Changes anything by hand**, on every page.
3. **Publishes**, with the same rules as any website: signed in, Stripe verified.

The list crosses a thing off when the design shows it was done; what the design cannot show, like hours to check, the
person marks as done.

A link never replaces a design. It is kept in the browser once the person changes it or leaves the builder in any way
(`lib/creator/builder/site-drafts.ts`); until then nothing is stored. A picture still being made ready goes into the
website it was picked for, on screen or not, and Publish waits for it. The same link opens the same design again
with its edits. If it was already published, the person chooses between that website and a second one.

If links do not work where they are, they can paste one, or the AI's whole message, into the box on the events or
websites page. Either box takes either link. One with a space in the middle is refused: the rest of it would be lost.

## Started events

Every event in the form is kept in the browser until it is published (`lib/creator/events/event-drafts.ts`), one
entry each, per account. Opening a link never replaces one. The same link opens the same event again with its
edits; once published, it says so, in every open tab. What was started signed out goes to the account that signs
in next.

## Adding another job

Add a section to `ai/instructions.ts` and a reader beside the thing it makes, on the shared text rules in
`ai/link-text.ts`; teach `ai/prepared-link.ts` its address so the paste boxes know it. Keep the file short: assistants often
read a page through a summary.

`woco.eth.limo/passkey.txt` (`ai/passkey-help.ts`) is what an AI reads when somebody is stuck making a passkey or signing
in: the steps for each kind of device, and what never to advise. A WoCo account is made from its passkey, so the usual
"delete it and start again" loses the account. It is a page of its own to keep `ai.txt` short.

`ai.txt` is written by the app's own build (`apps/web/vite-plugins/ai-txt.ts`). It is not in `public/`, which is
copied into every organiser's website too.
