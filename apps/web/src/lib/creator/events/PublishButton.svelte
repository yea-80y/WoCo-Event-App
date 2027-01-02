<script lang="ts">
  import { feedRouteFor } from "../../swarm/gateways.js";
  import type { OrderField, ClaimMode, EventFeed, EventGeo, EventTag, ResaleSetting } from "@woco/shared";
  import { buildIssuerBindingMessage, eventHasPlace, EVENT_PLACE_REQUIRED, FEATURES, signPersonalMessage, ticketPriceMeetsMinimum } from "@woco/shared";
  import type { ContentFeedSigner } from "../../swarm/content-feed.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { ensureIssuingKey } from "../../auth/issuing-key.js";
  import { confirmForOrganiserKey, organiserKeyBinding } from "../../auth/organiser-key.js";
  import { ledgerWithAccountKeys } from "../../keyring/organiser-event-scan.js";
  import { requireOwnKeyOnChain, withCheckedIds } from "../../ledger2/registered-key.js";
  import { buildEventManifests } from "../../object/event-builder.js";
  import { createEventStreaming, registerSeriesOnChain, signEventFeedSoc, type PublishProgress } from "../../api/events.js";
  import { eventContentTopic } from "@woco/shared";
  import { logFeedToManifest } from "../../manifest/feed-log.js";
  import { navigate } from "../../router/router.svelte.js";
  import { ownNoticeStatus, type OwnNoticeStatus } from "../../legal/own-notice-status.js";
  import NoticeConfirmPrompt from "../privacy/NoticeConfirmPrompt.svelte";
  import { localInputToIso, saleWindowError } from "./date.js";
  import { resaleOffered } from "./resale-settings.js";

  interface SeriesDraft {
    seriesId: string;
    name: string;
    description: string;
    totalSupply: number;
    wave?: string;
    tierId?: string;
    saleStart?: string;
    saleEnd?: string;
    payment?: import("@woco/shared").PaymentConfig;
    gate?: import("@woco/shared").ObjectGate;
    /** Allocated seating: the plan frozen for this event and a price per band.
     *  `totalSupply` is its seat count; `payment.price` the lowest band price. */
    seating?: { plan: import("@woco/shared/seating/plan").SeatPlan; bands: { id: string; price: string }[] };
  }

  interface Props {
    title: string;
    tagline?: string;
    description: string;
    startDate: string;
    endDate: string;
    location: string;
    geo?: EventGeo;
    tags?: EventTag[];
    /** Null = people can't resell their tickets. */
    resale: ResaleSetting | null;
    imageDataUrl: string | null;
    series: SeriesDraft[];
    orderFields?: OrderField[];
    claimMode?: ClaimMode;
    disabled?: boolean;
    disabledReason?: string;
    apiUrl?: string;
    skipAutoList?: boolean;
    label?: string;
    /** Builder's selected gateway — routes event content to the Etherna batch
     *  when Etherna is chosen (the builder IS the event creator). */
    gatewayUrl?: string;
    onpublished?: (eventId: string) => void;
  }

  let {
    title, tagline, description, startDate, endDate, location, geo, tags, resale,
    imageDataUrl, series, orderFields, claimMode,
    disabled = false, disabledReason,
    apiUrl, skipAutoList = false, label, gatewayUrl,
    onpublished,
  }: Props = $props();

  let publishing = $state(false);
  let error = $state<string | null>(null);
  let step = $state("");
  let progress = $state(0);
  let phase = $state<"auth" | "building" | "uploading" | "chain" | "done">("auth");

  // Publish is two phases: write the event to Swarm, then register it on-chain.
  // Phase 1 is NOT rolled back when phase 2 fails, and its eventId is minted by the
  // server per request — so re-running the whole publish forks a second, complete
  // event rather than converging on the first (issue #36; observed live 2026-07-13).
  // Holding phase 1's result here is what makes the failure resumable: the retry
  // re-runs phase 2 ONLY, against the eventId that already exists.
  let pendingEventId = $state<string | null>(null);
  // Not rendered, so deliberately not $state — a proxy here would also wrap the feed
  // we hand to signEventFeedSoc for signing.
  let pendingFeed: EventFeed | undefined;
  let pendingSigner: ContentFeedSigner | null = null;
  /** Highest event-SOC version we have SUCCESSFULLY written, if any. */
  let lastSocVersion: number | null = null;
  /** Set once any SOC write is attempted — after that, version 0 can no longer be assumed free. */
  let socEverAttempted = false;
  /** By series: the onchain id whose key was read back. The signed feed names no other. Null = this ledger is not checked. */
  let checkedIds: Map<string, string> | null = null;

  // Authoritative date validation (the input `min` attrs are only a soft guard).
  // A past end date silently blocks ticket sales — the event reads as already
  // passed — so we refuse to publish one. Returns a message when invalid, else null.
  function findDateError(): string | null {
    if (!startDate || !endDate) return null; // empty handled by canPublish below
    const s = new Date(startDate).getTime();
    const e = new Date(endDate).getTime();
    if (!Number.isFinite(s) || !Number.isFinite(e)) return "Enter valid start and end dates.";
    if (e <= s) return "End date must be after the start date.";
    if (e <= Date.now()) return "End date must be in the future.";
    for (const s of series) {
      const problem = saleWindowError(s, endDate);
      if (problem) return `${s.name.trim() || "A ticket type"}: ${problem}`;
    }
    return null;
  }
  const dateError = $derived(findDateError());

  const hasPlace = $derived(eventHasPlace(geo));

  const canPublish = $derived(
    title.trim() &&
    hasPlace &&
    startDate &&
    endDate &&
    !dateError &&
    imageDataUrl &&
    series.length > 0 &&
    series.every((s) => s.name.trim() && s.totalSupply > 0) &&
    // When free events are disabled, every series must carry at least the minimum price.
    (FEATURES.freeEventsAllowed || series.every((s) => s.payment && ticketPriceMeetsMinimum(s.payment.price))) &&
    // A seated ticket type sells one ticket per seat, each band at a price.
    series.every((s) => !s.seating || (
      FEATURES.seatedEventsAllowed &&
      s.totalSupply === s.seating.plan.seats.length &&
      s.seating.bands.length === s.seating.plan.bands.length &&
      s.seating.bands.every((b) => ticketPriceMeetsMinimum(b.price))
    ))
  );

  const hasPaidSeries = $derived(series.some((s) => s.payment));

  // Tickets only sell once the organiser has confirmed their privacy notice - the
  // server refuses every hold and checkout until then. Asked before a paid publish,
  // with a way through: publishing anyway is allowed, selling is not.
  let noticePrompt = $state<Exclude<OwnNoticeStatus, "confirmed"> | null>(null);
  let noticeChecking = $state(false);
  let publishBeforeNotice = false;

  async function noticeLetsPublish(): Promise<boolean> {
    if (!hasPaidSeries || publishBeforeNotice) return true;
    noticeChecking = true;
    try {
      const status = await ownNoticeStatus();
      noticePrompt = status === "confirmed" ? null : status;
      return status === "confirmed";
    } finally {
      noticeChecking = false;
    }
  }

  // What the organiser gets at each server phase, in our own words: the server's
  // progress messages describe the storage layer.
  const PHASE_STEP: Record<string, string> = {
    image: "Saving your event image…",
    objects: "Creating your tickets…",
    manifests: "Creating your tickets…",
    finalize: "Publishing your event page…",
  };

  function handleProgress(p: PublishProgress) {
    step = PHASE_STEP[p.phase] ?? "Publishing your event…";
    phase = "uploading";
    if (p.phase === "objects" && p.total > 0) {
      progress = 20 + Math.round((p.current / p.total) * 55);
    } else if (p.phase === "manifests") {
      progress = 75 + Math.round((p.current / Math.max(p.total, 1)) * 10);
    } else if (p.phase === "finalize") {
      progress = p.current > 0 ? 90 : 88;
    } else if (p.phase === "image") {
      progress = 20;
    }
  }

  /** Everything the event is made from, as the form stands now. */
  const asItStands = () => JSON.stringify([
    title, tagline, description, startDate, endDate, location, geo, tags, resale, series, orderFields, claimMode, imageDataUrl,
  ]);

  async function handlePublish() {
    if (!canPublish || publishing || disabled) return;
    // The form was judged when it last changed; a sale or the event can have ended since.
    const ended = findDateError();
    if (ended) { error = ended; return; }
    const pressed = asItStands();
    publishing = true;
    error = null;
    progress = 0;
    phase = "auth";

    try {
      // ── Auth ──────────────────────────────────────────────────────────
      if (!auth.isConnected) {
        step = "Waiting for sign-in...";
        const ok = await loginRequest.request();
        if (!ok) { error = "Login cancelled"; return; }
      }
      const account = auth.parent;
      progress = 1;

      // One gate: how many signatures this takes depends on the login kind and
      // on what is already on this device, so the count is not ours to state.
      step = "Setting up your account…";
      if (!(await auth.ensureAccountSetup({ identity: true }))) {
        error = "Account setup cancelled";
        return;
      }
      if (hasPaidSeries) await confirmForOrganiserKey();
      step = "Checking your privacy notice…";
      if (!(await noticeLetsPublish())) return;
      progress = 4;

      // The organiser's X-Wing order key (#642), derived from the seed with no
      // extra popup. The server publishes it as its own chunk and names it in the
      // feed; `createEventStreaming` refuses to sign a feed naming any other.
      let encryptionPublicKey: string | undefined;
      // The account's CURRENT generation (#186): after a passkey removal, never the seed's.
      const secrets = await auth.getAccountSecrets({ toSeal: true });
      if (secrets) {
        const [{ deriveXWingKeypairFromSeed }, { bytesToHex }] = await Promise.all([
          import("@woco/shared/crypto/xwing"),
          import("@noble/hashes/utils.js"),
        ]);
        encryptionPublicKey = bytesToHex(deriveXWingKeypairFromSeed(secrets.current).publicKey);
      }

      // The derived secp256k1 issuing key — signs every manifest below AND the
      // proof-of-possession binding the server pins at create. Throws (fail
      // loud, never another signer) when no seed is available; the catch below
      // surfaces its message.
      const issuing = await ensureIssuingKey();
      progress = 8;

      phase = "building";
      step = "Creating your tickets…";

      // Allocated seating: the plan is stored first, because each seated ticket
      // type's manifest names it (and so does the on-chain record of that manifest).
      const seatPlans = new Map<string, import("@woco/shared/seating/template").SeatPlanTemplate>();
      if (series.some((s) => s.seating)) {
        step = "Saving your seating plan…";
        const { uploadSeatPlan } = await import("../../api/seating.js");
        for (const s of series) {
          if (s.seating) seatPlans.set(s.seriesId, await uploadSeatPlan(s.seating.plan, gatewayUrl));
        }
        step = "Creating your tickets…";
      }

      // Phase B: the event feed is ALWAYS client-owned. We never platform-sign an
      // event feed — the platform signer's only job now is the WoCo directory entry.
      // `apiUrl` (the same default API the server stamps against) and `skipAutoList`
      // (the "don't list on WoCo" opt-out) are DIRECTORY concerns, not signing ones;
      // neither must gate signing. Only kinds holding a deterministic raw key
      // (passkey/web3auth/local) return a signer today; web3/coinbase return null
      // until they get a feed-signer path, and the server legacy-writes those.
      const feedSigner = await auth.getContentFeedSigner();

      // Everything above waited on a person or the network, with the form still live behind it: a
      // late answer from Stripe can change the currency under the same numbers. What is sent must be
      // what was there at the press, so nothing may wait between here and the request.
      if (asItStands() !== pressed || auth.parent !== account || !canPublish || disabled) {
        error = "The event changed while it was getting ready, so nothing was published. Check it and press again.";
        return;
      }
      const endedMeanwhile = findDateError();
      if (endedMeanwhile) {
        error = endedMeanwhile;
        return;
      }

      // Convert the datetime-local picker values (local wall-clock, no zone) to
      // absolute UTC instants for storage. This is what makes dates unambiguous:
      // the server reads the same instant regardless of its own timezone, and
      // every viewer's `toLocaleString()` then renders it in their local zone.
      // canPublish already guaranteed both dates are valid + in the future.
      const startDateIso = new Date(startDate).toISOString();
      const endDateIso = new Date(endDate).toISOString();
      // Sale windows likewise - the server refuses a bound with no timezone, which
      // it would otherwise read in its own zone. dateError has checked each one.
      const saleBound = (value: string): string => {
        const iso = localInputToIso(value);
        if (!iso) throw new Error("Enter a valid sale window for each ticket type.");
        return iso;
      };

      // ── Build manifests ───────────────────────────────────────────────
      // Strip data: URL prefix to get raw base64, then upload image to get hash.
      // The image hash is embedded in object metadata so it matches the event feed.
      // We pass an empty string if the image isn't available yet (rare edge case).
      const manifests = buildEventManifests({
        issuingPrivKey: issuing.privateKey,
        eventMeta: { startDate: startDateIso, endDate: endDateIso, location },
        series: series.map((s) => ({
          seriesId: s.seriesId,
          name: s.name,
          description: s.description,
          totalSupply: s.totalSupply,
          ...(seatPlans.has(s.seriesId) ? { seatPlan: seatPlans.get(s.seriesId)! } : {}),
        })),
      });
      progress = 15;

      // ── Upload to server ──────────────────────────────────────────────
      phase = "uploading";
      step = "Publishing your event…";
      progress = 20;

      const result = await createEventStreaming(
        {
          event: {
            title, ...(tagline ? { tagline } : {}), description, startDate: startDateIso, endDate: endDateIso, location,
            ...(geo ? { geo } : {}),
            ...(tags?.length ? { tags } : {}),
            ...(resale && resaleOffered(series) ? { resale } : {}),
          },
          series: series.map((s, i) => ({
            seriesId: s.seriesId,
            name: s.name,
            description: s.description || "",
            totalSupply: s.totalSupply,
            signedManifest: manifests[i]!.signedManifest,
            // A seated ticket type sends one body without its number (the server
            // rebuilds the rest); general admission keeps the list until every
            // server takes the compact form.
            ...(s.seating
              ? { editionCommon: manifests[i]!.editionCommon, seating: { bands: s.seating.bands } }
              : { editionBodies: manifests[i]!.editionBodies }),
            ...(s.wave ? { wave: s.wave } : {}),
            ...(s.tierId ? { tierId: s.tierId } : {}),
            ...(s.saleStart ? { saleStart: saleBound(s.saleStart) } : {}),
            ...(s.saleEnd ? { saleEnd: saleBound(s.saleEnd) } : {}),
            ...(s.payment ? { payment: s.payment } : {}),
            ...(s.gate ? { gate: s.gate } : {}),
          })),
          image: imageDataUrl!,
          creatorAddress: auth.parent as `0x${string}`,
          // Proof of possession: the issuing key signs the parent it belongs
          // to, so a replayed foreign manifest cannot get a foreign issuer
          // pinned to this account (#345 class). The server (5a) verifies
          // recovered == issuer == every manifest's issuer, then pins it.
          issuerBinding: {
            issuer: issuing.address,
            gen: 0,
            sig: signPersonalMessage(
              buildIssuerBindingMessage((auth.parent as string).toLowerCase(), 0),
              issuing.privateKey,
            ),
          },
          encryptionPublicKey,
          orderFields: orderFields?.length ? orderFields : undefined,
          claimMode: claimMode && claimMode !== "wallet" ? claimMode : undefined,
          ...(skipAutoList ? { skipAutoList: true } : {}),
          ...(gatewayUrl ? { gatewayUrl } : {}),
        },
        handleProgress,
        apiUrl,
        feedSigner,
        // Paid publish: defer the SOC write and sign ONCE after registration —
        // a version-0 write here would be obsolete the moment the post-register
        // re-sign lands (one wasted round trip + stamped chunk per publish).
        { deferFeedSign: hasPaidSeries },
      );

      if (!result.ok) {
        error = result.error || "Failed to publish event";
        return;
      }

      const eventId = result.eventId!;
      progress = 90;

      // No separate editions feed is published. Each per-edition ticket body is
      // already uploaded by createEventV2 (server) and committed in the
      // on-chain-anchored SeriesManifestBlob.objectRefs; on-chain registration below
      // makes the contract the supply/allocation ledger. Reserve, claim-status and
      // the Stripe mint webhook all read the contract + manifest (the v2 path) —
      // they never touch a Swarm editions index. Publishing one here only added a
      // redundant browser re-upload of bodies that already exist, and a failure mode
      // that blocked the on-chain registration step below.

      // Phase 1 is committed on Swarm from here on. Anything that fails below must
      // resume against THIS eventId — re-running publish would mint a new one (#36).
      pendingEventId = eventId;
      pendingFeed = result.eventFeed;
      pendingSigner = feedSigner;
      lastSocVersion = null;
      checkedIds = null;

      if (!(await registerAndFinalise())) return;
      finishPublish(eventId);
    } catch (e) {
      error = e instanceof Error ? e.message : "Unexpected error";
    } finally {
      publishing = false;
    }
  }

  /**
   * Phase 2 — on-chain registration (paid series only) + the event feed's SOC write.
   * Re-runnable against an existing eventId, which is what makes a phase-2 failure
   * recoverable instead of fork-inducing. The server side is exactly-once: a retry
   * adopts the id of a tx that already landed rather than sending a second one
   * (registerEvent is not idempotent — see lib/event/register-once.ts).
   *
   * Returns false with `error` set; the caller leaves the pending state in place so
   * the user can retry.
   */
  async function registerAndFinalise(): Promise<boolean> {
    const eventId = pendingEventId!;
    const feedSigner = pendingSigner;
    if (!hasPaidSeries) return true;

    phase = "chain";
    // The organiser key (ledger2): proof that the key which will hold this event's terms
    // is this account's. Made once per publish. Where the ledger keeps one key per account
    // nothing is registered without it: the event's key could not be compared with ours.
    // On any other ledger the server says when it needs one.
    const accountKeys = !!(await ledgerWithAccountKeys());
    if (accountKeys) checkedIds ??= new Map();
    let keyBinding: import("@woco/shared").OrganiserKeyBindingV1 | undefined;
    try {
      keyBinding = await organiserKeyBinding();
    } catch (e) {
      console.warn("[publish] organiser key binding unavailable:", e);
      if (accountKeys) {
        error = `Couldn't finish setting up your tickets: ${e instanceof Error ? e.message : String(e)}`;
        await writeUnfinished(feedSigner);
        return false;
      }
    }
    for (const s of series) {
      if (!s.payment) continue; // free series are not registered on-chain

      step = `Setting up "${s.name}" tickets…`;
      try {
        // The server runs the tx and returns onChainEventId; it does NOT write the
        // client-owned event feed. It returns the server-verified updated feed, and
        // the OWNER signs that exact feed below. Do not rely on local mutation alone:
        // if the final SOC misses onChainEventId, Stripe falls back to the legacy
        // Swarm claim path.
        const { onChainEventId, eventFeed } = await registerSeriesOnChain(eventId, s.seriesId, keyBinding);
        if (accountKeys) {
          await requireOwnKeyOnChain(onChainEventId, { organiser: auth.parent!, key: keyBinding!.key });
          checkedIds!.set(s.seriesId, onChainEventId);
        }
        if (eventFeed) {
          pendingFeed = eventFeed;
        } else if (pendingFeed) {
          const ss = pendingFeed.series.find((x) => x.seriesId === s.seriesId);
          if (ss) ss.onChainEventId = onChainEventId;
        }
      } catch (e) {
        error = `Couldn't finish setting up "${s.name}" tickets: ${e instanceof Error ? e.message : String(e)}`;
        await writeUnfinished(feedSigner);
        return false;
      }
    }

    if (pendingFeed && feedSigner) {
      step = "Putting your event live…";
      let signErr: unknown = null;
      // After the server cache expires this SOC is the event's only readable form,
      // so retry transient upload blips before failing. (A retry after a landed-but-
      // unacknowledged write is safe: Bee dedupes the identical chunk.)
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await writeEventSoc(pendingFeed, feedSigner);
          signErr = null;
          break;
        } catch (e) {
          signErr = e;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      if (signErr) {
        error = `Couldn't put your event live: ${signErr instanceof Error ? signErr.message : String(signErr)}`;
        return false;
      }
    }
    return true;
  }

  /**
   * A registration failed before the event's SOC was written, and without one the event is
   * unreadable once the server cache expires. Best-effort write with what we have, so the
   * event page still works and the failure is retryable.
   */
  async function writeUnfinished(feedSigner: ContentFeedSigner | null): Promise<void> {
    if (pendingFeed && feedSigner) await writeEventSoc(pendingFeed, feedSigner).catch(() => {});
  }

  /**
   * Write the event's SOC at a version we can prove is free.
   *
   * A SOC write to an address that already exists is SILENTLY deduped — the old
   * payload wins and the new content is lost — so an exact version may only be used
   * when nothing can have been written there. On the first pass that is version 0
   * (the eventId was minted this request), and skipping the probe avoids a
   * missing-chunk network search. But a failed registration writes the feed
   * best-effort before surfacing the error, so on a RETRY version 0 may already be
   * taken: continue from the last version we know we wrote, and if we don't know
   * (that best-effort write swallows its own errors), probe for the latest.
   */
  async function writeEventSoc(feed: EventFeed, signer: ContentFeedSigner): Promise<void> {
    const next = lastSocVersion === null ? (socEverAttempted ? undefined : 0) : lastSocVersion + 1;
    socEverAttempted = true;
    lastSocVersion = await signEventFeedSoc(checkedIds ? withCheckedIds(feed, checkedIds) : feed, signer, next);
  }

  function finishPublish(eventId: string) {
    phase = "done";
    progress = 100;
    step = "Published!";
    pendingEventId = null;
    pendingFeed = undefined;
    pendingSigner = null;
    // Manifest feed log (fire-and-forget): the event feed is client-owned when
    // a feed signer exists — the hook no-ops otherwise. The event's image ref
    // is self-described inside the feed, so only identity + label are logged.
    void logFeedToManifest({
      kind: "event",
      topic: eventContentTopic(eventId),
      label: title,
      target: feedRouteFor(gatewayUrl).target,
    });
    onpublished?.(eventId);
  }

  /**
   * Retry ONLY the on-chain registration. The event already exists on Swarm; running
   * publish again would mint a second eventId and leave two live events (#36).
   */
  async function handleRetryRegistration() {
    if (publishing || !pendingEventId) return;
    publishing = true;
    error = null;
    try {
      const eventId = pendingEventId;
      await confirmForOrganiserKey();
      if (await registerAndFinalise()) finishPublish(eventId);
    } catch (e) {
      error = e instanceof Error ? e.message : "Unexpected error";
    } finally {
      publishing = false;
    }
  }
</script>

<div class="publish">
  <!-- Once phase 1 has landed, the event EXISTS. Publishing again would mint a second
       eventId and leave two live events (#36), so the only forward action is to finish
       registering the one we have. -->
  <button
    class="publish-btn"
    onclick={pendingEventId ? handleRetryRegistration : handlePublish}
    disabled={publishing || (!pendingEventId && (!canPublish || disabled))}
  >
    {#if publishing}
      {step}
    {:else if pendingEventId}
      Finish publishing
    {:else}
      {label ?? "Publish Event"}
    {/if}
  </button>

  {#if pendingEventId && !publishing}
    <p class="hint pending">
      Your event was created and is safe, but publishing didn't finish.
      Finish publishing completes it. It will not create a second event.
    </p>
  {/if}

  {#if publishing}
    <div class="progress-container">
      <div class="progress-bar" style="width: {progress}%"></div>
    </div>
    <p class="progress-label">
      {#if phase === "auth"}
        Setting up your account…
      {:else if phase === "building"}
        Creating your tickets…
      {:else if phase === "uploading"}
        Publishing your event ({progress}%)
      {:else if phase === "chain"}
        Setting up your tickets. This can take a few seconds…
      {:else}
        Done!
      {/if}
    </p>
  {/if}

  {#if noticePrompt && !publishing && !pendingEventId}
    <NoticeConfirmPrompt
      status={noticePrompt}
      what="event"
      checking={noticeChecking}
      onrecheck={() => void handlePublish()}
      onpublishanyway={() => { publishBeforeNotice = true; noticePrompt = null; void handlePublish(); }}
    />
  {/if}

  {#if disabled && disabledReason && !publishing}
    <p class="hint">{disabledReason}</p>
  {:else if dateError && !publishing}
    <p class="hint">{dateError}</p>
  {:else if !hasPlace && !publishing}
    <p class="hint">{EVENT_PLACE_REQUIRED}.</p>
  {:else if !canPublish && !publishing}
    <p class="hint">Fill in all required fields to publish</p>
  {/if}

  {#if error}
    {#if error.includes("Complete Stripe account setup")}
      <div class="stripe-gate">
        <div class="stripe-gate-body">
          <svg class="stripe-gate-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.4"/>
            <path d="M8 5v4M8 11v.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
          <div>
            <p class="stripe-gate-title">Stripe not connected</p>
            <p class="stripe-gate-sub">Connect a Stripe account to accept card payments before publishing.</p>
          </div>
        </div>
        <button class="stripe-gate-btn" onclick={() => navigate("/creator")}>Set up Stripe →</button>
      </div>
    {:else}
      <p class="error">{error}</p>
    {/if}
  {/if}
</div>

<style>
  .publish {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0.5rem;
  }

  .publish-btn {
    padding: 0.875rem;
    font-size: 0.9375rem;
    font-weight: 600;
    border-radius: var(--radius-sm);
    background: var(--accent);
    color: var(--accent-ink);
    transition: background var(--transition);
  }

  .publish-btn:hover:not(:disabled) {
    background: var(--accent-hover);
  }

  .publish-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .progress-container {
    height: 6px;
    background: var(--bg-input);
    border-radius: 3px;
    overflow: hidden;
  }

  .progress-bar {
    height: 100%;
    background: var(--accent);
    border-radius: 3px;
    transition: width 0.3s ease;
    min-width: 0;
  }

  .progress-label {
    color: var(--text-secondary);
    font-size: 0.8125rem;
    text-align: center;
    margin: 0;
  }

  .hint {
    color: var(--text-muted);
    font-size: 0.8125rem;
    text-align: center;
    margin: 0;
  }

  .hint.pending {
    color: var(--text);
    line-height: 1.45;
  }

  .error {
    color: var(--error);
    font-size: 0.875rem;
    text-align: center;
    margin: 0;
  }

  .stripe-gate {
    padding: 0.75rem;
    background: color-mix(in srgb, var(--accent, #C7F23A) 7%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent, #C7F23A) 25%, transparent);
    border-radius: var(--radius-sm, 8px);
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
  }

  .stripe-gate-body {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
  }

  .stripe-gate-icon {
    flex-shrink: 0;
    margin-top: 0.1em;
    color: var(--accent, #C7F23A);
    opacity: 0.9;
  }

  .stripe-gate-title {
    margin: 0;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text);
  }

  .stripe-gate-sub {
    margin: 0.125rem 0 0;
    font-size: 0.75rem;
    color: var(--text-muted);
    line-height: 1.4;
  }

  .stripe-gate-btn {
    align-self: flex-start;
    padding: 0.375rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 600;
    background: var(--accent, #C7F23A);
    color: var(--accent-ink, #0a0a0a);
    border-radius: var(--radius-sm, 8px);
    transition: opacity 0.14s;
  }

  .stripe-gate-btn:hover { opacity: 0.85; }
</style>
