# AI by link

A person asks their own AI (Claude, ChatGPT, any other) to prepare something on WoCo. The AI reads
`https://woco.eth.limo/ai.txt`, writes what it prepared into a link and hands that back. The person opens the
link, checks and edits it, and publishes with their own passkey. There is no AI on our side, no connector and
no account for the AI.

Today the file covers one job: an event.

## The link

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

## Nothing in a link is trusted

Whoever wrote it is unknown.

- The length is checked first. Every field is then rebuilt from a known name and rule; anything else is ignored.
- There is no field for payment, payout or fee settings.
- What cannot be read is left blank and said, never guessed. A ticket type with no number stays blank, and one with
  a single number that could be its price or its count has both blank. Parts we do not read are named.
- A time zone is a place (`Europe/London`). Short names are refused: a browser takes BST as Bangladesh.
- Text is only ever shown as text.
- Opening a link publishes, signs, pays and connects nothing, and sends its words nowhere: the venue is looked up
  only once the organiser uses the place search.

## What the person does

1. **Opens it, signed in or not** (an account that cannot host yet is shown how first). The event form shows it
   filled in. `lib/creator/events/prepared-event.ts` turns the venue's clock into this device's, which the date
   boxes use.
2. **Adds a photo and picks the venue** in the place search.
3. **Confirms the list**: date, time zone, venue, ticket numbers, prices, refund terms. It is worked out from what
   publish will send, not from the link. The tick is for exactly what is shown: any change takes it away, and it
   cannot be given while something is blank. Publishing stops if anything changed between the press and the sending.
4. **Publishes**, with the same rules as any event: signed in, Stripe verified.

If links do not work where they are, they can paste one, or the AI's whole message, into the box on that page.

## Started events

Every event in the form is kept in the browser until it is published (`lib/creator/events/event-drafts.ts`), one
entry each, per account. Opening a link never replaces one. The same link opens the same event again with its
edits; once published, it says so, in every open tab. What was started signed out goes to the account that signs
in next.

## Adding another job

Add a section to `ai/instructions.ts` and a reader beside `event-link.ts`. Keep the file short: assistants often
read a page through a summary.

`ai.txt` is written by the app's own build (`apps/web/vite-plugins/ai-txt.ts`). It is not in `public/`, which is
copied into every organiser's website too.
