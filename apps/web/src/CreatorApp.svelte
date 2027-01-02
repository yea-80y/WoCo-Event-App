<script lang="ts">
  import { router, navigate, replaceRoute } from "./lib/router/router.svelte.js";
  import { auth } from "./lib/auth/auth-store.svelte.js";
  import { loginRequest } from "./lib/auth/login-request.svelte.js";
  import { canOrganise } from "./lib/auth/organiser-account.js";
  import { openAccount } from "./lib/creator/open-account.js";
  import CreatorShell from "./lib/layouts/CreatorShell.svelte";
  import EventForm from "./lib/creator/events/EventForm.svelte";
  import EmbedSetup from "./lib/creator/embed/EmbedSetup.svelte";
  import Dashboard from "./lib/creator/dashboard/Dashboard.svelte";
  import DashboardIndex from "./lib/creator/dashboard/DashboardIndex.svelte";
  import CreatorHome from "./lib/creator/home/CreatorHome.svelte";
  import SiteBuilder from "./lib/creator/SiteBuilder.svelte";
  import MultiSiteBuilder from "./lib/creator/builder/MultiSiteBuilder.svelte";
  import ProfilePage from "./lib/components/profile/ProfilePage.svelte";
  import SiteEventsManager from "./lib/creator/sites/SiteEventsManager.svelte";
  import LazyRoute from "./lib/router/LazyRoute.svelte";
  import ObjectManager from "./lib/components/object/ObjectManager.svelte";
  import AudienceScreen from "./lib/creator/audience/AudienceScreen.svelte";
  import PayoutsScreen from "./lib/creator/payouts/PayoutsScreen.svelte";
  import type { StripeAccountStatus } from "./lib/api/stripe.js";
  import { syncAudience } from "./lib/creator/audience/audience-sync.svelte.js";
  import { pageRefresh } from "./lib/creator/pages/page-refresh.svelte.js";
  import { untrack } from "svelte";
  import {
    STRIPE_REFRESH_GUARD_KEY,
    mayAutoRefreshLink,
    postStripeReturn,
    stripeReturnVariant,
  } from "./lib/creator/dashboard/stripe-return-handoff.js";

  // The shop rail is flagged off for launch (#124), and the router refuses its
  // routes while it is. Static imports would still drag the three screens — and
  // the spend-permission/USDC subtree behind them — into the creator boot chunk
  // for a feature nobody can reach, so they load on navigation instead.
  const loadMyShopsScreen = () => import("./lib/creator/shops/MyShopsScreen.svelte");
  const loadShopEditor = () => import("./lib/creator/shops/ShopEditor.svelte");
  const loadShopPosShell = () => import("./lib/creator/shops/ShopPosShell.svelte");

  const IN_APP_CREATOR = !!import.meta.env.VITE_ENABLE_INAPP_CREATOR;
  $effect(() => {
    // In its place: with an entry of its own, Back would land here and be sent on again.
    if (router.route === "create" && !IN_APP_CREATOR) replaceRoute("/site-builder");
  });

  // Opted-in ticket buyers join the organiser's list while they use WoCo
  // (audience-sync.ts) - here on the organiser home and event pages, and only on an
  // account already unlocked on this device: never a prompt. syncAudience runs at most
  // once an hour on this device; the Audience screen runs it itself.
  // These routes already make authenticated reads of their own on open (events, orders,
  // Stripe status), so the sync adds no new prompt trigger (Fable sign-off 2026-10-14).
  const AUDIENCE_SYNC_ROUTES = new Set(["creator-home", "dashboard-index", "dashboard"]);
  $effect(() => {
    if (!AUDIENCE_SYNC_ROUTES.has(router.route)) return;
    if (!auth.ready || !auth.isConnected || !auth.parent || !canOrganise(auth.doors)) return;
    if (!auth.hasSession || !auth.hasIdentitySeed) return;
    untrack(() => void syncAudience());
  });

  // Published pages that no longer say what their events say are published again (creator/pages). A change made here is
  // heard as it happens; this look, once for each account, finds one made on another device or cut off by a closed tab.
  let lookedFor: string | null = null;
  $effect(() => {
    const parent = auth.isConnected ? auth.parent : null;
    if (parent === lookedFor) return;
    lookedFor = null;
    untrack(pageRefresh.forget);
    if (!parent || !auth.ready || !auth.hasSession || !canOrganise(auth.doors)) return;
    lookedFor = parent;
    untrack(pageRefresh.soon);
  });

  let stripeStatus = $state<StripeAccountStatus | null>(null);
  let stripeStatusError = $state(false);
  let stripeStatusLoading = $state(false);

  // Read ONCE, at load: `window.opener` is not reactive, and it is at its most
  // truthful before the opener tab can go away (#508).
  const returnVariant = stripeReturnVariant(typeof window === "undefined" ? null : window.opener);
  // A tab this app script-opened has done its job once the read lands — the
  // user's session, and their unsaved form, is in the tab behind it. An
  // unverifiable read is not "all done", so it keeps the neutral heading.
  const stripeReturnHeading = $derived(
    returnVariant === "close" && stripeStatus
      ? "All done — you can close this tab and carry on where you were"
      : "Stripe Setup",
  );

  // Pages that read the account's own data the moment they open: only once its sign-in has finished, and from scratch for
  // each account, so nothing of the last one stays on screen.
  const ACCOUNT_PAGES: readonly string[] = ["dashboard-index", "dashboard", "privacy-notice-editor"];
  let openFor = $state<string | null>(null);
  $effect(() => {
    openFor = openAccount(untrack(() => openFor), { ready: auth.ready, parent: auth.parent, busy: auth.busy });
  });
  const signedOut = $derived(auth.ready && !auth.isConnected);

  $effect(() => {
    if (router.route !== "stripe-return") {
      stripeStatus = null;
      stripeStatusError = false;
      stripeStatusLoading = false;
      return;
    }
    if (!auth.ready) return;
    if (!auth.isConnected) return;
    if (stripeStatus || stripeStatusError || stripeStatusLoading) return;
    stripeStatusLoading = true;
    import("./lib/api/stripe.js").then(m => m.getStripeAccountStatus()).then(s => {
      // An error envelope is truthy — storing it as `stripeStatus` used to tell
      // someone who JUST finished onboarding "your onboarding is not yet
      // complete" off a rejected read (#256). Unverifiable is the error branch.
      if (s.ok) stripeStatus = s;
      else stripeStatusError = true;
      stripeStatusLoading = false;
      // Tell the tab that opened onboarding, which is still sitting on a manual
      // "I've finished setup" button with nothing to tell it otherwise (#508).
      // Only off a read that succeeded — an unverifiable one has no answer to
      // send, and the waiting tab re-checks on focus anyway.
      if (s.ok) postStripeReturn(s.onboardingComplete === true);
    }).catch(() => {
      stripeStatusError = true;
      stripeStatusLoading = false;
    });
  });

  // Stripe sends an already-used or expired Account Link here, and its docs say to
  // mint a new link and redirect to it. Same tab, so no tap is needed (iPhone), and
  // the tab keeps its opener, so the return page can still close it (#508).
  let stripeRefreshFailed = $state(false);
  let stripeRefreshStarted = false;
  $effect(() => {
    if (router.route !== "stripe-refresh") {
      stripeRefreshFailed = false;
      stripeRefreshStarted = false;
      return;
    }
    if (!auth.ready || !auth.isConnected) return;
    if (!canOrganise(auth.doors)) {
      stripeRefreshFailed = true;
      return;
    }
    if (stripeRefreshStarted) return;
    stripeRefreshStarted = true;
    const now = Date.now();
    try {
      const last = sessionStorage.getItem(STRIPE_REFRESH_GUARD_KEY);
      if (!mayAutoRefreshLink(last === null ? null : Number(last), now)) {
        stripeRefreshFailed = true;
        return;
      }
      sessionStorage.setItem(STRIPE_REFRESH_GUARD_KEY, String(now));
    } catch {
      // No storage = no loop guard, so no automatic redirect: the button still works.
      stripeRefreshFailed = true;
      return;
    }
    void renewStripeLink();
  });

  async function renewStripeLink() {
    stripeRefreshFailed = false;
    try {
      const link = await import("./lib/api/stripe.js").then(m => m.getOnboardingLink());
      if (link.url) {
        window.location.replace(link.url);
        return;
      }
      if (link.alreadyComplete) {
        navigate("/stripe/return");
        return;
      }
      stripeRefreshFailed = true;
    } catch {
      stripeRefreshFailed = true;
    }
  }
</script>

<!-- A tab left open for days: its pages are looked at again when it is come back to. -->
<svelte:document onvisibilitychange={() => { if (!document.hidden && lookedFor) pageRefresh.cameBack(); }} />

<CreatorShell>
  <!-- Organising needs every way into the account to be a passkey holding its keys (#746 step 5, 5b4b-3); deep links land here too. -->
  <!-- Held up while the one press runs: its switch makes the doors read "checking" under the card (5b4b-3 PR 3b R2). -->
  {#if auth.ready && auth.isConnected && (!canOrganise(auth.doors) || auth.onePressRunning) && router.route !== "profile" && router.route !== "account"}
    <LazyRoute loader={() => import("./lib/creator/gate/OrganiserNeedsPasskey.svelte")} />
  {:else if router.route === "creator-home"}
    <CreatorHome />
  {:else if router.route === "create"}
    <!-- Nothing while the redirect runs: this form would take the details meant for the next one. -->
    {#if IN_APP_CREATOR}<EventForm />{/if}
  {:else if ACCOUNT_PAGES.includes(router.route) && !openFor && !signedOut}
    <p class="page-wait" role="status">Loading…</p>
  {:else if signedOut && (router.route === "dashboard-index" || router.route === "dashboard")}
    <section class="sign-in-first">
      <h1>{router.route === "dashboard" ? "Orders Dashboard" : "Your events"}</h1>
      <p>{router.route === "dashboard" ? "Sign in to see this event's orders and manage it." : "Sign in to see your events."}</p>
      <button class="btn btn--primary" onclick={() => loginRequest.request({ context: "creator" })}>Sign in</button>
    </section>
  {:else if router.route === "dashboard-index"}
    {#key openFor}
      <DashboardIndex />
    {/key}
  {:else if router.route === "dashboard"}
    {#key openFor}
      <Dashboard eventId={router.params.id} />
    {/key}
  {:else if router.route === "embed-setup"}
    <EmbedSetup eventId={router.params.id} />
  {:else if router.route === "site-events"}
    <SiteEventsManager siteId={router.params.siteId} />
  {:else if router.route === "site-builder"}
    <!-- Not before the sign-in is restored: whose started events these are decides what a link or draft opens. -->
    {#if auth.ready}
      <!-- Another link or draft is another event: a fresh form, never one poured over the last. A draft asked for by name is
           looked up again once someone signs in: it may be theirs. -->
      {#key `${router.params.link ?? ""}|${router.params.draft ?? ""}|${router.params.draft ? (auth.parent ?? "") : ""}`}
        <SiteBuilder />
      {/key}
    {/if}
  {:else if router.route === "build"}
    <MultiSiteBuilder link={router.params.link} sent={router.params.sent} />
  {:else if router.route === "my-shops"}
    <LazyRoute loader={loadMyShopsScreen} />
  {:else if router.route === "shop-editor"}
    {#key router.params.shopId}
      <LazyRoute loader={loadShopEditor} props={{ shopId: router.params.shopId }} />
    {/key}
  {:else if router.route === "shop-pos"}
    <LazyRoute loader={loadShopPosShell} props={{ shopId: router.params.shopId }} />
  {:else if router.route === "creator-objects"}
    <ObjectManager />
  {:else if router.route === "audience"}
    <!-- It reads the contacts once: another account must not find the last one's still there. -->
    {#key auth.parent ?? ""}<AudienceScreen />{/key}
  {:else if router.route === "privacy-notice-editor"}
    <LazyRoute loader={() => import("./lib/creator/privacy/PrivacyNoticeEditor.svelte")} />
  {:else if router.route === "payouts"}
    <PayoutsScreen />
  {:else if router.route === "account"}
    <LazyRoute loader={() => import("./lib/components/account/AccountSecurity.svelte")} />
  {:else if router.route === "profile"}
    <ProfilePage address={router.params.address} />
  {:else if router.route === "stripe-return"}
    <div class="stripe-return-page">
      <h2>{stripeReturnHeading}</h2>
      {#if !auth.ready || (!auth.isConnected && !stripeStatusError)}
        <p>Reconnecting your account…</p>
      {:else if stripeStatusLoading}
        <p>Checking your onboarding status…</p>
      {:else if stripeStatusError}
        <p>Could not check status. Please try again.</p>
        {@render stripeReturnExit()}
      {:else if stripeStatus}
        {#if stripeStatus.onboardingComplete}
          <p class="stripe-success">Your Stripe account is connected and ready to accept payments!</p>
        {:else}
          <p>Your onboarding is not yet complete. Some information may still be required.</p>
        {/if}
        {@render stripeReturnExit()}
      {:else}
        <p>Checking your onboarding status…</p>
      {/if}
    </div>
  {:else if router.route === "stripe-refresh"}
    <div class="stripe-return-page">
      {#if stripeRefreshFailed || (auth.ready && !auth.isConnected)}
        <h2>Link Expired</h2>
        <p>Your Stripe link has expired.</p>
        {#if auth.isConnected}
          <button class="stripe-dashboard-link" onclick={() => void renewStripeLink()}>Get a new link</button>
        {/if}
        {@render stripeReturnExit()}
      {:else}
        <h2>Stripe Setup</h2>
        <p>Getting you a fresh Stripe link…</p>
      {/if}
    </div>
  {/if}
</CreatorShell>

{#snippet stripeReturnExit()}
  {#if returnVariant === "close"}
    <button class="stripe-dashboard-link" onclick={() => window.close()}>Close this tab</button>
  {:else}
    <button class="stripe-dashboard-link" onclick={() => navigate("/creator/events")}>Back to dashboard</button>
  {/if}
{/snippet}

<style>
  .page-wait {
    text-align: center;
    color: var(--text-muted);
    padding: 3rem 0;
  }
  .sign-in-first {
    display: grid;
    gap: 0.85rem;
    justify-items: start;
    max-width: 34rem;
    margin: 2rem auto;
    padding: 0 1rem;
  }
  .sign-in-first h1 {
    margin: 0;
    font-family: var(--font-display);
  }
  .sign-in-first p {
    margin: 0;
    color: var(--text-secondary);
  }
  .stripe-return-page {
    max-width: 480px;
    margin: 2rem auto;
    text-align: center;
    padding: 2rem 1rem;
  }
  .stripe-return-page h2 {
    color: var(--text);
    margin: 0 0 0.75rem;
  }
  .stripe-return-page p {
    color: var(--text-muted);
    margin: 0 0 1rem;
    font-size: 0.875rem;
  }
  .stripe-success {
    color: var(--success) !important;
  }
  .stripe-dashboard-link {
    padding: 0.5rem 1.25rem;
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: var(--radius-sm);
    font-size: 0.875rem;
    font-weight: 500;
  }
  .stripe-dashboard-link:hover {
    background: var(--accent-hover);
  }
</style>
