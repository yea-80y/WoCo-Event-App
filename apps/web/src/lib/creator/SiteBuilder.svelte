<script lang="ts">
  import { onDestroy } from "svelte";
  import { ETHERNA_GATEWAY_URL } from "../swarm/gateways.js";
  import { CANONICAL_APP_ORIGIN } from "../sub-ens/host-label.js";
  import { eventPageFeedTopic, subEnsWebUrl, type ClaimMode, type EventGeo, type EventTag, type OrderField, type PaymentConfig } from "@woco/shared";
  import { auth } from "../auth/auth-store.svelte.js";
  import { loginRequest } from "../auth/login-request.svelte.js";
  import { authPost } from "../api/client.js";
  import { router } from "../router/router.svelte.js";
  import EventEditor from "./events/EventEditor.svelte";
  import PublishButton from "./events/PublishButton.svelte";
  import StripeVerifyGate from "./events/StripeVerifyGate.svelte";
  import ImportUrlPanel, { type ImportPreview, type ImportTier } from "./events/ImportUrlPanel.svelte";
  import AdvancedSetup from "./builder/AdvancedSetup.svelte";
  import SiteSelector from "./builder/SiteSelector.svelte";
  import EventDomainPicker, { type EventDomainIntent } from "./builder/EventDomainPicker.svelte";
  import BackupNudge from "../components/recovery/BackupNudge.svelte";
  import { addSiteEvent, deployEventPage, type DeployEventPageResult } from "../api/sites.js";
  import { stampEventSubEns } from "../api/sub-ens.js";
  import { claimName } from "../sub-ens/claim-name.js";
  import NamePointerPrompt from "../components/sub-ens/NamePointerPrompt.svelte";
  import { describeSubEnsError, subEnsErrorDetail, subEnsErrorFrom } from "../sub-ens/errors.js";
  import { ApiError } from "../api/errors.js";
  import { registerDomain, verifyDomainDns, type DomainEntry } from "../api/domains.js";
  import { newSeatedDraft, publishableSeries, type Admission, type SeatedDraft } from "./seating/seated-draft.js";

  const apiUrl = import.meta.env.VITE_API_URL ?? "";
  const advanced = $derived(router.params.advanced === "1");

  // ── Wizard step ───────────────────────────────────────────────────────────────
  let step = $state(1);

  // Step 1 — event creation
  type SeriesDraft = {
    seriesId: string;
    name: string;
    description: string;
    totalSupply: number;
    wave?: string;
    saleStart?: string;
    saleEnd?: string;
    payment?: PaymentConfig;
  };

  let eventTitle = $state("");
  let eventTagline = $state("");
  let eventDescription = $state("");
  let eventStartDate = $state("");
  let eventEndDate = $state("");
  let eventLocation = $state("");
  // The place search's coordinates drive the "near me" filter on Discover.
  let eventGeo = $state<EventGeo | undefined>(undefined);
  let eventTags = $state<EventTag[]>([]);
  let eventImageDataUrl = $state<string | null>(null);
  let eventSeries = $state<SeriesDraft[]>([]);
  let eventOrderFields = $state<OrderField[]>([]);
  let claimMode = $state<ClaimMode>("email");
  let collectEmail = $state(true);
  let collectInfo = $state(false);
  let cryptoRecipientMissing = $state(false);
  // null = checking · false = unverified · true = Stripe charges_enabled. Only
  // gates publish when the event takes card payments (crypto-only is not gated on
  // Stripe — see docs/EVENT_CREATION_ANTI_ABUSE.md).
  let stripeVerified = $state<boolean | null>(null);
  // The two routes (docs/SEATING.md): both drafts kept, only the chosen one published.
  let admission = $state<Admission>("general");
  let seatedDraft = $state<SeatedDraft>(newSeatedDraft("GBP"));
  let standingToo = $state(false);
  // Seats always sell by card.
  const anyCardEnabled = $derived(admission === "seated" || eventSeries.some((s) => s.payment?.stripeEnabled === true));
  let createdEventId = $state<string | null>(null);
  let importedTiers = $state<ImportTier[] | null>(null);

  function applyImport(p: ImportPreview) {
    if (p.name)        eventTitle       = p.name;
    if (p.tagline)     eventTagline     = p.tagline;
    if (p.description) eventDescription = p.description;
    if (p.startDate)   eventStartDate   = p.startDate;
    if (p.location)    eventLocation    = p.location;
    if (p.tiers && p.tiers.length > 0) importedTiers = p.tiers;
  }

  function onEventPublished(eventId: string) {
    createdEventId = eventId;
    step = 2;
  }

  // Step 2 — deploy targets
  // Event pages are always stored on and served by Etherna (owner decision
  // 2026-09-22): the organiser no longer picks a gateway.
  const gatewayUrl = ETHERNA_GATEWAY_URL;
  let listOnWoco = $state(false);
  let selectedSiteIds = $state<string[]>([]);
  let siteAddErrors = $state<Record<string, string>>({});

  // Sub-ENS for this event — intent captured here, acted on after deploy (needs contentHash)
  let domainIntent = $state<EventDomainIntent>({ mode: "none" });
  let subEnsPhase = $state<"idle" | "pending" | "pointing" | "sign" | "done" | "error">("idle");
  let subEnsLabel = $state("");
  let subEnsError = $state<string | null>(null);
  /** Why the name waits for its button after the background attempt, when there is a reason to show. */
  let pointerNote = $state<string | null>(null);
  /** An error a Retry cannot fix (the page's address was not this account's). */
  let subEnsNoRetry = $state(false);
  /** The feed signer this device signed the page's feed with: the owner a name may follow. */
  let pageFeedOwner = $state<string | null>(null);
  /** This page's feed manifest, worked out from the organiser's own feed signer (never
   *  prompts): a name already pointing at it needs nothing signed on a republish. */
  let ownPageManifest = $state<string | null>(null);
  /** A name that registered fine but did not make it onto the event feed. */
  let subEnsStampWarning = $state<{ title: string; detail?: string } | null>(null);

  // Step 3 — live + domain (deploy state)
  let deploying = $state(false);
  let deployError = $state<string | null>(null);
  /** Set while a first publish waits out storage's one-minute pause (#943). */
  let deployWaitNote = $state("");
  /** The running deploy's wait: nothing more is sent once the builder is gone. */
  let deployAbort: AbortController | null = null;
  onDestroy(() => deployAbort?.abort());
  let deployResult = $state<(DeployEventPageResult & { feedSigned: boolean }) | null>(null);

  let listingOnWoco = $state(false);
  let wocoListError = $state<string | null>(null);
  let wocoListed = $state(false);
  let addingToSites = $state(false);

  let customDomainInput = $state("");
  let domainRegistering = $state(false);
  let domainVerifying = $state(false);
  let domainEntry = $state<DomainEntry | null>(null);
  let domainError = $state<string | null>(null);

  async function handleRegisterDomain() {
    if (!createdEventId || !deployResult || domainRegistering) return;
    const hostname = customDomainInput.trim().toLowerCase();
    if (!hostname) { domainError = "Enter a hostname"; return; }
    domainError = null;
    domainRegistering = true;
    try {
      await auth.ensureOrganiserUnlock();
      domainEntry = await registerDomain(
        hostname,
        createdEventId,
        deployResult.contentHash,
        deployResult.feedManifestHash,
      );
    } catch (err) {
      domainError = err instanceof Error ? err.message : "Registration failed";
    } finally {
      domainRegistering = false;
    }
  }

  async function handleVerifyDomain() {
    if (!domainEntry || domainVerifying) return;
    domainError = null;
    domainVerifying = true;
    try {
      const result = await verifyDomainDns(domainEntry.hostname);
      if (result.verified) {
        domainEntry = { ...domainEntry, verified: true, verifiedAt: new Date().toISOString() };
      } else {
        domainError = result.error || "DNS not yet configured";
      }
    } catch (err) {
      domainError = err instanceof Error ? err.message : "Verification failed";
    } finally {
      domainVerifying = false;
    }
  }

  // Never a gateway path (#576): the event's WoCo name once it points at this
  // page, else the event in the app.
  const eventSiteUrl = $derived(
    !deployResult || !createdEventId
      ? ""
      : subEnsPhase === "done" && subEnsLabel
        ? subEnsWebUrl(subEnsLabel)
        : `${CANONICAL_APP_ORIGIN}/#/event/${createdEventId}`
  );
  const dashboardUrl = $derived(
    eventSiteUrl ? `${CANONICAL_APP_ORIGIN}/#/creator/events/${createdEventId}` : ""
  );
  const ensHash = $derived(deployResult?.feedManifestHash ? `bzz://${deployResult.feedManifestHash}` : "");

  // The name follows the page's FEED only when this deploy's update was signed
  // with the organiser's own key (#614) - never on the server's word alone.
  // Otherwise the fixed page version, which no key can change.
  const pointerFollowsFeed = $derived(
    !!deployResult && deployResult.feedOwner === "client" && deployResult.feedSigned && !!deployResult.feedManifestHash,
  );
  const pointerTarget = $derived(
    deployResult ? (pointerFollowsFeed ? deployResult.feedManifestHash : deployResult.contentHash) : "",
  );

  $effect(() => {
    const id = createdEventId;
    ownPageManifest = null;
    if (!id) return;
    let live = true;
    void (async () => {
      const owner = await auth.getContentFeedSignerAddress().catch(() => null);
      if (!owner) return;
      const { feedManifestFor } = await import("../swarm/feed-manifest-address.js");
      if (live) ownPageManifest = feedManifestFor(owner, eventPageFeedTopic(id));
    })();
    return () => {
      live = false;
    };
  });

  // The name this deploy will point at the page, if any: a new one, or one of the
  // organiser's own that is not on this page's feed already. Its signature is asked for
  // at the Deploy tap, so the name follows with no second tap (`pointName`).
  const nameToPoint = $derived(
    domainIntent.mode === "new"
      ? domainIntent.label
      : domainIntent.mode === "existing" &&
          domainIntent.label &&
          !(ownPageManifest && domainIntent.currentTarget === ownPageManifest)
        ? domainIntent.label
        : "",
  );

  async function deployToSwarm(): Promise<(DeployEventPageResult & { feedSigned: boolean }) | null> {
    if (!createdEventId) return null;
    try {
      // The page's feed is the organiser's own (#614): this key signs each
      // update, so a name bound to it follows every republish unsigned. The
      // name is sent only to ask whether it already follows the feed.
      const feedSigner = await auth.getContentFeedSigner();
      deployAbort?.abort();
      const abort = new AbortController();
      deployAbort = abort;
      const json = await deployEventPage(
        createdEventId,
        {
          apiUrl,
          gatewayUrl: gatewayUrl.trim(),
          ...(domainIntent.mode === "existing" && domainIntent.label ? { subEnsLabel: domainIntent.label } : {}),
        },
        feedSigner,
        {
          signal: abort.signal,
          onWait: () => { deployWaitNote = "Saving your page… (this can take about a minute the first time)"; },
        },
      ).finally(() => {
        deployWaitNote = "";
        if (deployAbort === abort) deployAbort = null;
      });
      if (json.ok && json.data) {
        deployResult = { ...json.data, feedSigned: json.feedSigned };
        pageFeedOwner = json.feedSigned && feedSigner ? feedSigner.address : null;
        return deployResult;
      }
      deployError = json.error || "Deploy failed";
      return null;
    } catch (e) {
      deployError = e instanceof Error ? e.message : "Deploy failed";
      return null;
    }
  }

  async function createWocoListing() {
    if (!createdEventId) return;
    listingOnWoco = true;
    wocoListError = null;
    // The server resolves an unlisted client-signed event from trusted sources
    // only: its event cache (primed at publish) or our platform-written creator
    // index — a client-supplied signer carrier is deliberately not accepted.
    // Right after publish the event can briefly not be readable by /list (its
    // verify-creator read races feed propagation → 400). Retry with backoff before
    // surfacing an error, so the organiser doesn't have to click retry by hand.
    try {
      let lastErr = "";
      for (let attempt = 0; attempt < 4; attempt++) {
        const result = await authPost<{ eventId: string }>(
          `/api/events/${createdEventId}/list`,
          { sourceApiUrl: apiUrl },
        );
        if (result.ok) { wocoListed = true; return; }
        lastErr = (result as { error?: string }).error || "WoCo listing failed";
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
      wocoListError = lastErr;
    } catch (e) {
      wocoListError = e instanceof Error ? e.message : "WoCo listing failed";
    } finally {
      listingOnWoco = false;
    }
  }

  // Route the chosen sub-ENS at the freshly deployed event page. "new" mints an
  // EMPTY name through the WoCo sponsor wallet — every login kind (#489); then,
  // in both modes, the HOLDER signs the pointer (registrar v2.2): in the background
  // when it can (`pointName`), else with their click (`NamePointerPrompt`). The
  // target is the page's FEED when this deploy's update was signed with the
  // organiser's own key (#614), so later republishes ask nothing; otherwise the
  // fixed page version.
  async function runSubEnsTask() {
    const intent = domainIntent;
    if (intent.mode === "none") return;
    if (intent.mode === "new" && !intent.label) {
      subEnsPhase = "error";
      subEnsError = "Enter and confirm an available domain in step 2 before deploying.";
      return;
    }

    subEnsError = null;
    subEnsNoRetry = false;
    subEnsStampWarning = null;
    subEnsLabel = intent.label;
    if (intent.mode === "existing") {
      // Already following this page's feed: nothing to sign (#614).
      if (pointerFollowsFeed && deployResult?.subEns?.status === "ok") subEnsPhase = "done";
      else await pointName();
      return;
    }
    subEnsPhase = "pending";
    try {
      // Under Safe the name goes on the account's own list first, minted only once it is there (rule C).
      const res = await claimName(intent.label);
      if (!res.ok) {
        const d = describeSubEnsError({ error: res.error, data: (res as { data?: { windowResetsAt?: number } }).data });
        const detail = subEnsErrorDetail(d);
        subEnsPhase = "error";
        subEnsError = `${d.title}${detail ? ` ${detail}` : ""}`;
        return;
      }
    } catch (e) {
      subEnsPhase = "error";
      subEnsError = e instanceof Error ? e.message : "Couldn't claim the domain";
      return;
    }
    await pointName();
  }

  /**
   * Point the name with no second tap, when this deploy allows it: the page's feed is
   * the organiser's own and this device signed its update, and this sign-in can sign as
   * the holder. The key comes from the Deploy tap's confirm, so nothing here may ask for
   * a passkey; anything short of done leaves the button, which can.
   */
  async function pointName() {
    pointerNote = null;
    const eventId = createdEventId;
    // A wallet asks for every signature itself: straight to the button.
    const kernelKind = auth.kind === "passkey" || auth.kind === "web3auth";
    if (!pointerFollowsFeed || !pageFeedOwner || !eventId || !auth.isAccountOwner || !kernelKind) {
      subEnsPhase = "sign";
      return;
    }
    subEnsPhase = "pointing";
    try {
      const { autoPointName } = await import("../sub-ens/auto-pointer.js");
      const outcome = await autoPointName(
        subEnsLabel,
        pointerTarget,
        { owner: pageFeedOwner, topic: eventPageFeedTopic(eventId) },
        (typed) => auth.signTypedDataAsHolder(typed, { silent: true }),
      );
      if (outcome.kind === "done") return onSubEnsPointed();
      if (outcome.kind === "refused") {
        subEnsPhase = "error";
        subEnsNoRetry = true;
        subEnsError = outcome.error instanceof Error ? outcome.error.message : "Couldn't point the domain";
        return;
      }
      // Only the relay's refusals say something to act on; a name the RPC has not
      // caught up with yet reads as an alarming digest mismatch, and the button works.
      if (outcome.error instanceof ApiError) {
        const d = subEnsErrorFrom(outcome.error, "Couldn't point the domain");
        const detail = subEnsErrorDetail(d);
        pointerNote = `${d.title}${detail ? ` ${detail}` : ""}`;
      } else if (outcome.error) {
        console.warn("[sub-ens] background pointer handed to the button:", outcome.error);
      }
    } catch (e) {
      console.error("[sub-ens] background pointer failed:", e);
    }
    subEnsPhase = "sign";
  }

  /** The holder signed and the pointer landed: now the event page may show the
   *  name. Display hint only — non-fatal, but not silent (#484). */
  function onSubEnsPointed() {
    if (createdEventId) void stampEventLabel(subEnsLabel, createdEventId);
    subEnsPhase = "done";
  }

  /**
   * Write the name onto the event feed as a display hint. Two failure shapes
   * to catch, not one: `stampEventSubEns` resolves `{ ok: false }` for a server
   * refusal and THROWS when the owner's SOC re-signature fails. After a pointer it
   * runs with no tap, so it never asks for the signer then; its Retry (`ask`) may.
   */
  async function stampEventLabel(label: string, eventId: string, ask = false) {
    subEnsStampWarning = null;
    const warn = (reason: string | undefined) => {
      const described = describeSubEnsError({ error: reason });
      subEnsStampWarning = {
        title: "Claimed, but the event page can't show the domain yet.",
        detail: subEnsErrorDetail(described) ?? described.title,
      };
    };
    try {
      // Pass the content-feed signer so a client-owned event feed can re-sign
      // the SOC with the label (the server can't write the user's feed).
      const signer = ask ? await auth.getContentFeedSigner() : await auth.getContentFeedSignerIfPresent();
      if (!signer) return warn(undefined);
      const res = await stampEventSubEns(label, eventId, signer);
      if (!res.ok) warn(res.error);
    } catch (e) {
      warn(e instanceof Error ? e.message : undefined);
    }
  }

  function retryStamp() {
    if (subEnsLabel && createdEventId) void stampEventLabel(subEnsLabel, createdEventId, true);
  }

  // Background post-deploy work. The deployed site is live the moment
  // /api/site/deploy returns; site-event additions and WoCo directory listing
  // are additive — both endpoints are idempotent on the server (set-add /
  // no-op-if-listed). Running them inline blocked step → 3 for minutes when
  // the global directory had grown to multiple paged feed writes.
  async function runPostDeployTasks(targetSiteIds: string[]) {
    if (createdEventId && targetSiteIds.length > 0) {
      addingToSites = true;
      const next: Record<string, string> = {};
      try {
        const siteResults = await Promise.allSettled(
          targetSiteIds.map(id => addSiteEvent(id, createdEventId!)),
        );
        siteResults.forEach((r, i) => {
          const id = targetSiteIds[i];
          if (r.status === "rejected") {
            next[id] = (r.reason as Error)?.message ?? "Failed";
          } else if (r.status === "fulfilled") {
            const v = r.value as { ok?: boolean; error?: string };
            if (!v?.ok) next[id] = v?.error ?? "Failed";
          }
        });
      } finally {
        siteAddErrors = next;
        addingToSites = false;
      }
    }
    if (listOnWoco && !wocoListed) await createWocoListing();
  }

  async function handleDeploy() {
    deploying = true;
    deployError = null;
    deployResult = null;
    pageFeedOwner = null;
    try {
      // A name to point asks here, at the tap, for the key that signs it later.
      await auth.ensureOrganiserUnlock({ holderKey: !!nameToPoint && auth.isAccountOwner });
      const deployed = await deployToSwarm();
      if (!deployed) return;

      // Advance the wizard immediately — site is live. Background tasks
      // surface their status via step-3 UI (addingToSites, siteAddErrors,
      // listingOnWoco, wocoListError, wocoListed, subEnsPhase).
      siteAddErrors = {};
      step = 3;
      void runPostDeployTasks([...selectedSiteIds]);
      void runSubEnsTask();
    } catch (e) {
      deployError = e instanceof Error ? e.message : "Unexpected error during deploy";
    } finally {
      deploying = false;
    }
  }

  function retrySiteAdditions() {
    const failedIds = Object.keys(siteAddErrors);
    if (failedIds.length === 0) return;
    void runPostDeployTasks(failedIds);
  }

  function retrySubEns() {
    if (deployResult) void runSubEnsTask();
  }

  const subEnsName = $derived(subEnsLabel ? `${subEnsLabel}.woco.eth` : "");

  function copyText(text: string) { navigator.clipboard.writeText(text); }
</script>

<!-- ── Wizard shell ──────────────────────────────────────────────────────────── -->
<div class="wizard">

  <!-- Progress bar (3 steps) -->
  <div class="progress-bar">
    {#each [1,2,3] as n}
      <div class="progress-step" class:done={step > n} class:active={step === n} class:future={step < n}>
        <div class="progress-dot">{step > n ? "✓" : n}</div>
        <span class="progress-label">
          {n === 1 ? "Event" : n === 2 ? "Deploy" : "Live"}
        </span>
      </div>
      {#if n < 3}
        <div class="progress-line" class:done={step > n}></div>
      {/if}
    {/each}
  </div>

  <!-- ── Step 1: Event creation ────────────────────────────────────────────── -->
  {#if step === 1}
    <div class="step-content">
      <h2>Step 1 — Create your event</h2>
      <p class="step-intro">
        Fill in your event details. Everything is signed with your account, so only
        you can change it.
      </p>

      {#if !auth.isConnected}
        <div class="auth-prompt">
          <p>Sign in to create the event.</p>
          <button class="btn-primary" onclick={() => loginRequest.request()}>Sign in</button>
        </div>
      {:else}
        <div class="event-form">
          {#if anyCardEnabled}
            <StripeVerifyGate bind:verified={stripeVerified} />
          {/if}

          <ImportUrlPanel onapply={applyImport} />

          <EventEditor
            bind:title={eventTitle}
            bind:tagline={eventTagline}
            bind:description={eventDescription}
            bind:startDate={eventStartDate}
            bind:endDate={eventEndDate}
            bind:location={eventLocation}
            bind:geo={eventGeo}
            bind:tags={eventTags}
            bind:imageDataUrl={eventImageDataUrl}
            bind:series={eventSeries}
            bind:orderFields={eventOrderFields}
            bind:claimMode
            bind:collectEmail
            bind:collectInfo
            bind:cryptoRecipientMissing
            bind:importedTiers
            bind:admission
            bind:seated={seatedDraft}
            bind:standingToo
          />

          <PublishButton
            title={eventTitle}
            tagline={eventTagline}
            description={eventDescription}
            startDate={eventStartDate}
            endDate={eventEndDate}
            location={eventLocation}
            geo={eventGeo}
            tags={eventTags}
            imageDataUrl={eventImageDataUrl}
            series={publishableSeries(admission, $state.snapshot(seatedDraft), standingToo, eventSeries)}
            orderFields={collectInfo ? eventOrderFields : undefined}
            {claimMode}
            {apiUrl}
            {gatewayUrl}
            skipAutoList
            label="Create event →"
            disabled={cryptoRecipientMissing || (anyCardEnabled && stripeVerified !== true)}
            disabledReason={anyCardEnabled && stripeVerified !== true
              ? "Verify your Stripe account above to accept card payments — or turn card payments off."
              : cryptoRecipientMissing
                ? "Connect a wallet for crypto payouts above, or disable crypto on all tiers."
                : undefined}
            onpublished={onEventPublished}
          />
        </div>
      {/if}
    </div>

  <!-- ── Step 2: Deploy targets ────────────────────────────────────────────── -->
  {:else if step === 2}
    <div class="step-content">
      <h2>Step 2 — Deploy</h2>
      <p class="step-intro">
        Choose where your event appears, then deploy your event page in one click.
      </p>

      {#if createdEventId}
        <div class="success-banner">
          Event created ✓ &nbsp;<code>{createdEventId}</code>
        </div>
      {/if}

      <div class="list-woco-card">
        <label class="checkbox-option list-woco-check">
          <input type="checkbox" bind:checked={listOnWoco} />
          <div>
            <strong>List this event on WoCo</strong>
            <p class="note">
              Appears in WoCo's public directory at
              <a href="https://woco.eth.limo" target="_blank" rel="noopener">woco.eth.limo</a>.
            </p>
          </div>
        </label>
      </div>

      <div class="field-group">
        <SiteSelector bind:selectedSiteIds />
        {#if Object.keys(siteAddErrors).length > 0}
          {#each Object.entries(siteAddErrors) as [siteId, err]}
            <p class="site-add-error">Could not add to site <code>{siteId}</code>: {err}</p>
          {/each}
        {/if}
      </div>

      <EventDomainPicker bind:intent={domainIntent} />

      {#if deployError}
        <div class="create-error">
          <strong>Deploy failed</strong>
          <p>{deployError}</p>
        </div>
      {/if}

      {#if deploying}
        <div class="progress-status">
          <div class="spinner"></div>
          <span>{deployWaitNote || "Deploying your event page. This takes 20–60 seconds…"}</span>
        </div>
      {/if}

      {#if nameToPoint && auth.isAccountOwner}
        <p class="deploy-name-note">
          {domainIntent.mode === "existing" && domainIntent.currentTarget
            ? `Publishing also moves ${nameToPoint}.woco.eth to this page - it currently opens another page.`
            : `Publishing also points ${nameToPoint}.woco.eth at this page.`}
        </p>
      {/if}

      <div class="nav-row">
        <button class="btn-ghost" onclick={() => step = 1}>&larr; Back</button>
        <button
          class="btn-primary deploy-btn"
          disabled={deploying || !createdEventId}
          onclick={handleDeploy}
        >
          {deploying ? "Deploying…" : "Deploy event page →"}
        </button>
      </div>
    </div>

  <!-- ── Step 3: Live ───────────────────────────────────────────────────────── -->
  {:else if step === 3}
    <div class="step-content">
      <h2>Step 3 — Live</h2>

      <div class="deploy-done-banner">
        &#9989; Your event page is deployed
      </div>

      <!-- Event site URL -->
      <div class="output-section">
        <div class="output-section-header">
          <span class="output-section-title">Event site</span>
          <a class="btn-primary output-launch-btn" href={eventSiteUrl} target="_blank" rel="noopener">
            Launch &#8599;
          </a>
        </div>
        <div class="output-url-row">
          <code class="output-url">{eventSiteUrl}</code>
          <button class="btn-ghost copy-btn" onclick={() => copyText(eventSiteUrl)}>Copy</button>
        </div>
        <!-- TEMPORARY: remove once Etherna ships the change that makes a new page open straight away. -->
        <p class="output-hint">
          New event pages can take around 5 minutes to open after publishing. This is temporary - we're fixing it.
        </p>
      </div>

      <!-- Dashboard URL -->
      <div class="output-section">
        <div class="output-section-header">
          <span class="output-section-title">Organiser dashboard</span>
        </div>
        <div class="output-url-row">
          <code class="output-url">{dashboardUrl}</code>
          <button class="btn-ghost copy-btn" onclick={() => copyText(dashboardUrl)}>Copy</button>
        </div>
        <p class="output-hint">Sign in to see your orders and manage your event. Bookmark this.</p>
      </div>

      <!-- Announce — the moment the event goes live is the moment the organiser
           is primed to tell their list about it. -->
      {#if createdEventId}
        <div class="output-section">
          <div class="output-section-header">
            <span class="output-section-title">Announce it</span>
          </div>
          <p class="output-hint">
            Email the contacts in your audience — the composer opens with this event's
            artwork, date and ticket link already attached.
          </p>
          <button
            class="btn-primary"
            style="margin-top: 0.5rem;"
            onclick={() => router.navigate(`/creator/audience?announce=${encodeURIComponent(createdEventId!)}`)}
          >Announce to your audience</button>
        </div>
      {/if}

      <BackupNudge />

      <!-- The event's free .woco.eth domain -->
      {#if subEnsPhase !== "idle"}
        <div class="output-section subens-section" class:subens-done={subEnsPhase === "done"}>
          <div class="output-section-header">
            <span class="output-section-title">Event domain</span>
          </div>
          {#if subEnsPhase === "pending"}
            <div class="progress-status">
              <div class="spinner"></div>
              <span>Claiming <code>{subEnsName}</code>…</span>
            </div>
          {:else if subEnsPhase === "pointing"}
            <div class="progress-status">
              <div class="spinner"></div>
              <span>Pointing <code>{subEnsName}</code> at this page…</span>
            </div>
          {:else if subEnsPhase === "sign" && deployResult}
            <NamePointerPrompt
              label={subEnsLabel}
              target={pointerTarget}
              targetIsFeed={pointerFollowsFeed}
              feedOwner={pointerFollowsFeed ? "client" : undefined}
              feed={pointerFollowsFeed && pageFeedOwner && createdEventId
                ? { owner: pageFeedOwner, topic: eventPageFeedTopic(createdEventId) }
                : undefined}
              note={pointerNote}
              purpose="event-page"
              ondone={onSubEnsPointed}
            />
          {:else if subEnsPhase === "done"}
            <div class="subens-claimed">
              <span class="subens-name">{subEnsName}</span>
              <span class="subens-arrow">→ this event</span>
              <a class="subens-open" href={subEnsWebUrl(subEnsLabel)} target="_blank" rel="noopener" title="Open this domain">
                Open ↗
              </a>
            </div>
            <p class="output-hint">Your event domain now opens this event page.</p>
          {:else if subEnsPhase === "error"}
            <div class="create-error" style="margin: 0;">{subEnsError}</div>
            {#if !subEnsNoRetry && !(domainIntent.mode === "new" && !domainIntent.label)}
              <button class="btn-primary" style="margin-top: 0.75rem;" onclick={retrySubEns}>Retry</button>
            {/if}
          {/if}
          {#if subEnsStampWarning}
            <p class="subens-stamp-warning">
              {subEnsStampWarning.title}
              {#if subEnsStampWarning.detail}<span class="subens-stamp-reason">{subEnsStampWarning.detail}</span>{/if}
              <button class="subens-stamp-retry" onclick={retryStamp}>Retry</button>
            </p>
          {/if}
        </div>
      {/if}

      <!-- Custom domain -->
      <div class="output-section">
        <div class="output-section-header">
          <span class="output-section-title">Your own domain</span>
        </div>

        {#if domainEntry?.verified}
          <div class="domain-verified-banner">
            Your site is live at <strong>{domainEntry.hostname}</strong>
          </div>
          <div class="output-url-row" style="margin-top: 0.5rem;">
            <a class="btn-primary output-launch-btn" href="https://{domainEntry.hostname}" target="_blank" rel="noopener">
              Visit site &#8599;
            </a>
          </div>

        {:else if domainEntry}
          <p class="domain-instruction">Add this DNS record to <strong>{domainEntry.hostname}</strong>:</p>
          <div class="dns-record">
            <div class="dns-record-row">
              <span class="dns-label">Type</span><code class="dns-value">CNAME</code>
            </div>
            <div class="dns-record-row">
              <span class="dns-label">Name</span><code class="dns-value">{domainEntry.hostname.split('.')[0]}</code>
            </div>
            <div class="dns-record-row">
              <span class="dns-label">Target</span><code class="dns-value">{domainEntry.cnameTarget || "sites.woco-net.com"}</code>
            </div>
          </div>
          {#if domainError}<p class="domain-error">{domainError}</p>{/if}
          <button class="btn-primary" style="margin-top: 0.75rem;" onclick={handleVerifyDomain} disabled={domainVerifying}>
            {domainVerifying ? "Checking DNS…" : "Verify domain"}
          </button>

        {:else}
          <p class="output-hint">Point your own domain at this event site.</p>
          <div class="domain-input-row">
            <input type="text" class="domain-input" placeholder="events.mycompany.com"
              bind:value={customDomainInput}
              onkeydown={(e) => e.key === "Enter" && handleRegisterDomain()} />
            <button class="btn-primary" onclick={handleRegisterDomain} disabled={domainRegistering || !customDomainInput.trim()}>
              {domainRegistering ? "Registering…" : "Add domain"}
            </button>
          </div>
          {#if domainError}<p class="domain-error">{domainError}</p>{/if}
        {/if}
      </div>

      <!-- Site additions (background; spinner while pending, retry on partial failure) -->
      {#if selectedSiteIds.length > 0 && (addingToSites || Object.keys(siteAddErrors).length > 0)}
        <div class="woco-listing-section">
          {#if addingToSites}
            <div class="progress-status">
              <div class="spinner"></div>
              <span>Adding to {Object.keys(siteAddErrors).length > 0 ? Object.keys(siteAddErrors).length : selectedSiteIds.length} of your sites…</span>
            </div>
          {:else if Object.keys(siteAddErrors).length > 0}
            {#each Object.entries(siteAddErrors) as [siteId, err]}
              <p class="site-add-error">Could not add to site <code>{siteId}</code>: {err}</p>
            {/each}
            <button class="btn-primary" style="margin-top: 0.75rem;" onclick={retrySiteAdditions} disabled={addingToSites}>
              Retry site additions
            </button>
          {/if}
        </div>
      {/if}

      <!-- WoCo listing (shown only if opted in and still pending or errored) -->
      {#if listOnWoco && (!wocoListed || wocoListError)}
        <div class="woco-listing-section">
          {#if wocoListed}
            <div class="woco-listed-banner">&#127881; Listed on WoCo!</div>
          {:else if wocoListError}
            <div class="create-error" style="margin: 0;">{wocoListError}</div>
            <button class="btn-primary" style="margin-top: 0.75rem;" onclick={createWocoListing} disabled={listingOnWoco}>
              Retry WoCo listing
            </button>
          {:else if listingOnWoco}
            <div class="progress-status"><div class="spinner"></div><span>Adding to WoCo directory…</span></div>
          {/if}
        </div>
      {/if}

      <!-- Advanced: the raw hashes, for an organiser pointing a .eth domain of their own -->
      {#if deployResult}
        <details class="hash-details">
          <summary>Advanced</summary>
          <p class="output-hint">
            For a .eth domain you already own: set its content record at
            <a href="https://app.ens.domains" target="_blank" rel="noopener">app.ens.domains</a>
            to {pointerFollowsFeed ? "the stable address below. It stays the same when you redeploy." : "this version's address below."}
          </p>
          {#if pointerFollowsFeed}
            <div class="hash-row">
              <span class="hash-label">Stable address</span>
              <code class="hash-val">{ensHash}</code>
              <button class="btn-ghost copy-btn" onclick={() => copyText(ensHash)}>Copy</button>
            </div>
          {/if}
          <div class="hash-row">
            <span class="hash-label">This version</span>
            <code class="hash-val">bzz://{deployResult.contentHash}</code>
            <button class="btn-ghost copy-btn" onclick={() => copyText(`bzz://${deployResult!.contentHash}`)}>Copy</button>
          </div>
        </details>
      {/if}

      <div class="nav-row" style="margin-top: 1rem;">
        <span></span>
        <button class="btn-ghost" disabled={subEnsPhase === "pointing"} onclick={() => { step = 2; deployResult = null; pageFeedOwner = null; }}>
          &larr; Change config &amp; redeploy
        </button>
      </div>
    </div>
  {/if}
</div>

<!-- Advanced setup panel shown via ?advanced=1 -->
{#if advanced}
  <AdvancedSetup {gatewayUrl} />
{/if}

<style>
  .wizard {
    max-width: 680px;
    margin: 0 auto;
  }

  /* ── Progress bar ─────────────────────────────────────────────────────────── */
  .progress-bar {
    display: flex;
    align-items: center;
    margin-bottom: 2.5rem;
    gap: 0;
  }

  .progress-step {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.25rem;
    flex-shrink: 0;
  }

  .progress-dot {
    width: 2rem;
    height: 2rem;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    font-weight: 700;
    transition: all var(--transition);
  }

  .progress-step.done .progress-dot { background: var(--success); color: var(--accent-ink); }
  .progress-step.active .progress-dot {
    background: var(--accent);
    color: var(--accent-ink);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent);
  }
  .progress-step.future .progress-dot { background: var(--bg-elevated); color: var(--text-muted); border: 1px solid var(--border); }

  .progress-label {
    font-size: 0.625rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }

  .progress-step.done .progress-label,
  .progress-step.active .progress-label { color: var(--text-secondary); }
  .progress-step.future .progress-label { color: var(--text-muted); }

  .progress-line {
    flex: 1;
    height: 2px;
    background: var(--border);
    margin-bottom: 1.25rem;
    transition: background var(--transition);
  }
  .progress-line.done { background: var(--success); }

  /* ── Step content ─────────────────────────────────────────────────────────── */
  .step-content { display: flex; flex-direction: column; gap: 1.5rem; }

  h2 { color: var(--text); font-size: 1.375rem; font-weight: 700; margin: 0; letter-spacing: -0.01em; }

  .step-intro { color: var(--text-secondary); font-size: 0.9375rem; line-height: 1.6; margin: 0; }

  /* ── Auth prompt ──────────────────────────────────────────────────────────── */
  .auth-prompt {
    text-align: center; padding: 2.5rem;
    border: 1px dashed var(--border); border-radius: var(--radius-md); color: var(--text-muted);
  }
  .auth-prompt p { margin: 0 0 1rem; }

  .event-form { display: flex; flex-direction: column; gap: 1.125rem; }

  /* ── Success banner ───────────────────────────────────────────────────────── */
  .success-banner {
    padding: 0.75rem 1rem; border: 1px solid var(--success);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--success) 8%, transparent);
    color: var(--success); font-size: 0.875rem;
  }
  .success-banner code { font-family: monospace; font-size: 0.8rem; }

  /* ── Form fields ─────────────────────────────────────────────────────────── */
  .field-group { display: flex; flex-direction: column; gap: 0.375rem; }

  .site-add-error { margin: 0; font-size: 0.8125rem; color: var(--error); }
  .site-add-error code { font-family: var(--font-mono); font-size: 0.75rem; }

  /* ── List on WoCo card ───────────────────────────────────────────────────── */
  .list-woco-card {
    border: 1px solid var(--border); border-radius: var(--radius-md);
    padding: 1rem 1.125rem; background: var(--bg-surface);
  }
  .list-woco-check { align-items: flex-start; }
  .list-woco-check strong { display: block; font-size: 0.9375rem; font-weight: 600; color: var(--text); margin-bottom: 0.25rem; }
  .note { font-size: 0.8125rem; color: var(--text-muted); line-height: 1.5; margin: 0; }
  .note a { color: var(--accent-text); }
  .checkbox-option { display: flex; gap: 0.75rem; align-items: flex-start; cursor: pointer; }

  /* ── Deploy ───────────────────────────────────────────────────────────────── */
  .deploy-btn { min-width: 10rem; }

  .create-error {
    padding: 0.875rem 1rem; border: 1px solid var(--error); border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--error) 8%, transparent); color: var(--error); font-size: 0.875rem;
  }
  .create-error strong { display: block; margin-bottom: 0.25rem; }
  .create-error p { margin: 0; }

  .progress-status { display: flex; align-items: center; gap: 0.75rem; font-size: 0.875rem; color: var(--text-muted); }
  .spinner {
    width: 1rem; height: 1rem; flex-shrink: 0;
    border: 2px solid var(--border); border-top-color: var(--accent);
    border-radius: 50%; animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* ── Output sections ─────────────────────────────────────────────────────── */
  .deploy-done-banner {
    background: color-mix(in srgb, var(--success) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--success) 30%, transparent);
    border-radius: var(--radius-sm); padding: 0.75rem 1rem;
    font-size: 0.9375rem; font-weight: 600; color: var(--success);
  }

  .output-section {
    border: 1px solid var(--border); border-radius: var(--radius-md);
    padding: 0.875rem 1rem; display: flex; flex-direction: column; gap: 0.5rem;
  }
  .output-section-header { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; }
  .output-section-title {
    font-size: 0.8125rem; font-weight: 700; text-transform: uppercase;
    letter-spacing: 0.05em; color: var(--text-muted);
  }
  .deploy-name-note { margin: 0 0 0.75rem; font-size: 0.8125rem; color: var(--text-muted); line-height: 1.5; }
  .output-launch-btn { font-size: 0.8125rem; padding: 0.375rem 0.75rem; text-decoration: none; }
  .output-url-row { display: flex; align-items: center; gap: 0.5rem; min-width: 0; }
  .output-url {
    font-family: monospace; font-size: 0.75rem; color: var(--text-secondary);
    background: var(--bg-elevated); padding: 0.3rem 0.5rem; border-radius: var(--radius-sm);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1;
  }
  .copy-btn { flex-shrink: 0; font-size: 0.75rem; padding: 0.3rem 0.5rem; }
  .output-hint { font-size: 0.8125rem; color: var(--text-muted); line-height: 1.55; margin: 0; }
  .output-hint a { color: var(--accent-text); }

  /* ── Hash details ─────────────────────────────────────────────────────────── */
  .hash-details { border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
  .hash-details summary { padding: 0.5rem 0.875rem; font-size: 0.8125rem; color: var(--text-muted); cursor: pointer; user-select: none; }
  .hash-details[open] summary { border-bottom: 1px solid var(--border); }
  .hash-row {
    display: flex; align-items: center; gap: 0.5rem;
    padding: 0.5rem 0.875rem; border-bottom: 1px solid var(--border); font-size: 0.8125rem;
  }
  .hash-row:last-child { border-bottom: none; }
  .hash-label { font-weight: 600; color: var(--text-muted); flex-shrink: 0; width: 6rem; }
  .hash-val {
    font-family: monospace; font-size: 0.6875rem; color: var(--text-secondary);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0;
  }

  /* ── WoCo listing section ────────────────────────────────────────────────── */
  .woco-listing-section {
    border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
    border-radius: var(--radius-md); padding: 0.875rem 1rem;
    display: flex; flex-direction: column; gap: 0.625rem;
    background: color-mix(in srgb, var(--accent) 4%, transparent);
  }
  .woco-listed-banner { font-weight: 600; color: var(--success); font-size: 0.9375rem; }

  /* ── Sub-ENS result ──────────────────────────────────────────────────────── */
  .subens-section.subens-done {
    border-left: 3px solid var(--accent);
    background: color-mix(in srgb, var(--accent) 4%, transparent);
  }
  .subens-claimed { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
  .subens-name { font-family: var(--font-mono, monospace); font-size: 0.9375rem; font-weight: 800; color: var(--text); letter-spacing: -0.01em; }
  .subens-arrow { font-size: 0.8125rem; color: var(--text-muted); }
  .subens-open {
    display: inline-flex; align-items: center; gap: 0.25rem;
    padding: 0.2rem 0.5rem; font-size: 0.6875rem; font-weight: 700;
    color: var(--accent); text-decoration: none;
    border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border)); border-radius: 4px;
  }
  .subens-open:hover { background: color-mix(in srgb, var(--accent) 10%, transparent); }
  /* A caveat on a success, not a failure — muted, never the error red. */
  .subens-stamp-warning { margin: 0.5rem 0 0; font-size: 0.8125rem; color: var(--text-muted); line-height: 1.55; }
  .subens-stamp-reason { display: block; }
  .subens-stamp-retry {
    margin-top: 0.25rem; padding: 0; background: none; border: none;
    font: inherit; font-weight: 700; color: var(--accent); cursor: pointer;
  }

  /* ── Custom domain ───────────────────────────────────────────────────────── */
  .domain-verified-banner {
    font-size: 0.875rem; color: #22c55e; padding: 0.75rem 1rem;
    background: rgba(34,197,94,0.1); border: 1px solid rgba(34,197,94,0.2);
    border-radius: var(--radius-sm);
  }
  .domain-instruction { font-size: 0.875rem; color: var(--text-secondary); margin: 0 0 0.75rem; }
  .dns-record { border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; margin-bottom: 0.5rem; }
  .dns-record-row {
    display: flex; align-items: center; padding: 0.5rem 0.75rem;
    border-bottom: 1px solid var(--border); font-size: 0.8125rem;
  }
  .dns-record-row:last-child { border-bottom: none; }
  .dns-label { width: 4rem; font-weight: 500; color: var(--text-muted); text-transform: uppercase; font-size: 0.6875rem; letter-spacing: 0.04em; }
  .dns-value { color: var(--accent-text); font-size: 0.8125rem; word-break: break-all; }
  .domain-input-row { display: flex; gap: 0.5rem; margin-top: 0.5rem; }
  .domain-input {
    flex: 1; padding: 0.5rem 0.625rem; font-size: 0.875rem; color: var(--text);
    background: var(--bg-input, var(--bg-surface)); border: 1px solid var(--border);
    border-radius: var(--radius-sm); transition: border-color var(--transition);
  }
  .domain-input:focus { outline: none; border-color: var(--accent); }
  .domain-error { font-size: 0.8125rem; color: var(--error); margin: 0.5rem 0 0; }

  /* ── Navigation row ──────────────────────────────────────────────────────── */
  .nav-row {
    display: flex; justify-content: space-between; align-items: center;
    padding-top: 0.5rem; border-top: 1px solid var(--border); margin-top: 0.5rem;
  }

  /* ── Buttons ─────────────────────────────────────────────────────────────── */
  .btn-primary {
    padding: 0.625rem 1.25rem; font-size: 0.9375rem; font-weight: 600;
    background: var(--accent); color: var(--accent-ink); border-radius: var(--radius-sm);
    transition: background var(--transition); text-decoration: none;
    display: inline-flex; align-items: center; gap: 0.375rem; white-space: nowrap;
  }
  .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
  .btn-primary:disabled { opacity: 0.45; cursor: not-allowed; }

  .btn-ghost {
    padding: 0.375rem 0.875rem; font-size: 0.875rem; font-weight: 500;
    border: 1px solid var(--border); border-radius: var(--radius-sm);
    color: var(--text-muted); transition: all var(--transition); white-space: nowrap;
  }
  .btn-ghost:hover { border-color: var(--accent); color: var(--accent-text); }
</style>
