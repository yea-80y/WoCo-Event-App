<script lang="ts">
  import { onMount } from "svelte";
  import { router, navigate, replaceRoute } from "./lib/router/router.svelte.js";
  import AttendeeShell from "./lib/layouts/AttendeeShell.svelte";
  import LazyRoute from "./lib/router/LazyRoute.svelte";
  import Home from "./lib/attendee/home/Home.svelte";
  import ComingSoon from "./lib/attendee/coming-soon/ComingSoon.svelte";
  import { getExternalEventApi } from "./lib/api/event-api-registry.js";
  import InstallSlot from "./lib/pwa/InstallSlot.svelte";
  import InstallCardSlot from "./lib/pwa/InstallCardSlot.svelte";

  // Route-level code splitting: only Home ships in the boot chunk (Swarm
  // round-trips are slow, so the eager graph must stay minimal). Every other
  // route — and its dependency subtree (payments, recovery, shop rail) —
  // downloads on first navigation.
  /**
   * A seated ticket type's seat map is a route over its event page. Opened from the
   * page, closing goes Back (the map was one step); opened from a link or a reload,
   * closing replaces the address, so Back does not reopen it.
   */
  let seatsOpenedHere = false;
  function openEventSeats(eventId: string, seriesId: string | null): void {
    if (seriesId) {
      seatsOpenedHere = true;
      navigate(`/event/${eventId}/seats/${encodeURIComponent(seriesId)}`);
    } else if (seatsOpenedHere) {
      seatsOpenedHere = false;
      history.back();
    } else {
      replaceRoute(`/event/${eventId}`);
    }
  }

  const loadEventDetail = () => import("./lib/attendee/events/EventDetail.svelte");
  const loadEventPage = () => import("./lib/components/site/EventPage.svelte");
  const loadEventPurchased = () => import("./lib/attendee/events/EventPurchased.svelte");
  const loadVerifyTicket = () => import("./lib/attendee/passport/VerifyTicket.svelte");
  const loadProfilePage = () => import("./lib/components/profile/ProfilePage.svelte");
  const loadShopTapScreen = () => import("./lib/attendee/shop/ShopTapScreen.svelte");
  const loadShopOrderScreen = () => import("./lib/attendee/shop/ShopOrderScreen.svelte");
  const loadRecoverySetup = () => import("./lib/components/recovery/AccountRecoverySetup.svelte");
  const loadAccountSecurity = () => import("./lib/components/account/AccountSecurity.svelte");
  const loadLinkThisDevice = () => import("./lib/components/passkeys/LinkThisDevice.svelte");
  const loadRecoverWithCode = () => import("./lib/components/passkeys/RecoverWithCode.svelte");
  const loadRecoverPortal = () => import("./lib/components/recovery/AccountRecoverPortal.svelte");
  const loadSignupLanding = () => import("./lib/attendee/gate/SignupLanding.svelte");
  const loadCoasterPage = () => import("./lib/credits/CoasterPage.svelte");
  const loadMemberHome = () => import("./lib/attendee/home/MemberHome.svelte");
  const loadContacts = () => import("./lib/attendee/contacts/ContactsScreen.svelte");
  const loadKeepPage = () => import("./lib/attendee/keep/KeepPage.svelte");

  // Warm the chunks behind the bottom-nav destinations once the landing
  // screen is idle, so first navigation doesn't pay a cold Swarm fetch.
  onMount(() => {
    const warm = () => {
      void loadEventDetail();
      void loadProfilePage();
    };
    if ("requestIdleCallback" in window) {
      requestIdleCallback(warm, { timeout: 4000 });
    } else {
      setTimeout(warm, 2000);
    }
  });
</script>

<AttendeeShell>
  <InstallSlot />
  {#if router.route === "home" || router.route === "discover"}
    <Home />
  {:else if router.route === "member-home"}
    <LazyRoute loader={loadMemberHome} />
  {:else if router.route === "contacts"}
    <LazyRoute loader={loadContacts} />
  {:else if router.route === "event"}
    <!--
      Keyed on the event id so a hash change from one event to another builds a
      FRESH component instead of reusing the mounted one. Both event components
      read their feed in onMount and capture their cache key at instance init,
      so a props-only update left the previous event's content — title, dates,
      past/on-sale badge — rendered at the new event's URL, and ClaimButton took
      its eventId, seriesId and payment from that same stale object. The buyer
      could complete a purchase for the event they had just navigated away from.
      Same guard as ShopEditor in CreatorApp.
    -->
    {#key router.params.id}
      {#if getExternalEventApi(router.params.id)}
        <LazyRoute
          loader={loadEventPage}
          props={{
            eventId: router.params.id,
            apiUrl: getExternalEventApi(router.params.id),
            onback: () => navigate("/"),
            ondashboard: () => navigate(`/creator/events/${router.params.id}`),
            seats: router.params.seats,
            onseats: (seriesId: string | null) => openEventSeats(router.params.id, seriesId),
          }}
        />
      {:else}
        <LazyRoute
          loader={loadEventDetail}
          props={{
            eventId: router.params.id,
            onback: () => navigate("/"),
            seats: router.params.seats,
            onseats: (seriesId: string | null) => openEventSeats(router.params.id, seriesId),
          }}
        />
      {/if}
    {/key}
  {:else if router.route === "event-purchased"}
    <LazyRoute loader={loadEventPurchased} props={{ eventId: router.params.id }} />
  {:else if router.route === "verify"}
    <LazyRoute loader={loadVerifyTicket} />
  {:else if router.route === "keep"}
    <LazyRoute loader={loadKeepPage} />
  {:else if router.route === "signup"}
    <LazyRoute loader={loadSignupLanding} props={{ token: router.params.gt }} />
  {:else if router.route === "profile"}
    <LazyRoute loader={loadProfilePage} props={{ address: router.params.address, tab: router.params.tab }} />
  {:else if router.route === "coaster"}
    <LazyRoute loader={loadCoasterPage} props={{ subject: router.params.subject }} />
  {:else if router.route === "soon"}
    <ComingSoon feature={router.params.feature} />
  {:else if router.route === "shop-tap"}
    <LazyRoute loader={loadShopTapScreen} props={{ shopId: router.params.shopId }} />
  {:else if router.route === "shop-order"}
    <LazyRoute
      loader={loadShopOrderScreen}
      props={{ shopId: router.params.shopId, code: router.params.code }}
    />
  {:else if router.route === "protect"}
    <LazyRoute loader={loadRecoverySetup} />
  {:else if router.route === "account"}
    <LazyRoute loader={loadAccountSecurity} />
  {:else if router.route === "link"}
    <LazyRoute loader={loadLinkThisDevice} />
  {:else if router.route === "recover"}
    <LazyRoute loader={loadRecoverPortal} />
  {:else if router.route === "recovery-code"}
    <LazyRoute loader={loadRecoverWithCode} />
  {/if}
  <InstallCardSlot />
</AttendeeShell>
