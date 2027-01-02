<!--
  CreatorHome — the /creator landing, the organiser dashboard.
  Opens on the one thing that needs the organiser next (NextStepCard, decided
  by next-step.ts), then what is running: events, websites, audience, account
  safety and names, then the tools that live elsewhere.
-->
<script lang="ts">
  import type { EventDirectoryEntry, SiteDirectoryEntry, ShopDirectoryEntry, BackupInventoryEntry } from "@woco/shared";
  import { FEATURES } from "@woco/shared";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { getMyEventsSWR, getMySitesSWR, getMyShopsSWR } from "../../api/creator-cache.js";
  import { getStripeAccountStatus } from "../../api/stripe.js";
  import { getMarketingListSummary } from "../../api/marketing.js";
  import { isSessionInvalid } from "../../api/errors.js";
  import type { OwnedSubEnsName } from "../../api/sub-ens.js";
  import { profileLabel } from "../../sub-ens/roles.js";
  import { NAMES_LIST_IS_OWN, ownNames } from "../../sub-ens/own-names-source.js";
  import { addOwnName, restartOwnNames } from "../../sub-ens/claim-name.js";
  import { gate } from "../../attendee/gate/gate.svelte.js";
  import OwnedNamesList from "../builder/OwnedNamesList.svelte";
  import DiscardNameDialog from "../builder/DiscardNameDialog.svelte";
  import StripeConnectModal from "../dashboard/StripeConnectModal.svelte";
  import { discardPlanFor } from "../../sub-ens/discard-availability.js";
  import { onboarding } from "./onboarding.svelte.js";
  import { organiserRole } from "../../auth/organiser-role.svelte.js";
  import { canProtectAccount } from "../../auth/backup-prompt.js";
  import { ownNoticeStatus } from "../../legal/own-notice-status.js";
  import NextStepCard from "./NextStepCard.svelte";
  import {
    nextStep,
    needsAudienceRead,
    stripeRead,
    stripeState,
    todayEvent,
    known,
    LOADING,
    UNAVAILABLE,
    type Read,
    type StripeFacts,
  } from "./next-step.js";
  import { navigate } from "../../router/router.svelte.js";
  import { onMount, onDestroy } from "svelte";
  import { isPastEvent } from "../../utils/events.js";
  import NavIcon from "../../components/nav/NavIcon.svelte";
  import ReferralConfirmBanner from "../../components/campaign/ReferralConfirmBanner.svelte";
  import ArrowRight from "lucide-svelte/icons/arrow-right";
  import ShoppingBag from "lucide-svelte/icons/shopping-bag";
  import Globe from "lucide-svelte/icons/globe";
  import CodeSquare from "lucide-svelte/icons/code-xml";
  import Webhook from "lucide-svelte/icons/webhook";
  import Wallet from "lucide-svelte/icons/wallet";
  import Banknote from "lucide-svelte/icons/banknote";
  import ShieldCheck from "lucide-svelte/icons/shield-check";
  import Layers from "lucide-svelte/icons/layers";
  import Plus from "lucide-svelte/icons/plus";
  import KeyRound from "lucide-svelte/icons/key-round";
  import Mail from "lucide-svelte/icons/mail";

  let events = $state<EventDirectoryEntry[]>([]);
  let sites = $state<SiteDirectoryEntry[]>([]);
  let shops = $state<ShopDirectoryEntry[]>([]);
  // Per-panel loading so the events panel doesn't wait for the sites Swarm
  // read (or vice versa) — each paints as soon as its own data resolves.
  let loadingEvents = $state(true);
  let loadingSites = $state(true);
  let loadingShops = $state(true);

  // A read that FAILED is not a read that came back empty (#291). Set only when
  // the panel has nothing to show, so a failed refresh never replaces a list
  // that painted from cache.
  let eventsFailed = $state(false);
  let sitesFailed = $state(false);
  let shopsFailed = $state(false);
  let ownedNames = $state<OwnedSubEnsName[]>([]);
  let loadingNames = $state(true);
  // The list could not be checked, or reads as lost: never shown as "no domains" (Fable 12-15, Q5).
  let namesProblem = $state<null | "unknown" | "stuck">(null);
  let namesBusy = $state(false);
  let namesError = $state("");
  let addLabel = $state("");
  // Discarding is offered only where it can actually work: the registry checks
  // the holder's signature, and a smart-account holder cannot answer for itself
  // on a chain it does not exist on yet (#489). `releaseRails` owns that rule.
  const discardPlan = $derived(discardPlanFor(auth.kind));
  let discarding = $state<string | null>(null);
  let backupInventory = $state<BackupInventoryEntry[]>([]);
  // The read couldn't answer (#166 item 4) — the panel must say "couldn't
  // check", never claim "No backup yet" over a fault.
  let backupsUnknown = $state(false);
  let loadingBackups = $state(true);
  let now = $state(Date.now());
  let clockTimer: ReturnType<typeof setInterval>;

  // The next-step card's reads. Each is loading, could-not-answer or answered,
  // and next-step.ts never lets a later step past one that has not answered.
  let stripe = $state<Read<StripeFacts>>(LOADING);
  /** The status read was refused for a dead session (#256): retry = sign in. */
  let stripeSessionDead = $state(false);
  let noticeConfirmed = $state<Read<boolean>>(LOADING);
  let hasProfileName = $state<Read<boolean>>(LOADING);
  let nameUnlocked = $state<Read<boolean>>(LOADING);
  let audienceCount = $state<Read<number>>(LOADING);
  let audienceAsked = false;
  let stripeModalOpen = $state(false);
  /** Re-reads the referral box after a reload, which is what follows Stripe onboarding. */
  let referralRecheck = $state(0);

  // Kernel-backed kinds can install guardian recovery (see AccountRecoverySetup.svelte
  // for the full rationale). Self-custody kinds (web3/local/coinbase) recover from
  // their own wallet, so the safety panel has nothing useful to show them.
  const canProtect = $derived(canProtectAccount(auth.kind));
  // Monotonic token to discard results from a prior sign-in / account switch.
  // Without it, an in-flight refresh from the previous identity could land
  // after sign-out (or after a new sign-in) and repopulate stale numbers.
  let loadToken = 0;

  const greeting = $derived.by(() => {
    const h = new Date(now).getHours();
    if (h < 5)  return "Working late";
    if (h < 12) return "Morning";
    if (h < 17) return "Afternoon";
    return "Evening";
  });
  const profileName = $derived(profileLabel(ownedNames));

  // Client-side split so the counts stay accurate after events end
  const upcomingEvents = $derived(events.filter(e => !isPastEvent(e, now)));

  const eventCount = $derived<Read<number>>(
    loadingEvents ? LOADING : eventsFailed ? UNAVAILABLE : known(events.length),
  );
  const step = $derived(nextStep({
    stripe,
    noticeConfirmed,
    hasProfileName,
    nameUnlocked,
    eventCount,
    audienceCount,
    importSettledOnDevice: onboarding.importSettled,
    today: todayEvent(events, now),
  }));

  function resetState(): void {
    loadToken++; // invalidate any in-flight fetches
    events = [];
    sites = [];
    shops = [];
    ownedNames = [];
    namesProblem = null;
    namesError = "";
    addLabel = "";
    backupInventory = [];
    backupsUnknown = false;
    loadingEvents = false;
    loadingSites = false;
    loadingShops = false;
    loadingNames = false;
    loadingBackups = false;
    stripe = LOADING;
    stripeSessionDead = false;
    noticeConfirmed = LOADING;
    noticeRetried = false;
    hasProfileName = LOADING;
    nameUnlocked = LOADING;
    audienceCount = LOADING;
    audienceAsked = false;
  }

  /** "Your domains": the names the chain says this account holds (`ownNames`); a read that could not answer says so. */
  function loadNames(token: number): void {
    loadingNames = true;
    // A fresh read answers for itself: an earlier add's or restart's words do not outlive it.
    namesError = "";
    const failed = (stuck: boolean) => {
      ownedNames = [];
      namesProblem = stuck ? "stuck" : "unknown";
      hasProfileName = UNAVAILABLE;
    };
    ownNames().then((res) => {
      if (token !== loadToken) return;
      if (res.status === "ok") {
        ownedNames = res.rows;
        namesProblem = null;
        hasProfileName = known(profileLabel(res.rows) !== null);
      } else failed(res.stuck === true);
    }).catch(() => {
      if (token === loadToken) failed(false);
    }).finally(() => {
      if (token === loadToken) loadingNames = false;
    });
  }

  /** "Add a name you hold": back on the list only when the chain says this account holds it. */
  async function addHeldName(): Promise<void> {
    const label = addLabel.trim().toLowerCase().replace(/\.woco\.eth$/, "");
    if (!label || namesBusy) return;
    const token = loadToken;
    namesBusy = true;
    namesError = "";
    try {
      const res = await addOwnName(label);
      if (token !== loadToken) return;
      if (res.ok) {
        addLabel = "";
        loadNames(token);
      } else {
        namesError = res.error;
        if (res.why === "stuck") namesProblem = "stuck";
      }
    } finally {
      namesBusy = false;
    }
  }

  /** "Start my list again": the person's choice, offered only for a list that reads as lost. */
  async function restartNames(): Promise<void> {
    if (namesBusy) return;
    const token = loadToken;
    namesBusy = true;
    namesError = "";
    try {
      const res = await restartOwnNames();
      if (token !== loadToken) return;
      if (res.status === "refused") namesError = res.error;
      else loadNames(token);
    } finally {
      namesBusy = false;
    }
  }

  async function loadFor(addr: string): Promise<void> {
    const token = ++loadToken;
    loadingEvents = true;
    loadingSites = true;
    loadingShops = true;
    loadingNames = true;
    loadingBackups = true;
    stripe = LOADING;
    stripeSessionDead = false;
    noticeConfirmed = LOADING;
    noticeRetried = false;
    hasProfileName = LOADING;
    nameUnlocked = LOADING;
    audienceCount = LOADING;
    audienceAsked = false;

    // Gate cached paint on a verified session: per-address localStorage must
    // not flash on screen during sign-in before EIP-712 is signed. Looks
    // phishing-adjacent, and would surface any future bug that ever writes
    // a stale entry under the current address key.
    if (!auth.hasSession) {
      const ok = await auth.ensureSession();
      if (token !== loadToken) return;
      if (!ok) {
        loadingEvents = false;
        loadingSites = false;
        stripe = UNAVAILABLE;
        stripeSessionDead = true;
        return;
      }
    }

    // SWR: paint from cache instantly, then patch with fresh data.
    const evSWR = getMyEventsSWR(addr);
    const siteSWR = getMySitesSWR(addr);
    const shopSWR = getMyShopsSWR(addr);
    if (evSWR.cached && token === loadToken) { events = evSWR.cached; loadingEvents = false; }
    if (siteSWR.cached && token === loadToken) { sites = siteSWR.cached; loadingSites = false; }
    if (FEATURES.shopAllowed && shopSWR.cached && token === loadToken) { shops = shopSWR.cached; loadingShops = false; }

    // Fire both refreshes in parallel but resolve them independently so the
    // events panel doesn't block on the sites Swarm read (or vice versa).
    // Only overwrite state with fresh data when it has items OR we never had
    // cached data — an unexpected empty response (auth/identity mismatch)
    // shouldn't wipe the last-known-good view.
    evSWR.refresh().then((fresh) => {
      if (token !== loadToken) return;
      if (fresh.data && (fresh.data.length > 0 || !evSWR.cached)) events = fresh.data;
      eventsFailed = !fresh.ok && events.length === 0;
      loadingEvents = false;
    });
    siteSWR.refresh().then((fresh) => {
      if (token !== loadToken) return;
      if (fresh.data && (fresh.data.length > 0 || !siteSWR.cached)) sites = fresh.data;
      sitesFailed = !fresh.ok && sites.length === 0;
      loadingSites = false;
    });

    // With the shop rail off (#124) /api/shops/mine answers 403, so the only
    // thing this read could produce is a "couldn't load your shops" panel about
    // a feature that does not exist. Skip the request outright rather than
    // render its failure; `loadingShops` is settled so nothing waits on it.
    if (FEATURES.shopAllowed) {
      shopSWR.refresh().then((fresh) => {
        if (token !== loadToken) return;
        if (fresh.data && (fresh.data.length > 0 || !shopSWR.cached)) shops = fresh.data;
        shopsFailed = !fresh.ok && shops.length === 0;
        loadingShops = false;
      });
    } else {
      loadingShops = false;
    }

    // Stripe first: the status route is a live Stripe read, and it re-syncs the
    // stored "verified" flag the name unlock reads. So the unlock is asked only
    // after it lands, or a just-verified organiser would read as locked.
    getStripeAccountStatus().then((s) => {
      if (token !== loadToken) return;
      stripeSessionDead = isSessionInvalid(s);
      stripe = stripeRead(s);
      if (stripe.status === "known" && stripeState(stripe.value) === "good") {
        void gate.refresh().then((g) => {
          if (token !== loadToken) return;
          nameUnlocked = g ? known(g.gated) : UNAVAILABLE;
        });
      }
    }).catch(() => { if (token === loadToken) stripe = UNAVAILABLE; });

    // The privacy notice: nothing sells until it is confirmed. Prompt-free.
    readNoticeStatus(token);

    // Owned .woco.eth names — independent of the events/sites panels so it
    // paints as soon as it resolves.
    loadNames(token);

    // Prompt-free: reads the stored feed-signer blob, no signature. Only
    // meaningful for the kinds that can install guardian recovery.
    if (canProtect && auth.kind !== "passkey") {
      auth.getBackupInventory().then(res => {
        if (token !== loadToken) return;
        backupsUnknown = res.status !== "known";
        backupInventory = res.status === "known" ? res.backups : [];
        loadingBackups = false;
      }).catch(() => { if (token === loadToken) { backupsUnknown = true; loadingBackups = false; } });
    } else {
      loadingBackups = false;
    }
  }

  function readNoticeStatus(token: number): void {
    ownNoticeStatus().then((st) => {
      if (token !== loadToken) return;
      noticeConfirmed = st === "unknown" ? UNAVAILABLE : known(st === "confirmed");
    });
  }

  // A device whose keys were not ready could not say; ask again ONCE they are.
  // Guarded: every "couldn't say" is a fresh state value, so an unguarded retry
  // would re-run itself back to back while the read keeps failing.
  let noticeRetried = false;
  $effect(() => {
    if (noticeRetried || !auth.hasIdentitySeed || noticeConfirmed.status !== "unavailable") return;
    noticeRetried = true;
    readNoticeStatus(loadToken);
  });

  // A passkey account's backup list opens only once its keys unlock (#746 fix 1):
  // read it again then, if the first read could not say.
  $effect(() => {
    if (!auth.hasIdentitySeed || !canProtect || auth.kind === "passkey" || !backupsUnknown) return;
    auth.getBackupInventory().then((res) => {
      backupsUnknown = res.status !== "known";
      backupInventory = res.status === "known" ? res.backups : [];
    }).catch(() => {});
  });

  // The attendee-list question is asked only while it can change the card:
  // during setup (no events yet) and not already settled on this device.
  $effect(() => {
    if (audienceAsked) return;
    if (!needsAudienceRead({ importSettledOnDevice: onboarding.importSettled, eventCount })) return;
    audienceAsked = true;
    const token = loadToken;
    getMarketingListSummary()
      .then((summary) => { if (token === loadToken) audienceCount = known(summary?.count ?? 0); })
      .catch(() => { if (token === loadToken) audienceCount = UNAVAILABLE; });
  });

  onMount(() => {
    clockTimer = setInterval(() => { now = Date.now(); }, 60_000);
  });

  onDestroy(() => clearInterval(clockTimer));

  // Remember on this device that the account organises, so WoCo shows the way
  // into organiser mode. Display only — nothing is gated on it.
  $effect(() => {
    const verified = stripe.status === "known" && stripeState(stripe.value) === "good";
    if (events.length > 0 || sites.length > 0 || verified) organiserRole.mark(auth.parent);
  });

  // Drive data loading off auth.parent so sign-in, sign-out and account
  // switching all flow through the same path. Sign-out clears the panels;
  // a fresh sign-in from this screen kicks off the fetch (and the EIP-712
  // prompt it implies) without needing to navigate away and back.
  $effect(() => {
    const addr = auth.parent;
    if (!auth.isConnected || !addr) {
      resetState();
      onboarding.reset();
      return;
    }
    onboarding.loadFor(addr);
    loadFor(addr.toLowerCase());
  });

  function reload(): void {
    if (!auth.parent) return;
    referralRecheck++;
    if (stripeSessionDead) {
      void loginRequest.request().then((ok) => { if (ok && auth.parent) loadFor(auth.parent.toLowerCase()); });
      return;
    }
    loadFor(auth.parent.toLowerCase());
  }

  function openProfile(): void {
    if (!auth.parent) { void loginRequest.request(); return; }
    navigate(`/creator/profile/${auth.parent.toLowerCase()}`);
  }

  // Upcoming events sorted soonest-first
  const latestEvents = $derived(
    [...upcomingEvents]
      .sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime())
      .slice(0, 3)
  );
  const latestSites = $derived(sites.slice(0, 3));
  const latestShops = $derived(shops.slice(0, 3));

  function fmtDate(d: string | number | undefined) {
    if (!d) return "—";
    const dt = new Date(d);
    if (isNaN(dt.getTime())) return "—";
    return dt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "2-digit" });
  }

  // Non-PII provider categories from Web3Auth `typeOfLogin` → a name a person
  // recognises. Falls back to the raw category (underscores swapped for spaces)
  // for anything not in the map, so a new provider never renders blank.
  const PROVIDER_NAMES: Record<string, string> = {
    google: "Google", facebook: "Facebook", apple: "Apple", email_passwordless: "Email",
    twitter: "X (Twitter)", discord: "Discord", github: "GitHub", linkedin: "LinkedIn",
    reddit: "Reddit", twitch: "Twitch", line: "LINE", kakao: "Kakao", wechat: "WeChat",
    weibo: "Weibo", farcaster: "Farcaster",
  };

  function backupLabel(b: BackupInventoryEntry): string {
    if (b.method === "passkey") return "Passkey";
    if (b.method === "wallet") return "Crypto wallet";
    if (!b.providerLabel) return "Email or social";
    return PROVIDER_NAMES[b.providerLabel] ?? b.providerLabel.replace(/_/g, " ");
  }

  function backupAddedAgo(ms: number): string {
    const diff = now - ms;
    const hour = 3_600_000, day = 86_400_000;
    if (diff < hour) return "added just now";
    if (diff < day) return `added ${Math.max(1, Math.round(diff / hour))}h ago`;
    if (diff < day * 30) return `added ${Math.round(diff / day)}d ago`;
    if (diff < day * 365) return `added ${Math.round(diff / (day * 30))}mo ago`;
    return `added ${Math.round(diff / (day * 365))}y ago`;
  }

  const sortedBackups = $derived(
    [...backupInventory].sort((a, b) => b.addedAt - a.addedAt)
  );
</script>

{#if stripeModalOpen}
  <StripeConnectModal
    bind:open={stripeModalOpen}
    onconnected={() => { stripeModalOpen = false; reload(); }}
    onclose={reload}
  />
{/if}

<div class="dash">
  <header class="dash-head">
    <h1>{greeting}{#if profileName}, <span class="who">{profileName}</span>{/if}.</h1>
  </header>

  <ReferralConfirmBanner recheck={referralRecheck} />

  {#if !auth.isConnected}
    <section class="signin-callout card">
      <div>
        <h2>Sign in to see your dashboard</h2>
        <p>Organisers sign in with a passkey. New here? Create one in a minute and start selling tickets.</p>
      </div>
      <button class="btn btn--primary" onclick={() => loginRequest.request()}>Sign in</button>
    </section>
  {:else}
    <NextStepCard
      {step}
      onstripe={() => { stripeModalOpen = true; }}
      onstripedetails={() => navigate("/creator/payouts")}
      onretry={reload}
      onnotice={() => navigate("/creator/privacy-notice")}
      onname={openProfile}
      onimport={() => navigate("/creator/audience")}
      onskipimport={() => onboarding.skipImport()}
      onfirstevent={() => navigate("/creator/events/new")}
      ondoors={(id) => navigate(`/creator/events/${id}`)}
    />

    <section class="block" aria-label="What's running">
      <div class="work-grid">
        <!-- Events panel -->
        <div class="panel">
          <div class="panel-head">
            <span class="panel-title">
              <NavIcon name="events" size={16} />
              Events
            </span>
            <button class="link-quiet" onclick={() => navigate("/creator/events")}>
              See all →
            </button>
          </div>

          {#if loadingEvents}
            <div class="panel-empty">Loading…</div>
          {:else if eventsFailed}
            <div class="panel-empty">
              <span>Couldn't load your events. They're not lost.</span>
            </div>
          {:else if latestEvents.length === 0}
            <div class="panel-empty">
              <span>No events yet.</span>
              <button class="inline-link" onclick={() => navigate("/creator/events/new")}>
                <Plus size={14} strokeWidth={2.5} /> Create one
              </button>
            </div>
          {:else}
            <ul class="row-list">
              {#each latestEvents as ev}
                <li>
                  <button class="row" onclick={() => navigate(`/creator/events/${ev.eventId}`)}>
                    <span class="row-main">
                      <span class="row-title">{ev.title}</span>
                      <span class="row-meta mono">
                        {fmtDate(ev.startDate)} · {ev.totalTickets} ticket{ev.totalTickets !== 1 ? "s" : ""}
                      </span>
                    </span>
                    <ArrowRight size={14} strokeWidth={2.5} />
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>

        <!-- Sites panel -->
        <div class="panel">
          <div class="panel-head">
            <span class="panel-title">
              <NavIcon name="sites" size={16} />
              Websites
            </span>
            <button class="link-quiet" onclick={() => navigate("/creator/sites")}>
              See all →
            </button>
          </div>

          {#if loadingSites}
            <div class="panel-empty">Loading…</div>
          {:else if sitesFailed}
            <div class="panel-empty">
              <span>Couldn't load your websites. They're not lost.</span>
            </div>
          {:else if latestSites.length === 0}
            <div class="panel-empty">
              <span>No website yet.</span>
              <button class="inline-link" onclick={() => navigate("/creator/sites")}>
                <Plus size={14} strokeWidth={2.5} /> Build one
              </button>
            </div>
          {:else}
            <ul class="row-list">
              {#each latestSites as s}
                <li>
                  <button class="row" onclick={() => navigate("/creator/sites")}>
                    <span class="row-main">
                      <span class="row-title">{s.brandName || s.siteId}</span>
                      <span class="row-meta mono">
                        {s.deployedUrl ? "Published" : "Draft"}
                      </span>
                    </span>
                    <ArrowRight size={14} strokeWidth={2.5} />
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>

        <!-- Shops panel. Every control in it navigates into the shop rail, which
             the router refuses while the flag is off (#124) — so the whole panel
             goes, rather than leaving three buttons that land on the splitter. -->
        {#if FEATURES.shopAllowed}
        <div class="panel">
          <div class="panel-head">
            <span class="panel-title">
              <ShoppingBag size={16} strokeWidth={2.25} />
              Shops
            </span>
            <button class="link-quiet" onclick={() => navigate("/creator/shops")}>
              See all →
            </button>
          </div>

          {#if loadingShops}
            <div class="panel-empty">Loading…</div>
          {:else if shopsFailed}
            <div class="panel-empty">
              <span>Couldn't load your shops — they're not lost.</span>
            </div>
          {:else if latestShops.length === 0}
            <div class="panel-empty">
              <span>No shops yet.</span>
              <button class="inline-link" onclick={() => navigate("/creator/shops/new")}>
                <Plus size={14} strokeWidth={2.5} /> Create one
              </button>
            </div>
          {:else}
            <ul class="row-list">
              {#each latestShops as sh}
                <li>
                  <button class="row" onclick={() => navigate(`/creator/shops/${sh.shopId}`)}>
                    <span class="row-main">
                      <span class="row-title">{sh.name}</span>
                      <span class="row-meta mono">
                        {sh.productCount} product{sh.productCount !== 1 ? "s" : ""}
                      </span>
                    </span>
                    <ArrowRight size={14} strokeWidth={2.5} />
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
        {/if}

        <!-- Audience panel — marketing list lives per-organiser, not per-event.
             Static link (no load: opening the list downloads + decrypts the
             sealed blob, too heavy for the home screen). -->
        <div class="panel">
          <div class="panel-head">
            <span class="panel-title">
              <NavIcon name="audience" size={16} />
              Audience
            </span>
            <button class="link-quiet" onclick={() => navigate("/creator/audience")}>
              Open →
            </button>
          </div>
          <div class="panel-empty">
            <span>Your contact list. Import attendees and email them about your events.</span>
            <button class="inline-link" onclick={() => navigate("/creator/audience")}>
              <Plus size={14} strokeWidth={2.5} /> Import contacts
            </button>
          </div>
        </div>

        <!-- Account safety panel — only for kinds that can install guardian recovery -->
        {#if auth.kind === "passkey"}
          <!-- A passkey account backs up with another passkey or device (#746 step 5). Static on
               purpose: how many passkeys it has is a chain read plus a signed request. -->
          <div class="panel panel--safety">
            <div class="panel-head">
              <span class="panel-title">
                <ShieldCheck size={16} strokeWidth={2.25} />
                Account safety
              </span>
              <button class="link-quiet" onclick={() => navigate("/creator/account")}>Account & security →</button>
            </div>
            <div class="panel-empty">
              <span>Only one passkey? Add a backup in another password manager, so a lost phone never locks you out.</span>
            </div>
          </div>
        {:else if canProtect}
          <div class="panel panel--safety">
            <div class="panel-head">
              <span class="panel-title">
                <ShieldCheck size={16} strokeWidth={2.25} />
                Account safety
                {#if !loadingBackups && sortedBackups.length > 0}
                  <span class="armed-chip"><span class="armed-dot"></span>ARMED</span>
                {/if}
              </span>
              <button class="link-quiet" onclick={() => navigate("/protect")}>
                {sortedBackups.length > 0 || backupsUnknown ? "Manage →" : "Set up →"}
              </button>
            </div>

            {#if loadingBackups}
              <div class="panel-empty">Loading…</div>
            {:else if backupsUnknown}
              <div class="panel-empty">
                <span>Couldn't check this account's backups right now.</span>
              </div>
            {:else if sortedBackups.length === 0}
              <div class="panel-empty">
                <span>No backup yet — protect your dashboard.</span>
                <button class="inline-link" onclick={() => navigate("/protect")}>
                  <Plus size={14} strokeWidth={2.5} /> Add a backup
                </button>
              </div>
            {:else}
              <ul class="row-list">
                {#each sortedBackups as b, i (b.guardianAddress)}
                  <li class="backup-row-enter" style="animation-delay: {i * 55}ms">
                    <div class="row row--static">
                      <span class="method-badge method-badge--{b.method}">
                        {#if b.method === "passkey"}
                          <KeyRound size={13} strokeWidth={2.25} />
                        {:else if b.method === "wallet"}
                          <Wallet size={13} strokeWidth={2.25} />
                        {:else}
                          <Mail size={13} strokeWidth={2.25} />
                        {/if}
                      </span>
                      <span class="row-main">
                        <span class="row-title">{backupLabel(b)}</span>
                        <span class="row-meta mono">{backupAddedAgo(b.addedAt)}</span>
                      </span>
                    </div>
                  </li>
                {/each}
              </ul>
              <button class="inline-link backup-add-another" onclick={() => navigate("/protect")}>
                <Plus size={14} strokeWidth={2.5} /> Add another backup
              </button>
            {/if}
          </div>
        {/if}

        <!-- .woco.eth domains panel -->
        <div class="panel panel--wide">
          <div class="panel-head">
            <span class="panel-title">
              <Globe size={16} strokeWidth={2.25} />
              Your domains
            </span>
          </div>

          {#if loadingNames}
            <div class="panel-empty">Loading…</div>
          {:else if namesProblem === "stuck"}
            <div class="names-stuck">
              <p class="names-stuck-title">Your list of domains can't be read just now.</p>
              <p class="panel-note">
                This can clear by itself, so try again first. If it keeps happening, start your list again: it
                keeps every domain we can still find that's yours, and you can add any others back afterwards - your
                domains stay yours either way.
              </p>
              <div class="names-stuck-actions">
                <button class="inline-link" onclick={() => loadNames(loadToken)} disabled={namesBusy}>Try again</button>
                <button class="inline-link" onclick={restartNames} disabled={namesBusy}>
                  {namesBusy ? "Starting again…" : "Start my list again"}
                </button>
              </div>
            </div>
          {:else if namesProblem === "unknown"}
            <div class="panel-empty">
              <span>Couldn't check your domains just now.</span>
              <button class="inline-link" onclick={() => loadNames(loadToken)}>Try again</button>
            </div>
          {:else if ownedNames.length === 0}
            <div class="panel-empty">
              <span>No <span class="mono">.woco.eth</span> domains yet.</span>
              <button class="inline-link" onclick={openProfile}>
                <Plus size={14} strokeWidth={2.5} /> Claim one
              </button>
            </div>
          {:else}
            <OwnedNamesList
              state="ready"
              names={ownedNames}
              ondiscard={discardPlan.available ? (label) => discarding = label : undefined}
            />
            {#if !discardPlan.available && discardPlan.reason}
              <p class="panel-note">{discardPlan.reason}</p>
            {/if}
          {/if}
          {#if NAMES_LIST_IS_OWN && !loadingNames && namesProblem === null}
            <!-- A domain this account holds that the list misses (claimed on another device mid-change, or left
                 off a list started again): back on the list once the chain says it is this account's. -->
            <form class="name-add" onsubmit={(e) => { e.preventDefault(); void addHeldName(); }}>
              <label class="panel-note" for="name-add-input">Hold a domain that isn't listed? Add it here.</label>
              <div class="name-add-row">
                <input
                  id="name-add-input"
                  class="name-add-input mono"
                  bind:value={addLabel}
                  placeholder="yourname"
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck="false"
                />
                <span class="mono name-add-suffix">.woco.eth</span>
                <button type="submit" class="inline-link" disabled={namesBusy || !addLabel.trim()}>
                  {namesBusy ? "Adding…" : "Add"}
                </button>
              </div>
            </form>
          {/if}
          {#if namesError}
            <p class="panel-note panel-note--error" role="alert">{namesError}</p>
          {/if}
        </div>
      </div>
    </section>
  {/if}

  <section class="block">
    <header class="block-head">
      <h2>More tools</h2>
    </header>

    <div class="tools-grid">
      <button class="tool" onclick={() => {
        if (upcomingEvents[0]) navigate(`/event/${upcomingEvents[0].eventId}/embed`);
        else navigate("/creator/events");
      }}>
        <CodeSquare size={20} strokeWidth={2.25} />
        <div>
          <span class="tool-label">Embed widget</span>
          <span class="tool-desc">Sell tickets on any website.</span>
        </div>
      </button>

      <button class="tool" onclick={() => {
        if (upcomingEvents[0]) navigate(`/creator/events/${upcomingEvents[0].eventId}`);
        else navigate("/creator/events");
      }}>
        <Webhook size={20} strokeWidth={2.25} />
        <div>
          <span class="tool-label">Webhooks</span>
          <span class="tool-desc">Send attendee data to your own systems. Set per event.</span>
        </div>
      </button>

      <button class="tool" onclick={() => navigate("/creator/objects")}>
        <Layers size={20} strokeWidth={2.25} />
        <div>
          <span class="tool-label">Objects</span>
          <span class="tool-desc">Every ticket you've issued, by event.</span>
        </div>
      </button>

      <button class="tool" onclick={() => navigate("/creator/payouts")}>
        <Banknote size={20} strokeWidth={2.25} />
        <div>
          <span class="tool-label">Payouts</span>
          <span class="tool-desc">What you've earned, and when it lands.</span>
        </div>
      </button>

      <button class="tool" onclick={() => navigate("/creator/privacy-notice")}>
        <ShieldCheck size={20} strokeWidth={2.25} />
        <div>
          <span class="tool-label">Privacy notice</span>
          <span class="tool-desc">What attendees see about how you use their details.</span>
        </div>
      </button>

      <button class="tool" onclick={openProfile}>
        <Wallet size={20} strokeWidth={2.25} />
        <div>
          <span class="tool-label">Payments</span>
          <span class="tool-desc">Your Stripe account and wallet.</span>
        </div>
      </button>

    </div>
  </section>
</div>

{#if discarding}
  <DiscardNameDialog
    label={discarding}
    onclose={() => discarding = null}
    ondiscarded={(label) => { ownedNames = ownedNames.filter((n) => n.label !== label); }}
  />
{/if}

<style>
  /* ── Layout ─────────────────────────────────────────────────────── */

  .dash {
    max-width: 1100px;
    margin: 0 auto;
    padding: 0 1.25rem 4rem;
  }

  /* ── Header ───────────────────────────────────────────────────── */

  .dash-head { padding: 1.25rem 0 1.75rem; }
  .dash-head h1 {
    font-size: clamp(1.875rem, 4vw, 2.5rem);
    line-height: 1.05;
    letter-spacing: -0.035em;
  }
  .who { color: var(--text-secondary); }

  /* ── Sign-in callout (only when logged out) ─────────────────────── */

  .signin-callout {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 1rem;
    align-items: center;
    padding: 1.25rem;
    margin-bottom: 2.5rem;
  }
  .signin-callout h2 { font-size: 1.125rem; margin: 0; }
  .signin-callout p { color: var(--text-muted); margin: 0.25rem 0 0; font-size: 0.875rem; }
  @media (max-width: 560px) {
    .signin-callout { grid-template-columns: 1fr; }
  }

  /* ── Section block ──────────────────────────────────────────────── */

  .block {
    margin-bottom: 3rem;
  }
  .block-head {
    margin-bottom: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .block-head h2 {
    font-size: 1.375rem;
    margin: 0;
    letter-spacing: -0.025em;
  }
  /* ── Your work ──────────────────────────────────────────────────── */

  .work-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }
  @media (max-width: 720px) {
    .work-grid { grid-template-columns: minmax(0, 1fr); }
  }
  .panel--wide { grid-column: 1 / -1; }
  .panel {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1rem 1rem 0.5rem;
  }
  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 0.75rem;
    border-bottom: 1px solid var(--border);
    margin-bottom: 0.5rem;
  }
  .panel-title {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-family: var(--font-mono);
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: var(--text);
  }
  .link-quiet {
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    color: var(--text-muted);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    transition: color var(--transition);
  }
  .link-quiet:hover { color: var(--accent); }

  .row-list { list-style: none; padding: 0; margin: 0; }
  .row {
    display: grid;
    grid-template-columns: 1fr auto;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    padding: 0.75rem 0.5rem;
    text-align: left;
    border-radius: var(--radius-sm);
    color: var(--text);
    transition: background var(--transition), color var(--transition);
  }
  .row:hover { background: var(--bg-surface-hover); color: var(--accent); }
  .row-main { display: flex; flex-direction: column; gap: 0.125rem; min-width: 0; }
  .row-title {
    font-size: 0.9375rem;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row-meta {
    font-size: 0.6875rem;
    color: var(--text-muted);
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }

  .panel-note {
    margin: 0.5rem 0 0;
    font-size: 0.75rem;
    line-height: 1.45;
    color: var(--text-muted);
  }

  .panel-empty {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 1.25rem 0.5rem;
    color: var(--text-muted);
    font-size: 0.875rem;
  }
  .inline-link {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--accent);
    background: none;
    border: none;
    padding: 0;
    transition: color var(--transition);
  }
  .inline-link:hover { color: var(--accent-hover); }
  .inline-link:disabled { opacity: 0.55; cursor: default; }

  .panel-note--error { color: var(--error); }
  .names-stuck {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.5rem;
    padding: 1rem 0.5rem;
  }
  .names-stuck-title {
    margin: 0;
    font-size: 0.875rem;
    color: var(--text);
  }
  .names-stuck .panel-note { margin: 0; }
  .names-stuck-actions { display: flex; gap: 1rem; }
  .name-add {
    margin-top: 0.75rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--border);
  }
  .name-add label { display: block; margin: 0 0 0.375rem; }
  .name-add-row {
    display: flex;
    align-items: center;
    gap: 0.375rem;
  }
  .name-add-input {
    flex: 1 1 auto;
    min-width: 0;
    padding: 0.375rem 0.5rem;
    font-size: 0.8125rem;
    color: var(--text);
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .name-add-input:focus { outline: none; border-color: var(--accent); }
  .name-add-suffix { font-size: 0.8125rem; color: var(--text-muted); }

  /* ── Account safety panel ──────────────────────────────────────── */

  .panel--safety { position: relative; overflow: hidden; }
  .panel--safety::before {
    content: "";
    position: absolute; inset: 0 0 auto 0; height: 2px;
    background: linear-gradient(90deg, var(--accent), transparent 70%);
    opacity: 0.7;
  }

  .armed-chip {
    display: inline-flex; align-items: center; gap: 0.3rem;
    margin-left: 0.15rem;
    padding: 0.1rem 0.4rem 0.1rem 0.3rem;
    font-size: 0.5625rem; font-weight: 700; letter-spacing: 0.14em;
    color: var(--accent);
    border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
    border-radius: 2px;
    text-transform: none;
  }
  .armed-dot {
    width: 0.3rem; height: 0.3rem; border-radius: 50%;
    background: var(--accent);
  }

  .row.row--static {
    grid-template-columns: auto 1fr;
    cursor: default;
  }
  .row.row--static:hover { background: none; color: var(--text); }

  .method-badge {
    display: inline-flex; align-items: center; justify-content: center;
    width: 1.75rem; height: 1.75rem; flex-shrink: 0;
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    color: var(--text-muted);
    transition: border-color var(--transition), color var(--transition);
  }
  .method-badge--passkey { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); }
  .method-badge--wallet { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); }
  .method-badge--email { color: var(--text-secondary); }

  .backup-row-enter { animation: backup-row-rise 0.4s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
  @keyframes backup-row-rise {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .backup-row-enter { animation: none; }
  }

  .backup-add-another { padding: 0.5rem; }

  /* ── Tools ──────────────────────────────────────────────────────── */

  .tools-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 0.625rem;
  }
  .tool {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.75rem;
    align-items: start;
    padding: 1rem;
    text-align: left;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    color: var(--text-secondary);
    transition: border-color var(--transition), color var(--transition), background var(--transition);
  }
  .tool:hover { border-color: var(--accent); color: var(--text); background: var(--bg-surface); }
  .tool > :global(svg) { color: var(--accent); margin-top: 0.125rem; }
  .tool > div { display: flex; flex-direction: column; gap: 0.125rem; }
  .tool-label { font-size: 0.875rem; font-weight: 600; color: var(--text); }
  .tool-desc { font-size: 0.75rem; color: var(--text-muted); }

</style>
