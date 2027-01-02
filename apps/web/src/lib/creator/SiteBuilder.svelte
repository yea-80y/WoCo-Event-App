<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import { ETHERNA_GATEWAY_URL } from "../swarm/gateways.js";
  import { CANONICAL_APP_ORIGIN } from "../sub-ens/host-label.js";
  import { eventHasPlace, eventPageFeedTopic, RESALE_NEW_EVENT, subEnsWebUrl, type ClaimMode, type EventGeo, type EventTag, type OrderField, type PaymentConfig, type ResaleSetting } from "@woco/shared";
  import { auth } from "../auth/auth-store.svelte.js";
  import { loginRequest } from "../auth/login-request.svelte.js";
  import { authPost } from "../api/client.js";
  import { navigate, router } from "../router/router.svelte.js";
  import EventEditor from "./events/EventEditor.svelte";
  import PublishButton from "./events/PublishButton.svelte";
  import StripeVerifyGate from "./events/StripeVerifyGate.svelte";
  import ImportUrlPanel, { type ImportPreview } from "./events/ImportUrlPanel.svelte";
  import EventDraftList from "./events/EventDraftList.svelte";
  import PreparedEventCheck from "./events/PreparedEventCheck.svelte";
  import { readEventLink } from "@woco/shared/event/event-link";
  import { blankEventForm, deviceTimeZone, draftFromLink, eventFacts, factsComplete } from "./events/prepared-event.js";
  import {
    claimDeviceEventDrafts, dropEventDraft, eventPublishedFrom, forgetUnusedDraftPhotos, keepDraftPhoto, listEventDrafts,
    markLinkPublished, readDraftPhoto, readEventDraft, saveEventDraft, worthKeeping,
    type EventDraft, type EventFormState, type LinkOrigin,
  } from "./events/event-drafts.js";
  import { tierFromImport, wavesAlike, type TierGroup } from "./events/ticket-tiers.js";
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
  import DomainLinker from "./builder/DomainLinker.svelte";
  import { publishableSeries, type Admission, type SeatedDraft } from "./seating/seated-draft.js";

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

  // ── The event being made, kept on this device until it is published ──────────
  /** Whose drafts these are: the account on screen, "" = signed out. */
  const account = $derived(auth.isConnected && auth.parent ? auth.parent.toLowerCase() : "");
  let draftOwner = $state(untrack(() => account));
  claimDeviceEventDrafts(untrack(() => draftOwner));

  /** What the address asked for: an event written into a link, or one started here before. */
  function askedFor(): { draft: EventDraft | null; refused: string } {
    const { link, draft } = router.params;
    if (link) {
      const reading = readEventLink(link);
      if ("refused" in reading) return { draft: null, refused: reading.refused };
      const made = draftFromLink(reading.event);
      // The same link again is the same event, with whatever has been changed in it since.
      return { draft: readEventDraft(draftOwner, made.id) ?? made, refused: "" };
    }
    if (draft) {
      const kept = readEventDraft(draftOwner, draft);
      const gone = draftOwner
        ? "That event is not kept in this browser any more. If it was published, it is in your events."
        : "Sign in to open this event, if you started it while signed in.";
      return { draft: kept, refused: kept ? "" : gone };
    }
    return { draft: null, refused: "" };
  }
  const asked = untrack(askedFor);
  const form = asked.draft?.form ?? blankEventForm();
  let draftId = $state(asked.draft?.id ?? crypto.randomUUID());
  /** Set when the event was filled in from a link: the organiser confirms it before publishing. */
  let linkOrigin = $state<LinkOrigin | null>(asked.draft?.link ?? null);
  /** Shown before sign-in only when there is an event to show. */
  let hasEvent = $state(!!asked.draft);
  let publishedBefore = $state(untrack(() => (linkOrigin ? eventPublishedFrom(draftOwner, draftId) : null)));
  let draftUnsaved = $state(false);
  /** Apart from the text: the next word typed saves fine, and must not hide that the photo did not. */
  let photoUnsaved = $state(false);
  let draftsVersion = $state(0);

  let eventTitle = $state(form.title);
  let eventTagline = $state(form.tagline);
  let eventDescription = $state(form.description);
  let eventStartDate = $state(form.startDate);
  let eventEndDate = $state(form.endDate);
  // Until a place is picked the search starts from the link's words: the picker clears the line itself.
  let eventLocation = $state(form.geo ? form.location : asked.draft?.link?.place || form.location);
  // The place search's coordinates drive the "near me" filter on Discover.
  let eventGeo = $state<EventGeo | undefined>(form.geo);
  let eventTags = $state<EventTag[]>(form.tags);
  let eventImageDataUrl = $state<string | null>(null);
  let eventTiers = $state<TierGroup[]>(form.tiers);
  let eventSeries = $state<SeriesDraft[]>([]);
  let eventOrderFields = $state<OrderField[]>(form.orderFields);
  let claimMode = $state<ClaimMode>(form.claimMode);
  let collectEmail = $state(form.collectEmail);
  let collectInfo = $state(form.collectInfo);
  let cryptoRecipientMissing = $state(false);
  // null = checking · false = unverified · true = Stripe charges_enabled. Only
  // gates publish when the event takes card payments (crypto-only is not gated on
  // Stripe — see docs/EVENT_CREATION_ANTI_ABUSE.md).
  let stripeVerified = $state<boolean | null>(null);
  // The two routes (docs/SEATING.md): both drafts kept, only the chosen one published.
  let admission = $state<Admission>(form.admission);
  let seatedDraft = $state<SeatedDraft>(form.seated);
  let standingToo = $state(form.standingToo);
  let resale = $state<ResaleSetting | null>(form.resale === undefined ? RESALE_NEW_EVENT : form.resale);
  // Seats always sell by card.
  /** The ticket types are on sale (a seated event sells them only with standing), with two waves under one label. */
  const waveLabelsMissing = $derived((admission === "general" || standingToo) && eventTiers.some(wavesAlike));
  const anyCardEnabled = $derived(admission === "seated" || eventSeries.some((s) => s.payment?.stripeEnabled === true));
  let createdEventId = $state<string | null>(null);

  function applyImport(p: ImportPreview) {
    if (p.name)        eventTitle       = p.name;
    if (p.tagline)     eventTagline     = p.tagline;
    if (p.description) eventDescription = p.description;
    if (p.startDate)   eventStartDate   = p.startDate;
    if (p.location)    eventLocation    = p.location;
    if (p.tiers && p.tiers.length > 0) eventTiers = p.tiers.map(tierFromImport);
  }

  // "Create event from this" in the website builder leaves the details here for the form.
  onMount(() => {
    try {
      const raw = sessionStorage.getItem("woco:import-prefill");
      if (!raw) return;
      sessionStorage.removeItem("woco:import-prefill");
      applyImport(JSON.parse(raw) as ImportPreview);
      hasEvent = true;
    } catch { /* unreadable: the form opens empty */ }
  });

  const formNow = (): EventFormState => ({
    title: eventTitle, tagline: eventTagline, description: eventDescription, startDate: eventStartDate, endDate: eventEndDate,
    location: eventLocation, geo: eventGeo, tags: eventTags, tiers: eventTiers, orderFields: eventOrderFields,
    claimMode, collectEmail, collectInfo, admission, seated: seatedDraft, standingToo, resale,
  });

  // The photo is too big for the draft's own entry, so the entry names it and it is kept beside.
  let photoKey = $state(asked.draft?.photo ?? "");
  let photoKept: string | null = null;
  /** The photo now on the form still has to be written down (after the entry that names it). */
  $effect(() => {
    const photo = eventImageDataUrl;
    if (photo === photoKept || step !== 1) return;
    photoKept = photo;
    const key = photo ? crypto.randomUUID() : "";
    photoKey = key;
    photoUnsaved = false;
    if (photo) keepDraftPhoto(key, photo).catch(() => { if (photoKey === key) photoUnsaved = true; });
  });
  onMount(async () => {
    const key = photoKey;
    const photo = key ? await readDraftPhoto(key) : null;
    if (photo && !eventImageDataUrl && photoKey === key) eventImageDataUrl = photoKept = photo;
    await forgetUnusedDraftPhotos();
  });

  $effect(() => {
    const now = $state.snapshot(formNow()) as EventFormState;
    if (step !== 1 || publishedBefore) return;
    if (!worthKeeping(now, photoKey)) return dropEventDraft(draftOwner, draftId);
    draftUnsaved = !saveEventDraft(draftOwner, {
      v: 1, id: draftId, updatedAt: Date.now(), form: now,
      ...(photoKey ? { photo: photoKey } : {}),
      ...(linkOrigin ? { link: $state.snapshot(linkOrigin) } : {}),
    });
  });

  const otherDrafts = $derived.by(() => {
    void draftsVersion;
    return listEventDrafts(draftOwner).filter((d) => d.id !== draftId);
  });
  function deleteDraft(d: EventDraft) {
    dropEventDraft(draftOwner, d.id);
    draftsVersion++;
  }

  // Signing in keeps the event on screen and files it under the account. Any other change of
  // account clears it: it is in the drafts of the one that left.
  let editorRun = $state(0);
  $effect(() => {
    const now = account;
    untrack(() => {
      if (now === draftOwner) return;
      const signedIn = draftOwner === "";
      claimDeviceEventDrafts(now);
      draftOwner = now;
      stripeVerified = null;
      if (signedIn) {
        publishedBefore = linkOrigin ? eventPublishedFrom(now, draftId) : null;
      } else if (step === 1) {
        clearForm();
      }
    });
  });
  /** Published from this link in another tab: said here too, before it is published twice. */
  function onOtherTab(e: StorageEvent) {
    if (!linkOrigin || step !== 1 || !e.newValue) return;
    if (e.newValue === eventPublishedFrom(draftOwner, draftId)) publishedBefore = e.newValue;
  }

  function clearForm() {
    const blank = blankEventForm();
    draftId = crypto.randomUUID();
    linkOrigin = null;
    hasEvent = false;
    publishedBefore = null;
    confirmedFacts = "";
    eventTitle = blank.title;
    eventTagline = blank.tagline;
    eventDescription = blank.description;
    eventStartDate = blank.startDate;
    eventEndDate = blank.endDate;
    eventLocation = blank.location;
    eventGeo = undefined;
    eventTags = blank.tags;
    eventTiers = blank.tiers;
    eventOrderFields = blank.orderFields;
    claimMode = blank.claimMode;
    collectEmail = blank.collectEmail;
    collectInfo = blank.collectInfo;
    admission = blank.admission;
    seatedDraft = blank.seated;
    standingToo = blank.standingToo;
    resale = RESALE_NEW_EVENT;
    eventImageDataUrl = photoKept = null;
    photoKey = "";
    editorRun++;
  }

  // ── What an event from a link must have confirmed before it is published ─────
  const seriesToPublish = $derived(publishableSeries(admission, $state.snapshot(seatedDraft) as SeatedDraft, standingToo, eventSeries));
  const facts = $derived(eventFacts({
    title: eventTitle, startDate: eventStartDate, endDate: eventEndDate, location: eventLocation, hasPlace: eventHasPlace(eventGeo),
    series: seriesToPublish, orderFields: collectInfo ? eventOrderFields : [], timeZone: linkOrigin?.timeZone || deviceTimeZone(), resale,
  }));
  /** The exact list that was ticked: a change to anything on it asks again. */
  let confirmedFacts = $state("");
  const confirmed = $derived(factsComplete(facts) && confirmedFacts === JSON.stringify(facts));

  function onEventPublished(eventId: string) {
    createdEventId = eventId;
    step = 2;
    dropEventDraft(draftOwner, draftId);
    if (linkOrigin) markLinkPublished(draftOwner, draftId, eventId);
    void forgetUnusedDraftPhotos();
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

<svelte:window onstorage={onOtherTab} />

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

      {#if asked.refused}
        <p class="link-refused" role="alert">{asked.refused}</p>
      {/if}
      {#if otherDrafts.length > 0}
        <EventDraftList drafts={otherDrafts} ondelete={deleteDraft} />
      {/if}

      {#if publishedBefore}
        <div class="auth-prompt">
          <p>You have already published an event from this link.</p>
          <div class="published-before">
            <button class="btn btn--primary" onclick={() => navigate(`/creator/events/${publishedBefore}`)}>See that event</button>
            <button class="btn btn--ghost" onclick={() => { publishedBefore = null; }}>Make another from it</button>
          </div>
        </div>
      {:else if !auth.isConnected && !hasEvent}
        <div class="auth-prompt">
          <p>Sign in to create the event.</p>
          <button class="btn-primary" onclick={() => loginRequest.request()}>Sign in</button>
        </div>
        <ImportUrlPanel linkOnly />
      {:else}
        <div class="event-form">
          {#if linkOrigin}
            <div class="from-link">
              <p><strong>This event was filled in from a link.</strong> Nothing is published until you do it. Read it through, add a photo and pick the venue.</p>
              {#if linkOrigin.unread.length > 0}
                <ul>
                  {#each linkOrigin.unread as note, i (i)}<li>{note}</li>{/each}
                </ul>
              {/if}
            </div>
          {/if}

          {#if auth.isConnected && anyCardEnabled}
            {#key account}<StripeVerifyGate bind:verified={stripeVerified} />{/key}
          {/if}

          {#if !linkOrigin}
            <ImportUrlPanel onapply={applyImport} linkOnly={!auth.isConnected} />
          {/if}

          {#key editorRun}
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
              bind:tiers={eventTiers}
              linkPlace={linkOrigin ?? undefined}
              bind:admission
              bind:seated={seatedDraft}
              bind:standingToo
              bind:resale
            />
          {/key}

          {#if draftUnsaved || photoUnsaved}
            <p class="link-refused" role="alert">This browser could not keep a copy of your {draftUnsaved ? "event" : "photo"}. Publish before you close this page, or it is lost.</p>
          {/if}

          {#if linkOrigin}
            <PreparedEventCheck
              {facts}
              linkPlace={linkOrigin.place}
              zoneFromLink={!!linkOrigin.timeZone}
              linkCurrency={linkOrigin.currency}
              {confirmed}
              onconfirm={(yes) => { confirmedFacts = yes ? JSON.stringify(facts) : ""; }}
            />
          {/if}

          {#if !auth.isConnected}
            <div class="auth-prompt">
              <p>Sign in to publish. Your event is kept on this device in the meantime.</p>
              <button class="btn-primary" onclick={() => loginRequest.request()}>Sign in</button>
            </div>
          {:else}

            <PublishButton
              title={eventTitle}
              tagline={eventTagline}
              description={eventDescription}
              startDate={eventStartDate}
              endDate={eventEndDate}
              location={eventLocation}
              geo={eventGeo}
              tags={eventTags}
              {resale}
              imageDataUrl={eventImageDataUrl}
              series={seriesToPublish}
              orderFields={collectInfo ? eventOrderFields : undefined}
              {claimMode}
              {apiUrl}
              {gatewayUrl}
              skipAutoList
              label="Create event →"
              disabled={cryptoRecipientMissing || (anyCardEnabled && stripeVerified !== true) || waveLabelsMissing || (!!linkOrigin && !confirmed)}
              disabledReason={anyCardEnabled && stripeVerified !== true
                ? "Verify your Stripe account above to accept card payments — or turn card payments off."
                : cryptoRecipientMissing
                  ? "Connect a wallet for crypto payouts above, or disable crypto on all tiers."
                  : waveLabelsMissing
                    ? "Give each sale wave its own label, so buyers can tell them apart."
                    : linkOrigin && !confirmed
                      ? "Check the details above and tick the box to publish."
                      : undefined}
              onpublished={onEventPublished}
            />
          {/if}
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

      <!-- Custom domain: the same card as websites (builder/DomainLinker.svelte) -->
      {#if createdEventId && deployResult?.feedManifestHash}
        <div class="output-section output-section--flush">
          <DomainLinker page={{ kind: "event", id: createdEventId }} feedManifestHash={deployResult.feedManifestHash} />
        </div>
      {/if}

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
  .published-before { display: flex; flex-wrap: wrap; gap: 0.625rem; justify-content: center; }
  .from-link { padding: 0.875rem 1rem; border: 1px solid var(--border-hover); border-radius: var(--radius-md); background: var(--bg-surface); font-size: 0.9375rem; line-height: 1.5; color: var(--text-secondary); }
  .from-link p { margin: 0; }
  .from-link strong { color: var(--text); font-weight: 600; }
  .from-link ul { margin: 0.625rem 0 0; padding-left: 1.125rem; color: var(--warning); font-size: 0.875rem; }
  .link-refused { margin: 0; font-size: 0.875rem; line-height: 1.5; color: var(--error); }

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

  /* The domain card brings its own frame. */
  .output-section--flush { padding: 0; overflow: hidden; }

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
