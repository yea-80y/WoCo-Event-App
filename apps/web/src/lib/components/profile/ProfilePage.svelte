<script lang="ts">
  import { isStandalone } from "../../pwa/install-capture.js";
  import NamePointerPrompt from "../sub-ens/NamePointerPrompt.svelte";
  import type { UserProfile, EventDirectoryEntry } from "@woco/shared";
  import { ACCOUNT_BLOCKED_TEXT, socialProfileSubject, FEATURES } from "@woco/shared";
  import { takenDown } from "../../takedown/taken-down.js";
  import { getProfile, updateProfile, uploadAvatar, getProfileNameStatus } from "../../api/profiles.js";
  import { changedProfileFields, type ProfileFormFields } from "../../api/profile-save.js";
  import { LateRetryCancelled, type LateRetry } from "../../swarm/late-retry.js";
  import { gate } from "../../attendee/gate/gate.svelte.js";
  import { isTicketRequired } from "../../api/attendee-gate.js";
  import { unlocksWhen } from "../../attendee/gate/unlock-copy.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { accountPath, navigate, replaceRoute, routeHref, router } from "../../router/router.svelte.js";
  import { REPORT_LINK_LABEL, reportPath } from "../../report/report-link.js";
  import { openEvent } from "../../attendee/events/open-event.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { authGet } from "../../api/client.js";
  import { authKindLabel, authKindColor } from "../../auth/kind-label.js";
  import { ADDRESS_CHAIN, addressTitle } from "../../auth/address-chain.js";
  import { rememberLabel } from "../../profile/label-cache.js";
  import { rememberOwner } from "../../sub-ens/verify-name.js";
  import { createNameCheck } from "../../sub-ens/name-check.svelte.js";
  import { subEnsErrorFrom, subEnsErrorDetail, formatRetryAt } from "../../sub-ens/errors.js";
  import { canMintProfileName, canOpenRename, type ProfileNameStatus } from "../../sub-ens/rename.js";
  import { discardPlanFor } from "../../sub-ens/discard-availability.js";
  import { subEnsName } from "@woco/shared";
  import UserAvatar from "./UserAvatar.svelte";
  import ReferralShareCard from "../campaign/ReferralShareCard.svelte";
  import CohortStamp from "../campaign/CohortStamp.svelte";
  import { readBadge } from "../../campaign/records.js";
  import type { BadgeV1, Hex0x } from "@woco/shared";
  import WalletTab from "./WalletTab.svelte";
  import PassportTab from "../../attendee/passport/PassportTab.svelte";
  import SubENSPicker from "../../creator/builder/SubENSPicker.svelte";
  import DiscardNameDialog from "../../creator/builder/DiscardNameDialog.svelte";
  import LikeButton from "../likes/LikeButton.svelte";
  import SpendingWallet from "../../attendee/shop/SpendingWallet.svelte";
  import EventCard from "../../attendee/events/EventCard.svelte";
  import { getEventsByCreatorResult } from "../../api/events.js";
  import { isPastEvent } from "../../utils/events.js";
  import { onMount, onDestroy } from "svelte";

  type ProfileTab = "profile" | "passport" | "wallet" | "events";

  interface Props {
    address?: string;
    /** "passport" opens on the passport (`#/tickets`). */
    tab?: string;
  }

  let { address: propAddress, tab: propTab }: Props = $props();

  const viewAddress = $derived(propAddress?.toLowerCase() || auth.parent?.toLowerCase() || "");

  // Point F. The profile feed is client-signed under Phase B, so `subEnsLabel`
  // is the profile author's own claim — rendering it unverified is what would
  // let a modified client wear a name it does not own. The owner's own view is
  // not exempted: seeing your own unowned name disappear is the correct signal.
  // The Profile domain card reads this too: handed the raw label, the picker said
  // "is yours" about a name from the registry retired on 2026-10-23.
  const nameCheck = createNameCheck(() => ({ label: profile?.subEnsLabel, owner: viewAddress }));
  const nameVerified = $derived(nameCheck.verified);
  const isOwner = $derived(
    auth.isConnected && !!viewAddress && auth.parent?.toLowerCase() === viewAddress,
  );

  let profile = $state<UserProfile | null>(null);
  let loading = $state(true);
  /** WoCo has blocked this account: a visitor sees no profile, its owner sees why. */
  let blocked = $state(false);
  let saving = $state(false);
  /** A save is waiting out bee's one-minute skip list before its one retry (#943). */
  let saveWaiting = $state(false);
  /**
   * Cancels that wait when the account changes or the page closes: a save must not
   * land a minute later where nobody sees it, and leaving leaves it unsaved. A
   * write already in flight completes.
   */
  let saveLifetime: AbortController | null = null;

  // Cohort badge — read STRAIGHT FROM the issuer's feed (#476), not from the
  // platform. The badge's whole value is that WoCo vouched, and a signed chunk
  // carries that on its own; an API answer only carried WoCo's word for it.
  let badge = $state<BadgeV1 | null>(null);
  let networkBadge = $state<BadgeV1 | null>(null);
  $effect(() => {
    badge = null;
    networkBadge = null;
    if (!viewAddress) return;
    const addr = viewAddress as Hex0x;
    // A late answer for an address the page has since left must not land on
    // the new one.
    readBadge(addr).then((b) => { if (viewAddress === addr) badge = b; }).catch(() => {});
    readBadge(addr, undefined, "network").then((b) => { if (viewAddress === addr) networkBadge = b; }).catch(() => {});
  });
  let saveError = $state('');
  let ensBindError = $state('');
  let ensBindDetail = $state('');
  /** A bind that worked but has a caveat — rendered as a note, never as red. */
  let ensBindWarning = $state('');
  /** The bound name is empty and should open the app: the holder signs that. */
  let ensPointer = $state<{ label: string; target: string } | null>(null);
  /** Cooldown refusal, shown INSTEAD of opening the name picker. */
  let renameBlocked = $state('');
  /** The name this account was known by before the rename that just succeeded. */
  let discardOffer = $state<string | null>(null);
  let discardOpen = $state(false);
  const discardPlan = $derived(discardPlanFor(auth.kind));
  let uploadingAvatar = $state(false);
  let avatarPreviewUrl = $state<string | null>(null);
  // A picked-but-not-yet-saved avatar (resized data URL). Staged on file-select,
  // uploaded to Swarm only when the user clicks Save — like the text fields.
  let pendingAvatarDataUrl = $state<string | null>(null);
  let events = $state<EventDirectoryEntry[]>([]);
  let eventsLoaded = $state(false);
  let eventsLoading = $state(false);
  /** The events read failed — distinct from the organiser having none (#291). */
  let eventsFailed = $state(false);
  type EventsSubTab = "upcoming" | "past";
  let eventsSubTab = $state<EventsSubTab>("upcoming");
  // Reactive clock — drives the upcoming/past split without any server involvement
  // (same pattern as Home.svelte's discovery tabs).
  let eventsNow = $state(Date.now());
  let eventsClockTimer: ReturnType<typeof setInterval>;
  let activeTab = $state<ProfileTab>("profile");
  // Follows the route, so leaving `#/tickets` for your profile lands on Profile.
  $effect(() => {
    activeTab = propTab === "passport" ? "passport" : "profile";
  });
  let addressCopied = $state(false);

  // Edit form
  let editName = $state("");
  let editBio = $state("");
  let editWebsite = $state("");
  let editTwitter = $state("");
  let editFarcaster = $state("");
  let formDirty = $state(false);
  // What the form was filled with, so a save sends only what the user changed.
  let formLoaded = $state<ProfileFormFields>({ displayName: "", bio: "", website: "", twitterHandle: "", farcasterHandle: "" });

  function formValues(): ProfileFormFields {
    return { displayName: editName, bio: editBio, website: editWebsite, twitterHandle: editTwitter, farcasterHandle: editFarcaster };
  }

  let fileInput: HTMLInputElement | undefined = $state(undefined);

  const displayName = $derived(
    profile?.displayName || `${viewAddress.slice(0, 6)}...${viewAddress.slice(-4)}`,
  );

  const shortAddr = $derived(
    viewAddress ? `${viewAddress.slice(0, 6)}...${viewAddress.slice(-4)}` : "",
  );

  function bannerGradient(addr: string): string {
    const hex = addr.replace("0x", "").slice(0, 16);
    const h1 = parseInt(hex.slice(0, 4), 16) % 360;
    const h2 = (h1 + 55 + (parseInt(hex.slice(4, 8), 16) % 90)) % 360;
    const h3 = (h2 + 40 + (parseInt(hex.slice(8, 12), 16) % 70)) % 360;
    return `linear-gradient(135deg, hsl(${h1},45%,15%) 0%, hsl(${h2},55%,11%) 55%, hsl(${h3},38%,8%) 100%)`;
  }

  function initForm() {
    // Built from `profile` alone: this runs inside an effect, and reading the edit
    // fields back would make it re-run on every keystroke.
    const loaded: ProfileFormFields = {
      displayName: profile?.displayName ?? "",
      bio: profile?.bio ?? "",
      website: profile?.website ?? "",
      twitterHandle: profile?.twitterHandle ?? "",
      farcasterHandle: profile?.farcasterHandle ?? "",
    };
    editName = loaded.displayName;
    editBio = loaded.bio;
    editWebsite = loaded.website;
    editTwitter = loaded.twitterHandle;
    editFarcaster = loaded.farcasterHandle;
    formLoaded = loaded;
    formDirty = false;
  }

  // Re-sync the form from a freshly LOADED profile, but never while the user is
  // mid-edit (formDirty) — otherwise staging an avatar (which touches `profile`)
  // would wipe a name they've typed but not yet saved.
  $effect(() => {
    if (profile && !formDirty) initForm();
  });

  // Attendee gate — profiles unlock with a ticket (organisers pass automatically).
  // Silent status check once the session exists; refresh() dedups in-flight calls.
  $effect(() => {
    if (isOwner && auth.hasSession && !gate.status) void gate.refresh();
  });

  const needsUnlock = $derived(isOwner && gate.status !== null && !gate.status.gated);

  /**
   * True when saving may proceed. Blocks only on a POSITIVE "not gated" —
   * unknown status (server unreachable) fails open: the client-signed profile
   * write must not hard-depend on the server, and the server still enforces
   * the gate on its own endpoints.
   */
  async function ensureUnlocked(): Promise<boolean> {
    const status = gate.status ?? (await gate.refresh());
    if (!status || status.gated) return true;
    return gate.request();
  }

  async function saveProfile() {
    if ((!formDirty && !pendingAvatarDataUrl) || saving) return;
    // Only what the user changed - the form was filled from a display read that can
    // lag a save by minutes, and an untouched stale value would overwrite it (#651).
    // Decided before any prompt: typed-then-undone has nothing to sign for.
    const changes = formDirty ? changedProfileFields(formValues(), formLoaded) : {};
    if (Object.keys(changes).length === 0 && !pendingAvatarDataUrl) { formDirty = false; return; }
    saving = true;
    saveError = '';
    saveWaiting = false;
    saveLifetime?.abort();
    const life = new AbortController();
    saveLifetime = life;
    // Once more after a minute when the save's read could not say (#943), rather
    // than an error that trying again inside that minute cannot fix.
    const lateRetry: LateRetry = { signal: life.signal, onWait: () => { saveWaiting = true; } };
    try {
      // Saving writes the profile to the user's OWN content feed, signed by the
      // content-feed signer - so this needs that key, not just a session. Silent
      // once the device holds it (#746); asking up front is what stops a prompt
      // appearing mid-save with no explanation.
      const ok = await auth.ensureContentSigner();
      if (!ok) { saveError = "Sign-in was cancelled — your changes were not saved."; return; }
      if (!(await ensureUnlocked())) {
        saveError = unlocksWhen("Your profile");
        return;
      }
      const prevAvatarRef = profile?.avatarRef;
      let merged: UserProfile | null = profile;

      if (Object.keys(changes).length > 0) {
        const updated = await updateProfile(changes, undefined, { lateRetry });
        saveWaiting = false;
        // updateProfile already cached the fresh profile — don't invalidate, or the
        // next read races feed propagation and blanks it. Carry the avatar forward
        // (the data feed doesn't store avatarRef — it lives in a separate feed).
        if (updated) merged = { ...updated, avatarRef: updated.avatarRef ?? prevAvatarRef };
        // The text is saved whatever the avatar upload below does: make it the
        // form's baseline now, or a failed upload leaves the next save diffing
        // against the old profile.
        formDirty = false;
        if (merged) profile = merged;
      }

      // Avatar — upload the STAGED image now (on Save), not on file-select.
      if (pendingAvatarDataUrl) {
        uploadingAvatar = true;
        const avatarRef = await uploadAvatar(pendingAvatarDataUrl, { lateRetry });
        merged = merged
          ? { ...merged, avatarRef }
          : { v: 1, address: viewAddress as `0x${string}`, avatarRef, updatedAt: new Date().toISOString() };
      }

      if (merged) profile = merged;
      pendingAvatarDataUrl = null;
      avatarPreviewUrl = null;
      formDirty = false;
    } catch (err) {
      // Cancelled with the page or the account: nothing more to say here.
      if (err instanceof LateRetryCancelled) return;
      // Surface the failure — a swallowed error here looks like a save that
      // silently didn't stick (the feed-signer setup path can throw or be
      // declined, and the write itself can fail after signing).
      saveError = isTicketRequired(err)
        ? unlocksWhen("Your profile")
        : err instanceof Error ? err.message : "Failed to save profile — please try again.";
      console.error("Failed to save profile:", err);
    } finally {
      uploadingAvatar = false;
      saving = false;
      saveWaiting = false;
    }
  }

  /**
   * Ask the server whether a rename is allowed BEFORE the picker opens.
   *
   * The cooldown bites at BIND time, so without this the user mints a new name
   * on-chain — irreversible, and it spends their mint allowance — and only then
   * reads "name_change_cooldown". A read that fails opens the picker: the
   * server refuses the bind for real, and a flaky GET must not lock anyone out
   * of their own name.
   */
  // `label` is set when the claim form is about to mint it (`onbeforemint`):
  // re-binding the current profile name is not a change, so only that is let past.
  async function guardRename(label?: string): Promise<boolean> {
    renameBlocked = '';
    let status: ProfileNameStatus | null = null;
    try {
      status = await getProfileNameStatus();
      if (!status) console.warn("[profile] name-status unavailable — opening the picker anyway");
    } catch (err) {
      console.warn("[profile] name-status failed — opening the picker anyway:", err);
    }
    const gate = label === undefined ? canOpenRename(status) : canMintProfileName(status, label);
    if (gate.open) return true;
    renameBlocked = gate.retryAt
      ? `You can change your profile domain again ${formatRetryAt(gate.retryAt)}.`
      : "You can't change your profile domain again yet.";
    return false;
  }

  // The picker mints `{label}.woco.eth` on-chain before firing this, so the
  // server's ownership check passes. The name is DISPLAY: followers key to the
  // account's address, so binding or changing a name does not move an audience.
  async function handleSubEnsClaim(label: string) {
    ensBindError = '';
    ensBindDetail = '';
    ensBindWarning = '';
    ensPointer = null;
    renameBlocked = '';
    // Captured BEFORE the bind: after it, the ledger no longer calls this the
    // profile name, which is exactly why the relay will now accept releasing it.
    // Only a name the chain says is ours: "You still own" must not be said of a
    // stale label.
    const previous = nameVerified ? profile?.subEnsLabel : undefined;
    try {
      const updated = await updateProfile({ subEnsLabel: label }, (outcome) => {
        if (outcome.warning) ensBindWarning = 'This domain already points at a site, and keeps doing so.';
        if (outcome.pointer) ensPointer = { label, target: outcome.pointer.target };
      });
      if (updated) {
        // The bind only returns once the server has read the owner from chain.
        // Remembered first, so the card does not drop to "checking" (unmounting
        // the picker) while a just-minted name is still landing for the RPC.
        rememberOwner(label, updated.address);
        profile = updated;
        // updateProfile already wrote the fresh profile to cache — don't
        // invalidate here or the next Swarm read races against feed propagation.
        // The old name is still owned and now points at nothing in particular.
        // Offer to let it go; never do it silently — it is a burn.
        if (previous && previous.toLowerCase() !== label.toLowerCase()) discardOffer = previous;
      }
    } catch (err) {
      if (isTicketRequired(err)) {
        const unlocked = await gate.request();
        if (unlocked) return handleSubEnsClaim(label);
        ensBindError = unlocksWhen('Your domain');
        return;
      }
      const described = subEnsErrorFrom(err, "Couldn't save the domain to your profile");
      ensBindError = described.title;
      // The old blanket suffix is only true when the mint succeeded and the
      // BIND failed, which is exactly the case a known code does not describe.
      ensBindDetail = subEnsErrorDetail(described)
        ?? 'The domain is yours. Try again to link it to your profile.';
      console.error("Failed to bind sub-ENS to profile:", err);
    }
  }

  function triggerAvatarUpload() { fileInput?.click(); }

  async function handleAvatarFile(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || !file.type.startsWith("image/")) return;

    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      // STAGE only — show the preview and hold the resized image; it's uploaded to
      // Swarm when the user clicks Save (never on file-select). Does NOT touch
      // `profile`, so it can't wipe a name the user is typing.
      const resized = await resizeImage(dataUrl, 400);
      avatarPreviewUrl = resized;
      pendingAvatarDataUrl = resized;
    } catch (err) {
      console.error("Avatar staging failed:", err);
    } finally {
      input.value = "";
    }
  }

  function resizeImage(dataUrl: string, maxSize: number): Promise<string> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        let w = img.width, h = img.height;
        if (w > maxSize || h > maxSize) {
          const ratio = Math.min(maxSize / w, maxSize / h);
          w = Math.round(w * ratio); h = Math.round(h * ratio);
        }
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d")!.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.85));
      };
      img.src = dataUrl;
    });
  }

  async function copyAddress() {
    if (!viewAddress) return;
    await navigator.clipboard.writeText(viewAddress);
    addressCopied = true;
    setTimeout(() => { addressCopied = false; }, 2000);
  }

  // The newest read wins: an earlier one answering late (before the keys arrived, or for another address) must
  // not land over it.
  let _loadSeq = 0;
  async function loadProfile() {
    if (!viewAddress) { loading = false; return; }
    const seq = ++_loadSeq;
    const addr = viewAddress;
    try {
      const p = await getProfile(addr);
      if (seq !== _loadSeq) return;
      profile = p;
      rememberLabel(addr, p?.subEnsLabel);
    }
    catch { /* no profile yet */ }
    finally { if (seq === _loadSeq) loading = false; }
  }

  async function askBlocked(addr: string) {
    const yes = await takenDown("account", addr);
    if (addr === viewAddress) blocked = yes;
  }

  async function loadEvents() {
    if (eventsLoaded || eventsLoading) return;
    eventsLoading = true;
    eventsFailed = false;
    try {
      if (isOwner) {
        // Fast path: per-creator Swarm index, no global scan
        const resp = await authGet<EventDirectoryEntry[]>("/api/events/mine");
        if (resp.ok && resp.data) events = resp.data;
        else eventsFailed = true;
      } else {
        // Public profile: the organiser's full catalogue (incl. past events),
        // straight from their per-creator index — no global directory scan.
        // Through the envelope form: getEventsByCreator returns `resp.data ?? []`,
        // so an HTTP failure would arrive here as an empty catalogue and render
        // as "No events yet" — the very thing this change exists to stop.
        const resp = await getEventsByCreatorResult(viewAddress);
        if (resp.ok && resp.data) events = resp.data;
        else eventsFailed = true;
      }
    } catch {
      // Swallowed on purpose — the tab must not take the page down — but the
      // failure is recorded. Rendering it as "No events yet" told an organiser
      // their catalogue was empty when we simply had not read it (#291).
      eventsFailed = true;
    }
    finally { eventsLoading = false; eventsLoaded = true; }
  }

  // Client-side split — single source of truth, no extra network calls.
  const upcomingEvents = $derived(
    events.filter(e => !isPastEvent(e, eventsNow))
      .sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime()),
  );
  const pastEvents = $derived(
    events.filter(e => isPastEvent(e, eventsNow))
      .sort((a, b) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime()),
  );

  function switchTab(tab: ProfileTab) {
    activeTab = tab;
    if (tab === "events" && !eventsLoaded) loadEvents();
  }

  // Reset on address/auth change. Keyed on isConnected too, not just the address:
  // the URL bakes in a static address (`/profile/0x...`), so signing out while
  // parked on your own profile leaves viewAddress unchanged — without the
  // isConnected half of the key this effect would never re-fire and the page
  // would keep showing the previous account's profile after logout.
  let _prevView = "";
  let _wasOwnView = false;
  $effect(() => {
    const v = viewAddress;
    const key = `${v}:${auth.isConnected}`;
    if (key === _prevView) return;
    const signedOutOfOwn = _wasOwnView && !auth.isConnected;
    _prevView = key;
    _wasOwnView = isOwner;
    saveLifetime?.abort();
    profile = null; blocked = false; events = []; eventsLoaded = false; eventsLoading = false; eventsFailed = false;
    eventsSubTab = "upcoming";
    avatarPreviewUrl = null; pendingAvatarDataUrl = null;
    // Writes only - reading the form here would make this effect track it. Text
    // typed under one account must not ride into another account's first save.
    editName = ""; editBio = ""; editWebsite = ""; editTwitter = ""; editFarcaster = "";
    formLoaded = { displayName: "", bio: "", website: "", twitterHandle: "", farcasterHandle: "" };
    formDirty = false;
    if (signedOutOfOwn && v) {
      // The Profile tab opens `/creator/profile/0x…`, so the address outlives the
      // sign-out and this page would come back as the PUBLIC view of the account
      // just left - name, bio, events, a Follow button on yourself - reading as
      // still signed in. The address-less route shows nothing and asks to sign in.
      loading = false;
      replaceRoute(router.surface === "creator" ? "/creator/profile" : "/profile");
      return;
    }
    if (!v) {
      loading = false;
      if (!auth.isConnected) loginRequest.request().then(ok => { if (!ok) navigate("/"); });
      return;
    }
    loading = true;
    loadProfile();
    void askBlocked(v);
  });

  // Our own profile reads again once this device knows the account's signer: a device just linked loads this
  // page before the account's keys arrive, and that read cannot see the profile (owner test 12-07). Never over
  // an edit in progress.
  let _seenSignerRevision = auth.feedSignerRevision;
  $effect(() => {
    const r = auth.feedSignerRevision;
    if (r === _seenSignerRevision) return;
    _seenSignerRevision = r;
    if (isOwner && viewAddress && !formDirty) void loadProfile();
  });

  // For public (non-owner) profiles, load events immediately once address is known
  $effect(() => {
    if (viewAddress && !isOwner && !eventsLoaded && !eventsLoading) {
      loadEvents();
    }
  });

  onMount(() => {
    eventsClockTimer = setInterval(() => { eventsNow = Date.now(); }, 60_000);
  });
  onDestroy(() => {
    clearInterval(eventsClockTimer);
    saveLifetime?.abort();
  });
</script>

<div class="profile-page">
{#if blocked && !isOwner}
  <p class="blocked-note">This profile isn't shown on WoCo.</p>
{:else}
  {#if blocked}
    <p class="blocked-note">{ACCOUNT_BLOCKED_TEXT} Think that's wrong? <a href={routeHref(reportPath("profile", viewAddress))}>Tell us</a>.</p>
  {/if}

  <!-- ── Banner ─────────────────────────────────────────────── -->
  <div
    class="banner"
    style="background:{viewAddress ? bannerGradient(viewAddress) : 'var(--bg-elevated)'}"
  >
    <div class="banner-noise"></div>
    <div class="banner-vignette"></div>
  </div>

  <!-- ── Identity header ────────────────────────────────────── -->
  <header class="profile-header">
    <!-- Avatar -->
    <div class="avatar-col">
      <div class="avatar-ring">
        {#if avatarPreviewUrl}
          <img src={avatarPreviewUrl} alt="" class="avatar-img" />
        {:else}
          <UserAvatar address={viewAddress} size={88} {profile} />
        {/if}
        {#if isOwner}
          <button
            class="avatar-cam"
            onclick={triggerAvatarUpload}
            disabled={uploadingAvatar || saveWaiting}
            title="Change photo"
            aria-label="Change photo"
          >
            {#if uploadingAvatar}
              <span class="spin-xs"></span>
            {:else}
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                <circle cx="12" cy="13" r="4"/>
              </svg>
            {/if}
          </button>
          <input
            type="file"
            accept="image/*"
            class="sr-only"
            bind:this={fileInput}
            onchange={handleAvatarFile}
          />
        {/if}
      </div>
    </div>

    <!-- Name + meta -->
    <div class="identity-col">
      {#if loading}
        <div class="skel skel-name"></div>
        <div class="skel skel-addr"></div>
      {:else}
        <div class="name-row">
          <h1 class="display-name">{displayName}</h1>
          <!-- `value === true` only: the display rule is the caller's
               (`readBadge`), and truthiness alone would show any badge record. -->
          {#if badge?.value === true}
            <span
              class="cohort-mark"
              title={badge.epoch === 0 ? "Early adopter - signed by WoCo" : `Cohort ${badge.epoch} - signed by WoCo`}
            >
              <CohortStamp epoch={badge.epoch} size={36} />
            </span>
          {/if}
          {#if networkBadge?.value === true}
            <span class="cohort-mark" title="Network builder - signed by WoCo">
              <CohortStamp kind="network" size={36} />
            </span>
          {/if}
          {#if isOwner && auth.kind}
            <span
              class="kind-badge"
              style="--dot:{authKindColor[auth.kind] ?? 'var(--text-muted)'}"
            >{authKindLabel[auth.kind] ?? auth.kind}</span>
          {/if}
          {#if !isOwner && viewAddress}
            <!-- A follow targets the ACCOUNT, so it needs no claimed name. -->
            <LikeButton subject={socialProfileSubject(viewAddress)} variant="follow" />
          {/if}
        </div>

        {#if profile?.subEnsLabel && nameVerified}
          <span class="ens-chip" title="Profile domain">
            <svg width="11" height="11" viewBox="0 0 15 15" fill="none" aria-hidden="true">
              <path d="M7.5 1L9.5 5.5H14.5L10.5 8.5L12 13.5L7.5 10.5L3 13.5L4.5 8.5L0.5 5.5H5.5L7.5 1Z"
                    fill="var(--accent)" opacity="0.14" stroke="var(--accent)" stroke-width="1.1" stroke-linejoin="round"/>
            </svg>
            {profile.subEnsLabel}.woco.eth
          </span>
        {/if}

        <button class="addr-btn" onclick={copyAddress} title={addressTitle(viewAddress)}>
          <span class="addr-text">{shortAddr}</span>
          <span class="addr-chain">{ADDRESS_CHAIN}</span>
          {#if addressCopied}
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>
          {:else}
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          {/if}
        </button>

        {#if profile?.bio}
          <p class="header-bio">{profile.bio}</p>
        {/if}

        <div class="header-links">
          {#if profile?.website}
            <a href={profile.website} target="_blank" rel="noopener" class="hlink">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
              {profile.website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
            </a>
          {/if}
          {#if profile?.twitterHandle}
            <a href="https://x.com/{profile.twitterHandle.replace('@','')}" target="_blank" rel="noopener" class="hlink">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
              {profile.twitterHandle}
            </a>
          {/if}
          {#if profile?.farcasterHandle}
            <a href="https://warpcast.com/{profile.farcasterHandle.replace('@','')}" target="_blank" rel="noopener" class="hlink">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5.24 3h13.52l1.74 5.22h.9V19.8c0 .66-.54 1.2-1.2 1.2h-.6c-.66 0-1.2-.54-1.2-1.2V12c0-1.32-1.08-2.4-2.4-2.4h-4c-1.32 0-2.4 1.08-2.4 2.4v7.8c0 .66-.54 1.2-1.2 1.2h-.6c-.66 0-1.2-.54-1.2-1.2V8.22h.9L5.24 3z"/></svg>
              {profile.farcasterHandle}
            </a>
          {/if}
        </div>
      {/if}
    </div>
  </header>

  <!-- ── Events log sub-tabs (segmented control — nested one level under the
       main tab-nav, so it reads as a lighter secondary control) ─────────── -->
  {#snippet eventsLogToggle()}
    <div class="log-toggle" role="tablist" aria-label="Events log">
      <button
        type="button"
        class="log-toggle-btn"
        class:log-toggle-active={eventsSubTab === "upcoming"}
        onclick={() => eventsSubTab = "upcoming"}
        role="tab"
        aria-selected={eventsSubTab === "upcoming"}
      >
        Upcoming
        {#if upcomingEvents.length > 0}<span class="log-toggle-count">{upcomingEvents.length}</span>{/if}
      </button>
      <button
        type="button"
        class="log-toggle-btn"
        class:log-toggle-active={eventsSubTab === "past"}
        onclick={() => eventsSubTab = "past"}
        role="tab"
        aria-selected={eventsSubTab === "past"}
      >
        Past
        {#if pastEvents.length > 0}<span class="log-toggle-count">{pastEvents.length}</span>{/if}
      </button>
    </div>
  {/snippet}

  {#snippet eventsLogGrid(list: EventDirectoryEntry[], emptyText: string)}
    {#if list.length === 0}
      <div class="events-empty events-empty--nested">
        <p class="empty-sub">{emptyText}</p>
      </div>
    {:else}
      <div class="events-grid">
        {#each list as event (event.eventId)}
          <EventCard {event} onclick={() => openEvent(event)} />
        {/each}
      </div>
    {/if}
  {/snippet}

  <!-- ── Tabs (owner only) ──────────────────────────────────── -->
  {#if isOwner}
    <div class="tab-nav" role="tablist" aria-label="Profile sections">
      <button
        class="tab-btn"
        class:tab-active={activeTab === "profile"}
        onclick={() => switchTab("profile")}
        role="tab"
        aria-selected={activeTab === "profile"}
      >Profile</button>
      <button
        class="tab-btn"
        class:tab-active={activeTab === "passport"}
        onclick={() => switchTab("passport")}
        role="tab"
        aria-selected={activeTab === "passport"}
      >Passport</button>
      <button
        class="tab-btn"
        class:tab-active={activeTab === "wallet"}
        onclick={() => switchTab("wallet")}
        role="tab"
        aria-selected={activeTab === "wallet"}
      >Wallet</button>
      <button
        class="tab-btn"
        class:tab-active={activeTab === "events"}
        onclick={() => switchTab("events")}
        role="tab"
        aria-selected={activeTab === "events"}
      >Events</button>
      <!--
        No Following tab. The follow list and the Trending tally read the retired
        EAS rail, so what they rendered was June test attestations rather than
        anyone's actual follows. Both come back on the Swarm-native rail
        (`lib/social/`) — #475.
      -->
    </div>
  {/if}

  <!-- ── Tab bodies ─────────────────────────────────────────── -->
  {#if isOwner}

    {#if activeTab === "profile"}
      <div class="tab-body">

        {#if needsUnlock}
          <!-- Attendee gate: rule in unlock-copy.ts / server lib/gate/check.ts -->
          <section class="settings-card unlock-card">
            <div class="unlock-row">
              <div class="unlock-icon">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M15 5v2M15 11v2M15 17v2M5 5h14a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4V7a2 2 0 0 1 2-2z"/>
                </svg>
              </div>
              <div class="unlock-text">
                <p class="unlock-title">Unlock your name, photo and bio</p>
                <p class="unlock-sub">
                  {unlocksWhen("They", true)} Got a ticket? Open its email and tap Add to
                  WoCo; one you buy while signed in is added for you.
                </p>
              </div>
            </div>
            <button class="save-btn" onclick={() => navigate("/discover")}>Find an event</button>
          </section>
        {/if}

        <ReferralShareCard />

        <!-- Edit form -->
        <section class="settings-card">
          <h2 class="card-title">Public profile</h2>

          <div class="field-group">
            <label class="field-label" for="f-name">Display name</label>
            <input
              id="f-name"
              class="field-input"
              type="text"
              bind:value={editName}
              oninput={() => formDirty = true}
              disabled={saveWaiting}
              placeholder="Your name"
              maxlength="50"
            />
          </div>

          <div class="field-group">
            <label class="field-label" for="f-bio">Bio</label>
            <textarea
              id="f-bio"
              class="field-input field-textarea"
              bind:value={editBio}
              oninput={() => formDirty = true}
              disabled={saveWaiting}
              placeholder="Tell people about yourself"
              maxlength="280"
              rows="3"
            ></textarea>
            <span class="char-count">{editBio.length}/280</span>
          </div>

          <div class="field-group">
            <label class="field-label" for="f-website">Website</label>
            <input
              id="f-website"
              class="field-input"
              type="url"
              bind:value={editWebsite}
              oninput={() => formDirty = true}
              disabled={saveWaiting}
              placeholder="https://yoursite.com"
            />
          </div>

          <div class="field-row">
            <div class="field-group">
              <label class="field-label" for="f-twitter">X / Twitter</label>
              <input
                id="f-twitter"
                class="field-input"
                type="text"
                bind:value={editTwitter}
                oninput={() => formDirty = true}
                disabled={saveWaiting}
                placeholder="@handle"
              />
            </div>
            <div class="field-group">
              <label class="field-label" for="f-farcaster">Farcaster</label>
              <input
                id="f-farcaster"
                class="field-input"
                type="text"
                bind:value={editFarcaster}
                oninput={() => formDirty = true}
                disabled={saveWaiting}
                placeholder="@handle"
              />
            </div>
          </div>

          <button
            class="save-btn"
            onclick={saveProfile}
            disabled={(!formDirty && !pendingAvatarDataUrl) || saving}
          >
            {#if saving}
              <span class="spin-xs"></span> Saving...
            {:else}
              Save changes
            {/if}
          </button>
          {#if saveWaiting}
            <p class="save-note" role="status">Still saving - the storage network needs a minute, so we'll try again automatically. Keep this page open until it's done.</p>
          {/if}
          {#if saveError}
            <p class="save-error">{saveError}</p>
          {/if}
        </section>

        <!-- Web3 identity (sub-ENS) — a human-readable name for this account
             and a web address for its sites. Following is keyed to the account
             itself, so a name is not required to be followed. -->
        <section class="settings-card">
          <h2 class="card-title">Profile domain</h2>
          <p class="card-hint">
            Claim a free, permanent <code>.woco.eth</code> domain for your profile.
            It's how people find you.
          </p>
          {#if nameCheck.state === "checking"}
            <p class="ens-bind-warning">Checking your domain…</p>
          {:else if nameCheck.state === "unknown"}
            <p class="ens-bind-warning">
              Couldn't check your domain just now.
              <button class="ens-discard-btn" onclick={() => nameCheck.retry()}>Try again</button>
            </p>
          {:else}
            {#if nameCheck.state === "not-owned" && profile?.subEnsLabel}
              <p class="ens-bind-warning">
                <code>{subEnsName(profile.subEnsLabel)}</code> isn't registered to this account, so your profile doesn't show it.
              </p>
            {/if}
            <SubENSPicker
              claimedLabel={nameVerified ? profile?.subEnsLabel : undefined}
              onclaim={handleSubEnsClaim}
              singleName={true}
              onbeforerename={() => guardRename()}
              onbeforemint={guardRename}
            />
          {/if}
          {#if renameBlocked}
            <p class="ens-bind-warning">{renameBlocked}</p>
          {/if}
          {#if discardOffer && discardPlan.available}
            <p class="ens-discard-offer">
              You still own <code>{subEnsName(discardOffer)}</code>.
              <button class="ens-discard-btn" onclick={() => discardOpen = true}>Discard it?</button>
              <button class="ens-discard-btn" onclick={() => discardOffer = null}>Keep it</button>
            </p>
          {/if}
          {#if ensBindError}
            <p class="ens-bind-error">
              {ensBindError}
              {#if ensBindDetail}<span class="ens-bind-detail">{ensBindDetail}</span>{/if}
            </p>
          {/if}
          {#if ensBindWarning}
            <p class="ens-bind-warning">{ensBindWarning}</p>
          {/if}
          {#if ensPointer}
            <NamePointerPrompt label={ensPointer.label} target={ensPointer.target} targetIsFeed={true} purpose="profile" />
          {/if}
        </section>

        <!-- Account controls (sign-in, passkeys, devices, sessions) have their own
             page: Profile is the person's public page. -->
        <section class="settings-card">
          <h2 class="card-title">Account</h2>

          <!-- navigate(), never href="#/...": the gateway <base href> would send it off
               this origin, where the passkey opens a different account. -->
          <div class="info-row account-row">
            <button class="account-link" onclick={() => navigate(accountPath())}>
              <span>Account & security</span>
              <span class="account-link-arrow" aria-hidden="true">→</span>
            </button>
          </div>
          <!-- Passkey accounts add devices: the phone's way to the scanner. A flag only -
               Account & security opens it where its own Add a device button is offered. -->
          {#if auth.kind === "passkey"}
            <div class="info-row account-row">
              <button class="account-link" onclick={() => navigate(accountPath({ addDevice: true }))}>
                <span>Add a device</span>
                <span class="account-link-arrow" aria-hidden="true">→</span>
              </button>
            </div>
          {/if}

          <!-- Permanent install entry for organisers and attendees alike (lazy chunk). -->
          {#if !isStandalone()}
            {#await import("../../pwa/InstallAppRow.svelte") then { default: InstallAppRow }}
              <InstallAppRow />
            {/await}
          {/if}

          {#if profile?.updatedAt}
            <div class="info-row">
              <span class="info-label">Last updated</span>
              <span class="info-value mono-sm">
                {new Date(profile.updatedAt).toLocaleDateString("en-GB", { day:"numeric", month:"short", year:"numeric" })}
              </span>
            </div>
          {/if}
        </section>

      </div>
    {/if}

    {#if activeTab === "passport"}
      <div class="tab-body">
        <PassportTab {badge} {networkBadge} />
      </div>
    {/if}

    {#if activeTab === "wallet"}
      <div class="tab-body">
        <!-- A spending wallet only ever funds a shop draw, so it goes with the
             rail (#124). Import left static: this file lazy-loads nothing, and
             the screen is already behind a tab. -->
        {#if FEATURES.shopAllowed && auth.kind === "passkey"}
          <SpendingWallet />
        {/if}
        <WalletTab />
      </div>
    {/if}

    {#if activeTab === "events"}
      <div class="tab-body">
        {#if eventsLoading}
          <div class="events-loading">
            <span class="spin-md"></span>
            <span>Loading your events…</span>
          </div>
        {:else if eventsFailed && events.length === 0}
          <div class="events-empty">
            <p class="empty-title">Couldn't load your events</p>
            <p class="empty-sub">They aren't lost — try again in a moment.</p>
          </div>
        {:else if events.length === 0}
          <div class="events-empty">
            <div class="empty-icon">
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
                <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
                <line x1="3" y1="10" x2="21" y2="10"/>
              </svg>
            </div>
            <p class="empty-title">No events yet</p>
            <p class="empty-sub">Events you create will appear here.</p>
            <button class="empty-cta" onclick={() => navigate("/creator")}>
              Create your first event
            </button>
          </div>
        {:else}
          {@render eventsLogToggle()}
          {#if eventsSubTab === "upcoming"}
            {@render eventsLogGrid(upcomingEvents, "Nothing upcoming — anything you publish next lands here.")}
          {:else}
            {@render eventsLogGrid(pastEvents, "Nothing in the past yet.")}
          {/if}
        {/if}
      </div>
    {/if}

  {:else}
    <!-- Non-owner: organiser's public events log -->
    <div class="tab-body">
      {#if !eventsLoaded}
        <div class="events-loading">
          <span class="spin-md"></span>
          <span>Loading events…</span>
        </div>
      {:else if eventsFailed && events.length === 0}
        <div class="events-empty">
          <p class="empty-title">Couldn't load these events</p>
          <p class="empty-sub">Try again in a moment.</p>
        </div>
      {:else if events.length === 0}
        <div class="events-empty">
          <div class="empty-icon">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
              <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
              <line x1="3" y1="10" x2="21" y2="10"/>
            </svg>
          </div>
          <p class="empty-title">No events yet</p>
          <p class="empty-sub">Events from this organiser will appear here.</p>
        </div>
      {:else}
        <h2 class="public-events-heading">Events</h2>
        {@render eventsLogToggle()}
        {#if eventsSubTab === "upcoming"}
          {@render eventsLogGrid(upcomingEvents, "No upcoming events right now.")}
        {:else}
          {@render eventsLogGrid(pastEvents, "No past events yet — this organiser's history will build up here.")}
        {/if}
      {/if}
    </div>
  {/if}

  {#if !isOwner && viewAddress}
    <footer class="profile-report">
      <a href={routeHref(reportPath("profile", viewAddress))}>{REPORT_LINK_LABEL}</a>
    </footer>
  {/if}
{/if}
</div>

{#if discardOpen && discardOffer}
  <DiscardNameDialog
    label={discardOffer}
    onclose={() => discardOpen = false}
    ondiscarded={() => { discardOffer = null; discardOpen = false; }}
  />
{/if}

<style>
  /* ── Page shell ──────────────────────────────────────────── */
  .profile-page {
    max-width: 640px;
    margin: -0.25rem auto 3rem;
  }

  .blocked-note {
    margin: 1.5rem 0;
    padding: 0.875rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    line-height: 1.5;
  }

  .profile-report {
    margin-top: 2rem;
    padding-top: 0.875rem;
    border-top: 1px solid var(--border);
    font-size: 0.8125rem;
  }
  .profile-report a { color: var(--text-muted); }
  .profile-report a:hover { color: var(--text); }

  /* ── Banner ──────────────────────────────────────────────── */
  .banner {
    height: 160px;
    border-radius: var(--radius-md);
    position: relative;
    overflow: hidden;
    margin-bottom: -56px;
  }

  .banner-noise {
    position: absolute;
    inset: 0;
    background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.06'/%3E%3C/svg%3E");
    opacity: 0.5;
  }

  .banner-vignette {
    position: absolute;
    inset: 0;
    background: linear-gradient(to bottom, transparent 40%, rgba(0,0,0,0.35) 100%);
  }

  /* ── Profile header ──────────────────────────────────────── */
  .profile-header {
    position: relative;
    display: flex;
    align-items: flex-end;
    gap: 1.25rem;
    padding: 0 0.5rem 1.25rem;
  }

  /* Avatar col */
  .avatar-col {
    flex-shrink: 0;
  }

  .avatar-ring {
    position: relative;
    display: inline-block;
    border-radius: 50%;
    border: 3px solid var(--bg);
    box-shadow: 0 4px 20px rgba(0,0,0,0.4);
  }

  .avatar-img {
    width: 88px;
    height: 88px;
    border-radius: 50%;
    object-fit: cover;
    display: block;
  }

  .avatar-cam {
    position: absolute;
    bottom: 1px;
    right: 1px;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: var(--bg-elevated);
    border: 1.5px solid var(--border);
    color: var(--text-secondary);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background var(--transition), border-color var(--transition), color var(--transition);
  }

  .avatar-cam:hover:not(:disabled) {
    background: var(--accent);
    border-color: var(--accent);
    color: #000;
  }

  .avatar-cam:disabled { opacity: 0.5; cursor: not-allowed; }

  .sr-only {
    position: absolute; width: 1px; height: 1px;
    padding: 0; margin: -1px; overflow: hidden;
    clip: rect(0,0,0,0); white-space: nowrap; border: 0;
  }

  /* Identity col */
  .identity-col {
    flex: 1;
    min-width: 0;
    padding-top: 2.5rem; /* push below avatar overlap zone */
  }

  .name-row {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    flex-wrap: wrap;
    margin-bottom: 0.25rem;
  }

  .cohort-mark {
    display: inline-flex;
    line-height: 0;
    cursor: help;
  }

  .display-name {
    margin: 0;
    font-size: 1.5rem;
    font-weight: 800;
    color: var(--text);
    letter-spacing: -0.025em;
    line-height: 1.15;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .kind-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    font-size: 0.625rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--text-muted);
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 100px;
    padding: 0.1875rem 0.5625rem 0.1875rem 0.4375rem;
    white-space: nowrap;
  }

  .kind-badge::before {
    content: "";
    display: inline-block;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--dot);
    flex-shrink: 0;
  }

  .ens-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    width: fit-content;
    font-family: "SF Mono", "Fira Code", monospace;
    font-size: 0.6875rem;
    font-weight: 600;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 22%, transparent);
    border-radius: 100px;
    padding: 0.1875rem 0.5625rem 0.1875rem 0.4375rem;
    margin-bottom: 0.5rem;
    white-space: nowrap;
  }

  .addr-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    font-family: "SF Mono", "Fira Code", monospace;
    font-size: 0.6875rem;
    color: var(--text-muted);
    padding: 0;
    background: none;
    border: none;
    cursor: pointer;
    transition: color var(--transition);
    margin-bottom: 0.5rem;
  }

  .addr-btn:hover { color: var(--accent); }

  .addr-text { letter-spacing: 0.02em; }

  .addr-chain { font-family: var(--font-body); }

  .header-bio {
    margin: 0 0 0.5rem;
    font-size: 0.875rem;
    color: var(--text-secondary);
    line-height: 1.6;
    max-width: 480px;
  }

  .header-links {
    display: flex;
    flex-wrap: wrap;
    gap: 0.625rem;
  }

  .hlink {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    font-size: 0.75rem;
    color: var(--text-muted);
    text-decoration: none;
    transition: color var(--transition);
  }

  .hlink:hover { color: var(--accent); }

  /* Skeletons */
  .skel { background: var(--bg-surface); border-radius: var(--radius-sm); animation: pulse 1.5s ease-in-out infinite; }
  .skel-name { width: 180px; height: 26px; margin-bottom: 0.5rem; }
  .skel-addr { width: 100px; height: 14px; }

  /* ── Tab nav ─────────────────────────────────────────────── */
  .tab-nav {
    display: flex;
    border-bottom: 1px solid var(--border);
    margin: 0 0 0;
    gap: 0;
  }

  .tab-btn {
    padding: 0.75rem 1.375rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text-muted);
    background: none;
    border: none;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    cursor: pointer;
    transition: color var(--transition), border-color var(--transition);
    white-space: nowrap;
  }

  .tab-btn:hover { color: var(--text-secondary); }

  .tab-active {
    color: var(--text);
    border-bottom-color: var(--accent);
  }

  /* ── Tab body ────────────────────────────────────────────── */
  .tab-body {
    padding-top: 1.5rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  /* ── Settings cards ──────────────────────────────────────── */
  .settings-card {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1.25rem 1.375rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  /* Attendee-gate unlock card */
  .unlock-card {
    border-color: color-mix(in srgb, var(--accent) 35%, var(--border));
    background: color-mix(in srgb, var(--accent) 4%, var(--bg-surface));
  }

  .unlock-row {
    display: flex;
    align-items: flex-start;
    gap: 0.875rem;
  }

  .unlock-icon {
    width: 38px;
    height: 38px;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: var(--radius-sm);
    color: var(--accent);
  }

  .unlock-text {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .unlock-title {
    margin: 0;
    font-size: 0.9375rem;
    font-weight: 700;
    color: var(--text);
    letter-spacing: -0.01em;
  }

  .unlock-sub {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--text-secondary);
    line-height: 1.55;
  }

  .card-title {
    margin: 0;
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
  }

  .card-hint {
    margin: -0.25rem 0 0;
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.55;
  }

  .ens-bind-error {
    margin: 0.5rem 0 0;
    font-size: 0.8125rem;
    color: #ef4444;
    line-height: 1.45;
  }

  .ens-bind-detail {
    display: block;
    color: var(--text-muted);
  }

  .ens-bind-warning {
    margin: 0.5rem 0 0;
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.45;
  }

  .ens-discard-offer {
    margin: 0.5rem 0 0;
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.55;
  }
  .ens-discard-offer code,
  .ens-bind-warning code { font-family: var(--font-mono); color: var(--text); }
  .ens-discard-btn {
    margin-left: 0.35rem;
    font: inherit;
    color: var(--accent);
    background: none;
    border: none;
    padding: 0;
    text-decoration: underline;
    cursor: pointer;
  }

  .save-error {
    margin: 0.5rem 0 0;
    font-size: 0.8125rem;
    color: #ef4444;
    line-height: 1.45;
  }

  .save-note {
    margin: 0.5rem 0 0;
    font-size: 0.8125rem;
    color: var(--text-secondary);
    line-height: 1.45;
  }

  /* Form fields */
  .field-group {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    position: relative;
  }

  .field-label {
    font-size: 0.6875rem;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .field-input {
    width: 100%;
    padding: 0.5625rem 0.75rem;
    font-size: 0.875rem;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    transition: border-color var(--transition);
    outline: none;
    box-sizing: border-box;
  }

  .field-input:focus {
    border-color: var(--accent);
  }

  .field-textarea {
    resize: vertical;
    min-height: 80px;
    font-family: inherit;
    line-height: 1.5;
  }

  .char-count {
    position: absolute;
    bottom: 0.5rem;
    right: 0.625rem;
    font-size: 0.625rem;
    color: var(--text-muted);
    pointer-events: none;
  }

  .field-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.875rem;
  }

  .save-btn {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.5625rem 1.375rem;
    font-size: 0.8125rem;
    font-weight: 700;
    background: var(--accent);
    color: #000;
    border: none;
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: opacity var(--transition), transform 0.1s ease;
    letter-spacing: -0.01em;
  }

  .save-btn:hover:not(:disabled) { opacity: 0.88; }
  .save-btn:active:not(:disabled) { transform: scale(0.97); }
  .save-btn:disabled { opacity: 0.35; cursor: not-allowed; }

  /* Info rows */
  .info-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.625rem 0;
    border-bottom: 1px solid var(--border);
  }

  .info-row:last-of-type { border-bottom: none; }

  .info-label {
    font-size: 0.8125rem;
    color: var(--text-secondary);
  }

  .account-row { padding: 0; }

  .account-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    min-height: 2.75rem;
    padding: 0;
    background: none;
    border: none;
    font: inherit;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
    text-align: left;
    cursor: pointer;
  }

  .account-link-arrow {
    color: var(--text-muted);
    transition: color var(--transition), transform var(--transition);
  }

  .account-link:hover .account-link-arrow {
    color: var(--accent-text);
    transform: translateX(2px);
  }

  .info-value {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text);
  }

  .mono-sm {
    font-family: "SF Mono", "Fira Code", monospace;
    font-size: 0.6875rem;
    color: var(--text-secondary);
    font-weight: 400;
  }

  /* ── Events grid ─────────────────────────────────────────── */
  .public-events-heading {
    margin: 0 0 1rem;
    font-size: 1rem;
    font-weight: 700;
    color: var(--text);
    letter-spacing: -0.01em;
  }

  /* Events log — segmented pill control. Deliberately NOT another underlined
     tab row (that's the top-level .tab-nav's job) — a filled pill toggle reads
     as a secondary, nested control and keeps the hierarchy legible. */
  .log-toggle {
    display: inline-flex;
    padding: 0.1875rem;
    gap: 0.125rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 999px;
    margin-bottom: 1rem;
  }

  .log-toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.375rem 0.875rem;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
    background: none;
    border: none;
    border-radius: 999px;
    cursor: pointer;
    transition: background var(--transition), color var(--transition);
  }

  .log-toggle-btn:hover { color: var(--text-secondary); }

  .log-toggle-active,
  .log-toggle-active:hover {
    background: var(--accent);
    color: var(--accent-ink);
  }

  .log-toggle-count {
    font-variant-numeric: tabular-nums;
    opacity: 0.7;
  }

  .log-toggle-active .log-toggle-count { opacity: 0.6; }

  .events-empty--nested {
    padding: 2rem 1rem;
    gap: 0;
  }

  .events-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 1rem;
  }

  .events-loading {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 3rem 0;
    justify-content: center;
    color: var(--text-muted);
    font-size: 0.875rem;
  }

  /* Empty state */
  .events-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    padding: 3.5rem 1rem;
    gap: 0.625rem;
  }

  .empty-icon {
    width: 64px;
    height: 64px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    color: var(--text-muted);
    margin-bottom: 0.5rem;
  }

  .empty-title {
    margin: 0;
    font-size: 1rem;
    font-weight: 700;
    color: var(--text);
    letter-spacing: -0.01em;
  }

  .empty-sub {
    margin: 0;
    font-size: 0.875rem;
    color: var(--text-muted);
    line-height: 1.5;
  }

  .empty-cta {
    margin-top: 0.75rem;
    padding: 0.5625rem 1.5rem;
    font-size: 0.8125rem;
    font-weight: 700;
    background: var(--accent);
    color: #000;
    border: none;
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: opacity var(--transition);
    letter-spacing: -0.01em;
  }

  .empty-cta:hover { opacity: 0.85; }

  /* ── Spinners ────────────────────────────────────────────── */
  .spin-xs {
    display: inline-block;
    width: 11px;
    height: 11px;
    border: 1.5px solid color-mix(in srgb, currentColor 25%, transparent);
    border-top-color: currentColor;
    border-radius: 50%;
    animation: spin 0.65s linear infinite;
    flex-shrink: 0;
  }

  .spin-md {
    display: inline-block;
    width: 20px;
    height: 20px;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
    flex-shrink: 0;
  }

  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes pulse { 0%, 100% { opacity: 0.4; } 50% { opacity: 0.8; } }

  /* ── Responsive ──────────────────────────────────────────── */
  @media (max-width: 480px) {
    .banner {
      height: 120px;
      border-radius: 0;
      margin-left: -1.25rem;
      margin-right: -1.25rem;
    }

    .profile-header {
      flex-direction: column;
      align-items: flex-start;
      gap: 0;
    }

    .identity-col {
      padding-top: 0.75rem;
    }

    .display-name { font-size: 1.25rem; }

    .field-row { grid-template-columns: 1fr; }

    .tab-btn { padding: 0.625rem 1rem; font-size: 0.8125rem; }
  }
</style>
