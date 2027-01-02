# Site builder

Organisers build multi-page websites in WoCo and publish them as **standalone Swarm
collections**, stored on Etherna - pages that need no server at page load and can be pointed at
by an ENS name.

Design background: [MULTI_PAGE_SITE_BUILDER.md](./MULTI_PAGE_SITE_BUILDER.md).
SEO and custom domains: [SEO_PLAN.md](./SEO_PLAN.md) (authoritative).

**Verified against `main` (94364b56) on 2026-10-05.**

---

## 1. The shape of it

```
  BUILDER                  PUBLISH                 DEPLOY                LIVE SITE
  #/creator/sites in  →  Site JSON written    →  built IN THE        →  a BZZ collection
  the platform app       to Swarm feeds          BROWSER on the         linking the release,
  (Organiser area)                               runtime release,       SITE_CONFIG baked in
                                                 checked by server      (no server at load)
```

Two things follow from "no server at page load", and they explain most of the design:

1. **Each site links the runtime release it was published on.** The runtime (`dist-multisite/`)
   is published once per release and every site links it (see "Runtime releases" below). A change
   to the site runtime therefore reaches a site when its organiser **re-publishes** (My Sites
   says "Update ready").
2. **Configuration is injected, not fetched.** `window.SITE_CONFIG` (`SiteRuntimeConfig` in the
   schema) is written into the HTML at deploy time.

`MultiSiteApp.svelte` is the deployed-site shell; `MultiSiteBuilder.svelte` is the editor (tabs:
Template, Brand, Pages, Navigation, Events, Domain; Shop only when `shopAllowed`, which is off).
`#/build` is a legacy alias of `#/creator/sites`.

The single-event page builder (`SiteBuilder.svelte`, `POST /api/site/deploy`) is a separate path with
its own runtime, `dist-site/`, built in the browser the same way (see "Single-event pages" under
Runtime releases); its editor is not covered here.

---

## 2. The schema is the source of truth

`packages/shared/src/site/types.ts`. Read it there rather than trusting a summary — but the shape
is:

```
Site
 ├── theme: ThemeTokens        palette, fonts, radius scale, logo size, nav style
 ├── nav:   NavItem[]
 ├── pages: Page[]
 │            └── sections: Section[]      a discriminated union
 ├── contact / socials
 └── subEnsLabel?              the site's woco.eth name, when claimed

Section.type = hero | richText | gallery | image | eventsGrid | featuredEvent
             | openingHours | map | contactForm | embed | productGrid | layout
```

`layout` is the flexible block: rows > columns > items (`site/layout.ts` in shared). A new kind of
item (a product, say) is one variant there, one branch in `layout/LayoutSection.svelte` and its
controls in `layout/edit-layer.ts`. `eachSiteImage` is the ONE list of where a site keeps images:
Publish uploads from it and the server lists them on the gateway from it.

**Events on other sites** (`Site.outsideEvents`, `site/outside-events.ts`): a venue can list what it sells on Skiddle or
elsewhere, so its website can move before its ticket sales do. Each is a name, a date, a place, a picture and the https
address a visitor goes to. They are drawn in the same lists by the same rules as WoCo events (a list of featured events shows WoCo's only), and are never one: no page
of their own, no ticket, not in `site-events.json`, not in the directory. The entries are written by the browser and nothing
checks them at save, so `outsideCards()` rebuilds every one each time it is shown. Their words are built without a clock,
a time zone or `Intl`: the browser and the server each build the page and must agree to the byte. `starts` is the time at
the venue as given; `at` is the moment it begins, worked out on the organiser's device, and only orders and hides it.
They are not counted when a publish chooses which WoCo events get a page: a list with a limit may show only events sold
elsewhere today, and the WoCo ones behind them are back when those are over.
A server without this refuses to publish a website that uses it, so it goes: server, runtime release, app.

**Finding them on a website somebody already has** (`apps/web/src/lib/creator/reader/`): an address is pasted in the Events tab,
any page of the site will do, and the organiser ticks what to add. Nothing knows who made the website. `page-cards.ts` looks
for the same block again and again with a date, a name and a link; `page-data.ts` reads what the page carries as data
(schema.org or its own code's) by what it holds; `events-on-page.ts` joins the two by name, the page's visible words winning on
the time, and prefers the address the page says sells it to the venue's own page. A list the page loads by script is not in the
page, and is not found; nor is the second page of a long one.
- What could be two things is never guessed. A date that may be two days ("05/02/2027" with nothing on the page to say which
  way round, "Night 2 - 12 Feb") is asked about: the event is shown with the days it could be, and stays out until one is chosen (`which-day.ts`); `lang="en-US"` decides nothing, since half the web says it.
  A day the page has crossed out, and a number beside a name that begins as a month does ("18+", "Jan Akkerman"), count for
  less than any other date in the block, and alone are asked about too. A time counts only beside the date or where it is called the start, else the event shows with its date alone.
- One event is added straight away only from a page that is that event's own; anything else, even a single find, is shown to be
  ticked, so another page's event never gets the address that was pasted. One the page calls cancelled or postponed is not ticked.
- A browser may not read another site, so `POST /api/old-website/{page,picture}` fetches one page or picture for a signed-in
  account (`routes/old-website.ts`): public addresses only (`fetchPublicPage`), limited per account, per internet address and at once (`/api/health` `oldWebsites`), nothing read,
  kept or logged. It never tries to get round a site that turns it away.
- The page is a stranger's: opened with `DOMParser`, which runs and loads nothing, and read in time that grows with its length.
- Pictures are copied over after the events are added, like photos added by hand. The addresses of a venue's own old pages stop
  working if its domain moves to the new website, so the organiser is told which events use them.

`siteDescription` and the logo (`logoSwarmRef`, also the `og:image`) live on `theme`.
`SITE_SCHEMA_VERSION = 1`.
Templates are `pub-venue-v1`, `nightlife-v1`, `clean-modern-v1`
(`newSiteFromTemplate()` in `packages/shared/src/site/templates.ts`).

---

## 3. Publishing: two steps, deliberately

```
POST /api/sites
  · writes the config feed entry + SiteEventsIndex in one request
    (concurrent writes, not a transaction)
  · WITH a site feed signer: config holds a platform-signed POINTER
    ({_woco_site_ptr, ownerAddress, siteFeedSigner}) and the CLIENT writes
    the Site body as its own chunk
  · WITHOUT one (legacy): the server writes the Site shell + pages itself,
    split across two feeds to stay under 4096 bytes
  · the events index stays PLATFORM-signed either way — it carries the
    per-event creatorFeedSigner consumed on the claim/payment path
  · upserts a SiteDirectoryEntry into the creator's directory feed

POST /api/sites/:id/deploy   (body carries the browser's build: `collection`)
  · rebuilds the site (SITE_CONFIG + SEO/PWA meta, release linked) from its
    own inputs and its own copy of the release; refuses unless the browser's
    objects are byte-identical; an app without a build gets CLIENT_BUILD_REQUIRED
  · each page is a file at its own address (`/whats-on`) with its own words and meta, when the request says
    `pagePaths` and the release's template has the `woco-page` mark; otherwise the one-file site, as before.
    A slug that cannot be one plain level (`pagePath`) stays a `#/` page of the home file. An address with no
    file opens the site's home page, because the gateway answers it with the index document
  · `/events` is such a page when the request also says `eventPaths` and the template has the `woco-event` mark
  · with `siteEvents` in the request and the `woco-event-file` mark in the template, each event is a file too, and the
    lists say their events ("Events as files" below)
  · stores its build with /bytes (Etherna: the owner's own batch, else the
    shared platform batch as free hosting)
  · advances the per-site pointer feed (client-signed when the site is)
  · registers Etherna offers (anonymous reads) and whitelists the hashes
    on the WoCo gateway
  · checks the site's sub-ENS name still points at the feed (never writes it)
  · updates linked custom domains, re-upserts the directory entry
  → { contentHash, feedManifestHash, siteUrl, multisiteFeed?, subEns? }
```

**Addresses in the runtime.** A site's root is `/`, or `/bzz/<ref>/` on a gateway. A page can be opened deeper
than that: `/events/<words>-<code>`, `/about/`, any unknown address. A small script in `multi-site.html` then adds a
`<base>` at the root, because files are linked as `./assets/…`; `site-links.ts` has the same rule and writes every
link of the site in full, so never put a bare `href="#/…"` in a site component. An event's address is read by its
code alone, the first eight characters of the event id (`event-paths.ts`), and only against the site's own events
list. After a `#`, `#/events/<id>` wins over the path: old links, seat maps and the way back from Stripe use it
(`site-route.ts`).
`/events` on a site with no such page is the first other page with an events grid.

**Events as files.** A website is published with a copy of its events, so a visitor, a search engine and somebody on
their own Bee node read them with no script and no server of ours.

- The browser asks `POST /api/sites/event-copies` what each event says now, plans what to store (`planSiteEvents`,
  `site-events.ts`) and sends the copies with its build. The server checks which events may be there (on the site's own
  list, or a cancelled one of the owner's: its answer says `keep`) and where their tickets are said to sell, then rebuilds as for the rest.
- An event gets a page only when a page of the site shows it. Its words are kept in `Site.eventNames` from the first
  publish, so a new title moves nothing. Cancelled and past events keep their page and say so; one taken off the site or
  deleted loses it, and so does one WoCo has taken down (answered as `gone`); until that next publish its words stay in the
  site's files, and the takedown preview says so. One the server could not read for certain (`unread`) stops the publish:
  going on would take its page down, or store the version before the organiser's last change.
- The code in an address is for good, the words usually: a publish takes them from the last published settings, over the
  builder's own copy, so an old draft moves nothing. An event taken off and put back gets words from its present title.
  The old address still opens the event by its code. Two events that share a code (1 in 4 billion) have no address while
  both are listed.
- `events/<words>-<code>` holds the event as words, as schema.org facts and as data (`event-file.ts`);
  `site-events.json` holds the lists' cards. All of it is what was true at publish: the site draws from it at once and
  puts the live event in its place. A ticket is only ever chosen, held and paid for on the live event.
- Limits: 200 events, 100 lists, 512 KB a file and 3 MB for the event files together. An event past the last one has no
  file, and its address still opens it by script.
- An older app or runtime release gets exactly the site it always did. The other way round does not work: this app, or
  this runtime release with it, needs a server that knows `event-copies`. Server first, then the release, then the app.

**Published again by themselves.** Visitors always see the live event; the copy in a page's files is what a search
engine or a link preview reads, and only a publish changes it. So after an event is edited, cancelled or deleted, or a
website's list changes, the organiser app publishes again whichever of the account's websites and event pages no longer
say what their events say.

- The server says which those are (`GET /api/sites/mine/behind`, `lib/site/pages-behind.ts`). Each deploy records a mark
  of the words it stored, and of which events each list shows (`name-targets.json`, `words`; `lib/site/page-words.ts`),
  and a page is behind when a publish now would store another: also when an event has started and a list moves on. A page
  published before the marks existed, or with a mark made another way (its `w1:`), is never named: it needs one publish
  by hand first. Changing what goes into a mark without a new number publishes every page of everybody at once.
- A deploy whose pointer the organiser's browser signs counts only once the update is read back and names that build
  (`lib/site/page-signed.ts`): storage can lose an update it accepted, and keeps the first one given at a number. A lost
  one frees its number, so the next publish leaves no gap in the feed. A number taken again by a newer publish is that
  one's alone: the relay refuses the older build's late signature (`PUBLISHED_SINCE`), or the page would go back to it.
- The app looks at once after Save, Cancel and Delete, a few seconds after any other change, when an account opens the
  organiser app and when a tab is come back to (`creator/pages/refresh-when.ts`); it publishes, then asks again
  (`refresh-run.ts`). It uses only a session and a feed key already open on the device and never opens a sign-in or a
  passkey sheet. A page that is refused twice is left alone until its own events change, and none goes out more than six
  times in a row without a change by its organiser.
- The screen where the change was made says how it went (`PagesLine.svelte`). Any other failure is a notice at the top of
  the organiser pages and on the website's card, with one button. Success elsewhere says nothing. What the organiser can
  do about a refusal is said in the app's own words by the server's code (`pages-words.ts`): a new code needs its words.
- A website goes out exactly as last published, from the organiser's own signed settings, never from a draft. Nothing
  is published on a read that is not certain, and the server refuses a build from settings that were replaced since
  (`SITE_SETTINGS_CHANGED`), the builder's too. It is a full publish, so it also moves the site to the latest runtime.
- The builder's Publish stops when it cannot read the last published settings: they hold the words of each event's
  address, and without them an event would change its address.
- One publish at a time in a browser (`publish-lock.ts`, with the builder's Publish); between devices, the server's
  deploy guard. Parts of a site the server stored at its last publish are not sent again (in memory, `collection-publish.ts`):
  with 124 events, one changed title sends 11 of 272.
- Nothing runs while the organiser is away: a change made by WoCo (a takedown) or a page an organiser never comes back
  to waits for their next visit.

They are separate because they fail differently. Publishing is a data write and is cheap to
retry; deploying uploads megabytes and touches the gateway. Splitting them means a failed deploy
does not lose the site.

**A passkey removal redeploys every site and event page (#186).** Their pointer feeds are signed by
the organiser's content-feed signer, which a removed passkey still holds - so a removal republishes
each under the account's NEW signer, redeploys it, and re-points its woco.eth name (holder-signed on
this device, only for the label in the organiser's own copy and the deploy it just signed). Custom
domains linked here follow the deploy; anything else pointing at the old feed is the organiser's to
update. See `docs/IDENTITY_AND_KEYS.md`.

The creator-directory upsert is **fire-and-forget on both steps** — a failure there is non-fatal,
because "your site exists but is missing from your list" is recoverable and "your site did not
publish" is not.

Write endpoints use the same EIP-712 session delegation as events, and the owner is stamped
**server-side from the verified parent address** — never from the request body.

**Whose a site is comes from its id, not from a record.** A site id is
`s2-{nonce}-{tag}`, the tag being 20 bytes of keccak256 over a fixed label, the owner's account
address and the nonce (`@woco/shared` `site/site-id.ts`; the format is frozen). Publish, deploy,
event add and remove, and the custom-domain bind check the id against the verified account
before any Swarm read (`lib/site/site-owner-rule.ts`), so a pointer that is lost or reads as
absent cannot hand a site to the next caller, and the owner can always write it again. The
builder gives a draft its id at the first signed-in save (`builder/owned-site-id.ts`); the id
is a placeholder until then.

Ids made before this are random and prove nothing. Three test sites are kept by a closed list
in `site-owner-rule.ts`; any other old id answers 409 `SITE_ID_RETIRED` on every write. An id
is bound to one account: moving a site to another account is not possible.

The read still matters for the rest: one that cannot answer refuses (503) rather than letting
a write be built on a state nobody could read (#181), and the event and domain routes answer
404 for a site that was never published.

**Who may save, upload a logo, deploy or add an event to a site:** a Stripe-verified organiser -
checked on every gateway, before anything is stored or read (`websiteStorageRefusal()`, owner
decision 2026-10-02). Taking an event off a site stays open, like removing a contact. The
router's free-hosting check alone covered only the Etherna fallback, which left the WoCo gateway
path open. An owner's own live Etherna batch used to let an unverified account past; since
2026-12-15 it does not. The builder always targets the Etherna gateway; the gateway picker is
gone (#617, #618).

**Designing needs neither Stripe nor an account** (owner 2026-12-28, replacing the 2026-12-15 lock
on the builder). Until a verified organiser publishes, WoCo stores nothing: each design is its own
entry in the browser, filed per account (`builder/site-drafts.ts`), and added photos wait in
IndexedDB under a `held:` reference (`builder/held-photos.svelte.ts`). A design made signed out goes
to the account that signs in next. Publish asks for Stripe before any passkey sheet, uploads the
held photos, then saves. `BuilderStripeGate.svelte` is a notice while they design, not a lock.

**Hand editing happens on the preview** (`multi-site.html?edit=1`, framed beside the editor; full
screen on a phone). `layout/edit-layer.ts` turns drags, typing and dropped photos into a `SiteEdit`
message; the builder applies it (`layout/site-edit.ts`), records it for undo (`builder/history.ts`,
the whole design) and sends the new design back. The preview never changes the design itself. On the
live app it is on ANOTHER origin (the deploy's `<base>` points at the gateway): only messages cross,
photos are sent as pictures, and both sides check who is speaking (`builder/preview-windows.ts`).
Test builder work with page and frame on two origins. The design reaches the preview by message
only: a published page draws the config baked into it and never one from browser storage, which
other pages on a gateway origin can write.

**A new section or item kind ships in this order:** the server, a site runtime release, then the app.
The app first would let someone publish a page on a runtime that draws nothing for it.

**The settings themselves are the owner's own feed**, so they can change without that check (the
generic relay, or the owner's own stamp). What the server DOES with them therefore holds the rule
itself (2026-12-28): the contact form (`POST /api/sites/:id/contact`) mails only while the site's
owner is verified now, on the stored Stripe verdict (charges and payouts; a public route never
calls Stripe), and answers a lapsed or unknown owner exactly as a site without a form. It mails
one plain address only (an allowlist of what SES takes: ASCII local part, letter-digit-hyphen
domain labels, an internationalised domain converted), at most 50 messages a day per inbox
however many sites name it (a `+tag` and Gmail's dots count as the same inbox), 100 a day over all
of one owner's sites, and 3 per visitor per 15 minutes. A ticket email's Reply-To is the
site's contact address only when it passes the same check (`lib/email/plain-address.ts`).
Unchanged on purpose: display reads (the privacy notice page, `GET /api/sites/:id`), and the
ticket theme, which is bound to the event's own seller. Not yet done: confirming that a form's
address belongs to someone who asked for the mail (an emailed link, the standard practice).

---

### Sending a finished website to somebody

"Send to someone" turns the design on screen into a link (`#/creator/sites/sent/<secret>`). Opened anywhere, it
becomes a design on that device, photos included, and that person publishes it from their own account.

- **What goes:** the closed list in `packages/shared/src/site/sent-site.ts`: template, theme, menu, pages, events sold
  on other sites, and the photos. Never the sender's WoCo events, domain, name or contact address.
- **Sealed in the sender's browser.** The link's secret gives the id the pieces are kept under and the AES-256-GCM key
  (`sent-site-keys.ts`); the server only sees the id. The design goes last, so one that stopped half way opens nowhere.
- **Read as if a stranger wrote it:** every field is rebuilt from known ones, and a photo is kept only when its first
  bytes say it is a picture (never an SVG).
- **Server:** `routes/sent-sites.ts` + `lib/sent-site/store.ts`. Stripe-verified senders only, kept 30 days, turned off by
  the sender or an operator, and not served while the sender's account is blocked.
- **Opening publishes nothing.** Somebody with a website online can put the design in its place: it keeps its address and
  events and takes the design's look, name and pages, and people see the old ones until Publish (`site-copies.ts`).
  From then on the link leads to that website's draft. Publish asks which it is for before it makes a second website.
  Changes to that website that were not online are kept apart as a design, which can be put back on it.

**Need a hand?** (`NeedHand.svelte`, `routes/help.ts`) asks us for help, signed in or not, with a phone number or an email
address, and can send the website along the same way. Nobody can open that one until the request arrives, and then only
with a key that goes to our own inbox: otherwise anybody could host pictures here without an account.

**Changes that are not online.** A published website opened from "Your websites" shows what was changed on this device
and never published, says so, and offers the way back to what is online. The draft remembers which events it has seen
online, so one put on the website since from elsewhere joins it, and one taken off here stays off. Every Publish of a
website that is online reads its events first, and stops if it cannot.

## 4. Feeds

| Topic | Holds |
|---|---|
| `woco/site/config/{siteId}` | The `Site` JSON |
| `woco/site/pages/{siteId}` | The pages array — **split from config** to stay under one 4096-byte chunk |
| `woco/site/{siteId}/events` | `SiteEventsIndex` |
| `woco/site/creator/{address}` | The creator's site directory: page 0 + one overflow blob (#950, `SWARM_DATA_MODEL.md` §2) |
| `woco-multisite-{siteId}` | The per-site pointer → latest deployed collection hash |
| `woco-site-{eventId}` | The same kind of pointer for a single-event page, owned by the organiser's feed signer (#614) |

Derived in `packages/shared/src/site/topics.ts`, centralised so the server (writer) and the
deployed-site runtime (reader) cannot disagree about a string.

The platform-written pages (pointer, legacy config/pages, events index) are stamped where the site
lives - Etherna - so they expire with the content they anchor (`siteFeedDest()`, #48). The creator
directory is a platform feed on the WoCo batch.

**`woco-multisite-{siteId}` is different from the others.** It is a *real* bee sequence feed, not
one of our SOC content feeds, because gateways must resolve it via `/bzz/{feedManifestHash}` —
which is what a custom domain or an ENS contenthash points at. So its updates use bee's own
identifier scheme (`beeFeedUpdateIdentifier`), not `contentFeedSocIdentifier`. Client-owned sites
sign those updates with the owner's feed signer; legacy sites are platform-signed. Background:
[SWARM_DATA_MODEL.md § A SOC is immutable](./SWARM_DATA_MODEL.md#2-a-soc-is-immutable--so-how-is-a-feed-mutable).

---

## 5. Reading

**"My sites"** — `GET /api/sites/mine` reads the creator's Swarm directory. `localStorage`
`woco:my-sites` is a write-through cache seeded for instant paint; **the API is truth.**

> Route order matters: `GET /mine` must be registered **before** `GET /:id` in Hono, or "mine"
> matches as a siteId.

**Events on a deployed site** — `GET /api/sites/:id/events-full`, bundled into one response, with
three cache layers:

| Layer | Window |
|---|---|
| Server (`lib/site/site-events-list.ts`) | 5 minutes, then answered at once for a day while it is read again |
| HTTP / CDN edge | `max-age=30, stale-while-revalidate=60` |
| Client (`cache.ts` → `SITE_EVENTS`) | 2 hours, stale-while-revalidate |

Preview mode skips the cache.

The server's copy may live for a day only because everything that changes a list drops it: a write
of the site's index, an event this server creates, edits, deletes or confirms on chain, an event
its organiser signs in the browser and sends through `/api/swarm/soc`, and a change of the
organiser's keys. **A new way to change an event must do the same.** A list missing an event that
could not be read never replaces a whole one, and a list that cannot be read is a 503, never "no
events". Cancelled events are filtered on every answer; tickets left are never in it.

**A single event's details** (`GET /api/events/:id`, what an event page asks for) are kept the same
way and dropped by the same changes (`lib/event/event-details.ts`), for every event whose organiser
this server recorded at create. Both are read a minute after a start and twice a day after, for
everything published, so a page nobody has opened for days is still answered at once.

A deployed site does therefore reach the API for *events* — the pages themselves need no server,
but a live event list is live data.

---

## 6. Hosting, quota and addressing

Sites are stored on Etherna: on the owner's own Etherna batch when they have a live one, else on
the shared Etherna platform batch as **free hosting** (Stripe-verified organisers only, while
`FREE_HOSTING` is on - the default). Free hosting has a **100 MB quota per owner**
(`FREE_HOSTING_QUOTA_BYTES`), counted as each site's latest-deployment bytes
(`.data/storage-ledger.json`); over it, the deploy answers 413. Only free-hosted bytes count;
superseded refs stay in the ledger because they are still the garbage-collection record, but they
are not re-charged. A dead platform batch refuses the deploy (503, #610) rather than stamping into
a void.

Since #1032 a site is ~3 KB of its own objects (the runtime it links is the platform's storage,
recorded as `links` in the ledger), so the quota is no longer spent on runtime copies.

Addressing options, in ascending order of niceness:

```
<gateway>/bzz/<contentHash>/     the raw collection - changes on every deploy; never shown to users
<label>.woco.eth.limo            a woco.eth name (Domain tab), pointed at the feed manifest
a custom domain                  see SEO_PLAN.md
```

On a gateway path a page shares its origin with everything that gateway serves, so a site page
there keeps its browser storage in memory (`components/site/shared-origin-storage.ts`, first import
of both site entry points) and an event page restores no sign-in unless signing in is offered
there. What that costs, on gateway paths only: no event cache, no hold or quantity remembered
across a reload or a Stripe return.

A sub-ENS name is pointed once, at bind, by the holder's own signature; it follows the feed
manifest, so later publishes need no chain write and no prompt
([SUBENS_IDENTITY.md](./SUBENS_IDENTITY.md)). A publish shows at the name after about 5 minutes
(files spread from Etherna, then eth.limo's 300 s cache; #613, #624). eth.limo holds wildcard
certificates for `*.woco.eth.limo`, so a new name has no first-open certificate wait.

SEO metadata (`siteDescription`, `og:*`, `twitter:card`, with `ogImage` set to the logo's Swarm
ref) is injected at **deploy** time; `MultiSiteApp` then updates the meta description per page at
runtime. The `<title>` (brand name; an event page's event title) and, for a page published under a
WoCo name, `<link rel="canonical">` to that name's address are deploy-time too (#70). The name is
a render input on both sides, never a chain read, so the admission rebuild stays deterministic -
see SEO_PLAN.md.

### Runtime releases (#1032)

A site does not carry the runtime (~9 MB); it links a release. The runtime is published ONCE per
release (`node scripts/publish-site-runtime.cjs`, real repo, clean main): one upload, erasure-coded,
to the releases batch on Etherna (`RELEASE_BATCH_ID` in `scripts/.env`, a batch of its own, and the
one the server's `postage.releases` alarm watches - the script refuses any other). When it fills, a
new one is bought and the next release goes there; the old batch is kept alive until the pages on its
releases have been republished, or those releases have been stored again on the new batch. Until
then the old batch stays in the server's `RELEASE_BATCH_ID`, which takes a comma-separated list, so
the alarm keeps watching it. The script keeps each release under `RELEASE_ARCHIVE_DIR`: the tar as
uploaded and the settings it was uploaded with. The same tar uploaded to Etherna again with the same
settings landed at the same addresses (measured 2026-11-20; the storing node's file-type table is
part of that, and is not ours). No tool does that second upload yet.

Before anything builds on a release the script checks the stored manifest against the build, that
every file larger than one chunk is erasure-coded at the level asked for, that a website and an event
page build on it with the shared builders, and that every file reads back as built through our own
gateway and through Etherna's. Etherna answers an upload minutes before our bee can fetch it (up to
six for a 9 MB runtime, 2026-11-20), so the reads through our gateway wait up to 20 minutes for an
upload the same run made. `--hold` stops there: the release is stored and checked, and the app
and the server still build on the previous one. `--release-held` checks it again and makes it the
latest. A signed descriptor
(`packages/shared/src/site/runtime-release.ts`) is written to the `woco-site-runtime-v1` feed under
the frontend deploy key. The server reads the latest descriptor (`GET /api/sites/runtime`,
`/api/health` `siteRuntime`), checks the update's signature itself, and never accepts a lower
version than `.data/site-runtime-high-water.json` records.

**One release, both runtimes (descriptor v2, slice 5).** A release carries websites
(`dist-multisite`, line `site`, index `multi-site.html`) AND single-event pages (`dist-site`, line
`eventPage`, index `site.html`), built from one commit; the parser refuses a release missing either,
so a page can never be left on old code while sites move on. Kits per line:
`GET /api/sites/runtime/kit/:store` (websites) and `GET /api/site/runtime/kit/:store` (event pages).
Order when the format changes: merge, publish the release from main (the running server reads a
newer format as malformed and keeps its release), then deploy the server.

**Every site is browser-built (slices 3-4).** The builder fetches `GET /api/sites/runtime/kit/{woco|etherna}` (the store's
release root node + template), renders the site with the shared render, and lays out a collection
that copies the release's `/`, `assets/`, `icons/` and `logo.png` fork records and adds its own
`multi-site.html` + `manifest.json` (`@woco/shared/site/collection`, loaded only on publish): six
objects, ~3 KB, encoded exactly as bee encodes a `/bzz` upload. It sends them with the deploy; the
server rebuilds from its own copy of the release and stores them (`/bytes`, each at the computed address: redundancy 1
for a part of one chunk, which keeps its address and gains two replicas, 0 for a larger one) only if byte-identical, else 409 `COLLECTION_MISMATCH` (shown as an error) or
`RUNTIME_RELEASE_CHANGED` (the builder rebuilds once on the new release). A deploy with no build
(an app from before) is refused 400 `CLIENT_BUILD_REQUIRED`; the server keeps no runtime copy. The
response says `runtimeVersion`, which the creator directory entry also carries; My Sites shows
"Update ready" on a site behind the latest release. Every `deploySite` caller (builder, key-rotation
redeploy, shop editor) builds in the browser. The storage ledger records the linked release root
(`links`) so a re-stamp of the owner's site stops there. A linked site depends on the platform's
release batches (core on our bee, `ETHERNA_PLATFORM_BATCH` on Etherna) for its runtime, even when
the site itself is on the owner's batch: both are in the `postage` health alarms.

**Single-event pages (slice 5).** Same rails on the `eventPage` line, Etherna only. The builder asks
`GET /api/site/:eventId/page-config` (creator only) for the exact config the server bakes (its own
API base, Etherna, the feed signer pinned at create) and a suggested head (the event's title and
image), builds on `GET /api/site/runtime/kit/etherna` (`buildEventPageCollection`: the release's
shared forks + its own `manifest.json` and `site.html`, five objects, ~2.6 KB) and sends the build
with the head it rendered. The server checks the head's format only (`parseEventPageHead`; the event
is the organiser's own signed data, so it reads nothing of it to admit), rebuilds from its own config
and stores only an identical build. The browser signs the page feed's update over the root node it
built itself (the response no longer carries a root chunk). No build = 400 `CLIENT_BUILD_REQUIRED`.

**The event is in its page** (`site/event-page-details.ts`), twice: as plain words where the page will
draw itself, for a crawler and for a visitor while the script loads, and as data in `SITE_CONFIG`
(`eventPage`) that the page draws from at once. An app that renders it asks `page-config?details=1`;
the server projects the event to final display values (dates in UK time with the zone named, prices in
words), so nothing two builds could work out differently runs in the render. Only a runtime release
carrying `EVENT_DETAILS_MARK` gets it; on an older one the page is what it was. An event that does not
fit the limits gets a page with its head only, never half an event.

- The copy is what was true at publish. The page asks for the live event straight away and shows that
  instead. **Nobody buys from the copy**: a ticket type chosen before the live event arrives is
  remembered and opens when it does. If the server cannot be reached the event stays up and the buy
  box says tickets cannot be loaded. It is taken down only when the server says the event was deleted
  (404 with code `EVENT_GONE`), not on a plain "not found", which can be a read that did not get through.
- Tickets left are read from the chain by the page itself (`getEvent` on the ledger), beside our
  server's `claim-status`; the smaller number shows. Where each ticket type sells is in the page, and
  the server refuses a page that names anything but its own registration record.
- The stylesheet link sits below the page's root (`vite-plugins/words-first.ts`), so the words, which
  bring their own few lines of style, do not wait for it. The script does (`site-main.ts`): Safari
  would run it before the stylesheet is there.

---

## 7. Related

- [ARCHITECTURE.md](./ARCHITECTURE.md) — where this sits in the system
- [SWARM_DATA_MODEL.md](./SWARM_DATA_MODEL.md) — chunks, feeds, the gateway whitelist
- [SEO_PLAN.md](./SEO_PLAN.md) — **authoritative** on SEO and custom domains
- [SITE_EVENTS_CLIENT_SIGNED_HANDOVER.md](./SITE_EVENTS_CLIENT_SIGNED_HANDOVER.md) — why site
  events are client-signed
- [MULTI_PAGE_SITE_BUILDER.md](./MULTI_PAGE_SITE_BUILDER.md) — the original design record
