/**
 * Platform-wide feature flags. Compile-time constants — flipping these
 * changes both client UI defaults and server validation in lock-step so
 * an old client can't bypass a closed feature via the API.
 */
export const FEATURES = {
  freeEventsAllowed: false,
  // Deferred to #41, not deleted. The crypto rail is half-built: payment verifies
  // on-chain but the ticket mints Swarm-only (claims.ts has no on-chain branch),
  // so crypto buyers get a weaker "ledger" verdict at the door and stay platform-
  // signed. De-platforming it needs events to register with a real priceBaseUnits
  // (today 0n) + a client-side payAndClaimWithPermit flow. Off for launch so the
  // half-rail is unreachable; flip back on with that work. Gates UI + server
  // validation in lockstep — an old client can't offer crypto past the API.
  cryptoPaymentsAllowed: false,
  // The MCP agent-commerce rail (/api/agent/quote + /buy): an agent draws USDC under a
  // spend permission the user signed on-chain. Was ON as a deliberate "opt-in, so the
  // blast radius is zero" call; turned OFF because the blast radius stopped being zero:
  // it minted through the v1 Swarm rail, which could charge the buyer and mint nothing.
  // That rail is now DELETED — settleAgentTicketPurchase refuses outright (see
  // lib/agent/spend-authority.ts). Turn on with a v2 on-chain mint path, not before.
  agentCommerceAllowed: false,
  // The shop rail: catalog, POS, tap-to-pay, shop Stripe checkout, and the USDC
  // draw the server performs as the spender against a permission the customer
  // signed on-chain (lib/shop/spend-permission.ts, SHOP_SPENDER_SECRET). Launch
  // ships events, not shops, and a live money path needs a kill switch that is
  // not a code change — so this gates the client routes AND the whole
  // /api/shops router in lockstep, and an old client cannot reach the rail.
  //
  // ONE ASYMMETRY, decided rather than overlooked: a deployed organiser site
  // bakes this constant into its multisite bundle at publish time, so flipping
  // it does NOT reach an already-published site until that site is re-published.
  // For those sites the SERVER gate is the authoritative one — their order
  // screen calls /api/shops/*, which refuses. Flip to true with the shop launch
  // plus a server deploy, not before.
  shopAllowed: false,
  // Coinbase Smart Wallet login. OFF for launch (#173, owner decision
  // 2026-08-04): CSW is a smart account, so its ERC-1271/6492 signatures are
  // not byte-reproducible (6492-wrapped before deployment, bare 1271 after —
  // definitional, not a quirk), and identity seed + content feeds are
  // sign-to-derive. Feeds already park CSW; the seed does not, so a CSW user's
  // ticket-signing and dashboard-decryption identity forks on ordinary
  // logout→login. Gates in lockstep: the login button + loginCoinbase +
  // session restore (client) AND the server's 1271/6492 delegation-verify
  // path (its only intended client — pre-08209a1 Kernel delegations also
  // used it, but pre-launch those are test sessions that just re-login).
  // Turn on with the CSW escrow path (random identity seed + feed key, escrowed
  // and restored per device), after #164. Never sign-to-derive for smart
  // accounts.
  coinbaseLoginAllowed: false,
  // Browser-wallet login (MetaMask, WalletConnect - AuthKind "web3"). OFF for
  // launch (owner decision 2026-10-08, #186). A wallet account's identity seed
  // is keccak256 of ONE fixed EIP-712 signature, and a wallet signs whatever a
  // site asks: any page that gets the same signature holds that account's keys,
  // for good (the message is frozen, so nothing rotates). No change to the
  // message fixes that - only keys that do not come from a wallet signature do.
  // Also offers wallets as a recovery backup, which derives its escrow key the
  // same way. Gates in lockstep: the login and backup choices + loginWeb3 +
  // session restore (client), and the server refuses a delegation signed by its
  // own parent EOA - the authoritative half, since a published event page keeps
  // the bundle it was published with. Turn on only with wallet keys rooted
  // somewhere a site cannot ask for them (e.g. a passkey).
  walletLoginAllowed: false,
  // Recovery backups for email (Web3Auth) accounts - the Protect screen: a
  // recovery passkey, another email, or a wallet as guardian. OFF for launch
  // (owner decision 2026-10-08, #186): recovery has not been tested end to end,
  // and a backup restores the account, never a ticket (the account lists
  // tickets, but the signature the door checks exists only in the ticket email).
  // Its wallet option had the phishing weakness above and stays off either way.
  // An email user who wants a stronger account upgrades it to a passkey (#816).
  // Passkey accounts are unaffected: they back up by adding passkeys. Gates in
  // lockstep: the Protect screen, its prompts and nudges (client), and the
  // sponsorship policy refuses install-route and guardians - every op that adds
  // a backup, and also revoking a single one (unreachable while the screen is
  // off). Removing ALL backups (the route uninstall) stays paid: the upgrade to
  // a passkey does that first.
  accountBackupsAllowed: false,
  // Organiser custom sending domains. OFF for launch, for two independent
  // reasons: the production Resend key is send-only, so the Domains API 401s and
  // the panel could only ever show an error; and PRICING_AND_EMAIL.md §6 forbids
  // onboarding organiser domains on Resend at all — 2 domains each against a Pro
  // cap of 10, and migrating to SES later would make every organiser redo their
  // DNS. Turn on with the SES provider work (§14 E10), not before.
  organiserSendingDomains: false,
  // Standalone badges and drops, and ticket sales gated on holding one. OFF for
  // launch (owner decision 2026-09-13, re-confirmed 2026-09-24): a chain badge is
  // a sponsor-paid registration on the events contract, which is for events only,
  // and the certificate rail meant to carry badges cannot be presented yet
  // (gate-build.ts "cert-not-live"). The Objects page STAYS: it lists the tickets
  // of every published event. Gates the create entry points and the ticket
  // editor's gate panel AND, in lockstep, POST /api/objects and gated series at
  // event create. Checkout still ENFORCES a gate an existing series carries -
  // turning the flag off must never open a gated sale to everyone.
  badgesAllowed: false,
  // The dashboard's per-order webhook: the organiser's browser opened each order
  // and POSTed it through our server (/webhook-relay) to the organiser's endpoint -
  // the one path where our server handled attendee details in plaintext, and not
  // in the data inventory. OFF (owner decision 2026-10-31, with #965): no use in
  // the server logs since 2026-10-07, and it runs against the client-first
  // direction. Gates the dashboard panel and column AND, in lockstep, the relay
  // route, which an old dashboard could still call. The dashboard also deletes
  // the stored config: it held the endpoint's auth header in plaintext. Bring
  // back browser-direct (no relay) if organisers ask, not as it was.
  webhooksAllowed: false,
  // Allocated seating (docs/SEATING.md): the seated creation route, the buyer's seat
  // map and seat-by-seat sale. OFF until every slice there has shipped: door seat
  // check, seated checkout and mint, dashboard holds and seat moves. Gates the UI AND,
  // in lockstep, the server's seated create and seat holds.
  seatedEventsAllowed: false,
  // Private ticket receipts (woco-ops/spec-receipt-note-20261123.md): at a card sale
  // each ticket's one-time key signs a receipt only the buyer can open, and a guest's
  // ticket email carries the link that keeps it. OFF until the buyer's side ships
  // (the Keep page, the account copy): a link must never lead to a page that is not
  // there. Gates checkout's acceptance of the buyer's values AND fulfilment's signing
  // and the email link, in lockstep.
  holdingReceiptsAllowed: false,
  // Coaster credits and lap diaries (the /coaster page, the profile's Credits list,
  // verify.html and <woco-lap-count>). OFF (owner decision 2026-12-03) until the rail
  // is rebuilt for the coaster credits campaign: its lap diaries are sealed with plain
  // X25519 (lib/credits/legacy-seal.ts), and the rebuild replaces that. Gates the UI
  // AND, in lockstep, the relay's acceptance of credit and lap-diary writes and the
  // public credit counts, so an old client cannot keep writing to the rail.
  coasterCreditsAllowed: false,
  // Ticket resale: a holder puts a ticket up, the next buyer pays the organiser as for any
  // ticket, and the seller's original card payment is refunded. OFF until all of it has
  // shipped: matching and refunds, the organiser's switch, the screens, the terms, and a
  // scanner that knows a ticket can move. Gates the whole /api/resale router.
  resaleAllowed: false,
} as const;

/**
 * The lowest ticket price, in major units of the ticket's currency (£1, $1, €1 -
 * the only currencies offered). Below it Stripe's own per-card fee eats most of
 * the price, and below 34p our 1.5% fee rounds to nothing (56p at the 0.9% launch
 * rate), which checkout refuses (#645, MIN_APPLICATION_FEE_MINOR). Checked at publish, in the editor and on the
 * server, so an organiser never publishes a ticket nobody can buy.
 */
export const MIN_TICKET_PRICE = 1;

/**
 * A price as checkout will charge it. Checkout reads the number at the front of the text, so
 * "1,200" sold at 1.00 and "10,50" at 10.00: anything but plain digits is not a price.
 */
export function isTicketPrice(price: string | undefined): boolean {
  return /^\d{1,6}(?:\.\d{1,2})?$/.test((price ?? "").trim());
}

/** True when a price string is a number at or above MIN_TICKET_PRICE. */
export function ticketPriceMeetsMinimum(price: string | undefined): boolean {
  return isTicketPrice(price) && Number(price) >= MIN_TICKET_PRICE;
}

/** Minimum buyer-pays fee % (3% Stripe + 1.5% WoCo). UI snaps below this back up. */
export const BUYER_FEE_FLOOR_PCT = 4.5;

/** Default buyer-pays fee % when the toggle is first turned on. */
export const BUYER_FEE_DEFAULT_PCT = 10;

/**
 * "Cover the fees" booking fee rates: the dearest card on Stripe's UK price list
 * (international, 3.15% + 20p, checked 2026-10-19), so the organiser receives at
 * least the ticket price whatever card the buyer uses - a fee may never vary by
 * card (UK surcharge ban). Radar 0 while organisers are on Radar Lite. Each
 * ticket type stores the set it was published with; when these change, keep the
 * old set in ACCEPTED_COVER_FEE_RATES so published ticket types keep selling.
 */
export const COVER_FEE_RATES = { stripeBp: 315, stripeFixedMinor: 20, radarMinor: 0 } as const;
export const ACCEPTED_COVER_FEE_RATES: readonly { stripeBp: number; stripeFixedMinor: number; radarMinor: number }[] = [
  COVER_FEE_RATES,
];

/**
 * A resold ticket's buyer pays a booking fee that covers the second sale's card and platform fees,
 * also where the organiser pays them on their own sales or charges less (owner, 2027-01-01 and
 * 2027-01-02): a resale never costs the organiser. A setting, because a law may cap what a resale
 * may be charged.
 */
export const RESALE_BUYER_PAYS_FEE: boolean = true;

/** Stripe's standard UK consumer-card rate - the organiser-facing payout estimate. */
export const STRIPE_UK_STANDARD_CARD = { bp: 150, fixedMinor: 20 } as const;
