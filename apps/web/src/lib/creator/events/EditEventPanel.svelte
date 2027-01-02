<script lang="ts">
  import { onDestroy } from "svelte";
  import type { EventFeed, EventGeo, EventTag } from "@woco/shared";
  import { eventHasPlace, EVENT_PLACE_REQUIRED, FEATURES, readResaleSetting, type EventResaleState, type ResaleSetting } from "@woco/shared";
  import type { ContentFeedSigner } from "../../swarm/content-feed.js";
  import { updateEventMeta, deleteEvent } from "../../api/events.js";
  import { getCheckinStatus } from "../../api/checkin.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import ImageUpload from "./ImageUpload.svelte";
  import LocationPicker from "./LocationPicker.svelte";
  import GenreTagPicker from "./GenreTagPicker.svelte";
  import CancelEventPanel from "./CancelEventPanel.svelte";
  import TicketNumbersPanel from "./TicketNumbersPanel.svelte";
  import ChangeSavingStatus from "./ChangeSavingStatus.svelte";
  import ResaleSettings from "./ResaleSettings.svelte";
  import { sameResale, switchOffText, waitingText } from "./resale-settings.js";
  import PagesLine from "../pages/PagesLine.svelte";
  import { pageRefresh } from "../pages/page-refresh.svelte.js";
  import { toLocalInput } from "./date.js";
  import type { ChangePhase, Ledger2Change, Ledger2EventView } from "../../ledger2/organiser-changes.js";

  interface Props {
    event: EventFeed;
    /** Tickets already issued (orders) — non-zero disables delete client-side;
     *  the server independently re-verifies (incl. live holds) either way. */
    ordersCount: number;
    /** Approval requests still pending — also blocks delete. */
    onsaved: (feed: EventFeed) => void;
    /** Deleted; the panel stays to say how its published pages get on. */
    ondeleted: () => void;
    onleave: () => void;
    /** #644: the event was cancelled; the feed carries `cancelledAt`. */
    oncancelled: (feed: EventFeed, feedUpdated: boolean) => void;
  }

  let { event, ordersCount, onsaved, ondeleted, onleave, oncancelled }: Props = $props();

  const BEE_GATEWAY = import.meta.env.VITE_GATEWAY_URL || "https://gateway.woco-net.com";

  // Drafts seeded from the feed as first rendered; dates convert ISO → local
  // picker format. One-time capture is intentional — later prop refreshes must
  // not clobber in-progress edits (dirty-checks in buildUpdates read the live prop).
  // svelte-ignore state_referenced_locally
  const initial = event;
  let title = $state(initial.title);
  let tagline = $state(initial.tagline ?? "");
  let description = $state(initial.description);
  let startDate = $state(toLocalInput(new Date(initial.startDate)));
  let endDate = $state(toLocalInput(new Date(initial.endDate)));
  let location = $state(initial.location);
  let geo = $state<EventGeo | undefined>(initial.geo);
  let tags = $state<EventTag[]>(initial.tags ?? []);
  // Seeded with the CURRENT image (gateway URL) so the picker shows it; only a
  // data: URL (a fresh upload) is ever sent to the server.
  let imageDataUrl = $state<string | null>(
    initial.imageHash ? `${BEE_GATEWAY}/bytes/${initial.imageHash}` : null,
  );

  let resale = $state<ResaleSetting | null>(readResaleSetting(initial.resale));
  /** Undefined = not read yet, or none of this event's tickets can be resold: nothing is offered. Null = could not be read. */
  let resaleState = $state<EventResaleState | null | undefined>(undefined);
  const switchingOff = $derived(!resale && !!readResaleSetting(event.resale));
  /** Off is taken whatever else the server can say of resale, so it is offered while nothing else is. */
  let offAnyway = $state(false);
  // Read again when it is switched off, so what the organiser is told about buyers is of that moment.
  $effect(() => {
    void switchingOff;
    if (!FEATURES.resaleAllowed || event.cancelledAt) return;
    let live = true;
    getCheckinStatus(event.eventId).then((s) => { if (live) resaleState = s.resale; }, () => { if (live) resaleState ??= null; });
    return () => { live = false; };
  });

  let saving = $state(false);
  let error = $state<string | null>(null);
  let saved = $state(false);

  // Ticket types the organiser controls (ledger2), read from the chain. Null until
  // read, and for every event before ledger2 is deployed: nothing below shows then.
  let ledger2 = $state<Ledger2EventView | null>(null);
  let endPhase = $state<ChangePhase | null>(null);
  let endChange: Ledger2Change | null = null;
  $effect(() => {
    const parent = auth.parent?.toLowerCase();
    if (!parent || event.cancelledAt) return;
    let live = true;
    void (async () => {
      const [{ readLedger2Event }, { liveLedger2ClientIO }] = await Promise.all([
        import("../../ledger2/organiser-changes.js"),
        import("../../ledger2/organiser-changes-live.js"),
      ]);
      const view = await readLedger2Event(event, parent, liveLedger2ClientIO).catch(() => null);
      if (live) ledger2 = view;
    })();
    return () => {
      live = false;
    };
  });

  /**
   * A later end date on a ledger2 event moves its ticket sales cutoff first, signed by
   * the organiser, so the edit below is not refused. Throws with the reason when the
   * cutoff did not move; resolves when there was nothing to move.
   */
  async function extendSalesFirst(newEndIso: string): Promise<void> {
    const parent = auth.parent?.toLowerCase();
    if (!ledger2 || !parent) return;
    const newEnd = Math.floor(new Date(newEndIso).getTime() / 1000);
    const [lib, { liveLedger2ClientIO: io }] = await Promise.all([
      import("../../ledger2/organiser-changes.js"),
      import("../../ledger2/organiser-changes-live.js"),
    ]);
    const fresh = await lib.readLedger2Event(event, parent, io);
    const due = fresh?.series.filter((s) => !s.cancelled && s.eventEndTs < newEnd) ?? [];
    if (!fresh || due.length === 0) return;
    if (due.some((s) => fresh.chainNow >= s.eventEndTs)) {
      throw new Error("Ticket sales for this event have ended, so the end date can't move later.");
    }
    const changes = due.map((s) => ({ kind: "extendSalesEnd" as const, seriesId: s.seriesId, eventEndTs: newEnd }));
    const started = await lib.startTermsChange(event, parent, fresh, changes, io, (p) => (endPhase = p));
    endChange = started.change;
    try {
      await started.done;
    } finally {
      endChange = null;
    }
    if (endPhase?.phase !== "saved" && endPhase?.phase !== "already_saved") {
      throw new Error(endPhase?.phase === "failed" ? endPhase.message : "The end date was not changed.");
    }
    ledger2 = await lib.readLedger2Event(event, parent, io).catch(() => ledger2);
  }
  let deleting = $state(false);
  let deleted = $state(false);
  let left = false;
  onDestroy(() => { left = true; });
  let deleteError = $state<string | null>(null);

  const deleteBlockedReason = $derived.by(() => {
    if (ordersCount > 0) return `${ordersCount} ticket(s) have been issued — events with orders can't be deleted.`;
    return null;
  });

  const imageChanged = $derived(imageDataUrl !== null && imageDataUrl.startsWith("data:"));

  const dateError = $derived.by(() => {
    const s = new Date(startDate).getTime();
    const e = new Date(endDate).getTime();
    if (isNaN(s) || isNaN(e)) return "Enter valid start and end dates.";
    if (e < s) return "End date is before the start date.";
    return null;
  });

  const hasPlace = $derived(eventHasPlace(geo));
  const canSave = $derived(!saving && title.trim().length > 0 && !dateError && hasPlace);

  function geoEqual(a: EventGeo | undefined, b: EventGeo | undefined): boolean {
    const norm = (g: EventGeo | undefined) => JSON.stringify(g ?? {}, Object.keys(g ?? {}).sort());
    return norm(a) === norm(b);
  }

  function tagsEqual(a: EventTag[], b: EventTag[]): boolean {
    const norm = (arr: EventTag[]) => arr.map((t) => `${t.type}:${t.value}`).sort().join("|");
    return norm(a) === norm(b);
  }

  function buildUpdates() {
    const updates: Pick<
      import("@woco/shared").UpdateEventMetaRequest,
      "title" | "tagline" | "description" | "startDate" | "endDate" | "location" | "geo" | "tags" | "subEnsLabel" | "resale"
    > = {};
    if (title.trim() !== event.title) updates.title = title.trim();
    if (tagline.trim() !== (event.tagline ?? "")) updates.tagline = tagline.trim();
    if (description.trim() !== event.description) updates.description = description.trim();
    const startIso = new Date(startDate).toISOString();
    const endIso = new Date(endDate).toISOString();
    if (startIso !== new Date(event.startDate).toISOString()) updates.startDate = startIso;
    if (endIso !== new Date(event.endDate).toISOString()) updates.endDate = endIso;
    if (location.trim() !== event.location) updates.location = location.trim();
    if (geo && !geoEqual(geo, event.geo)) updates.geo = geo;
    if (!tagsEqual(tags, event.tags ?? [])) updates.tags = tags;
    // Clear-only: the route refuses a string here, because SETTING a name needs
    // the on-chain ownership proof that only stamp-event performs.
    if (removeName && event.subEnsLabel) updates.subEnsLabel = null;
    if (resaleState?.stopped === false && !sameResale(resale, event.resale)) updates.resale = resale;
    else if (offAnyway && resaleState !== undefined && typeof resaleState?.stopped !== "boolean") updates.resale = null;
    return updates;
  }

  // Removing the event's sub-ENS name. The ORGANISER may do this; the platform
  // never does (owner decision, "OWNER ANSWERS 5b" item 7). It clears the
  // event's claim to the name — it does not release the name, and it cannot
  // blank the on-chain pointer, which keeps resolving until it is re-pointed.
  let removeName = $state(false);

  async function save() {
    if (!canSave) return;
    saving = true;
    error = null;
    saved = false;
    try {
      const updates = buildUpdates();
      if (Object.keys(updates).length === 0 && !imageChanged) {
        error = "Nothing has changed.";
        return;
      }

      await auth.ensureOrganiserUnlock();
      endPhase = null;
      if (updates.endDate && Date.parse(updates.endDate) > Date.parse(event.endDate)) {
        await extendSalesFirst(updates.endDate);
      }
      // Phase B: this event's feed is a client-owned SOC — the edit only becomes
      // visible once WE re-sign it, so fail loudly if the current account can't
      // produce the owning key (e.g. signed in as a different identity).
      let feedSigner: ContentFeedSigner | null = null;
      if (event.creatorFeedSigner) {
        feedSigner = await auth.getContentFeedSigner();
        if (!feedSigner || feedSigner.address.toLowerCase() !== event.creatorFeedSigner.toLowerCase()) {
          throw new Error(
            "This event belongs to a different account than the one you're signed in with, so it can't be saved here.",
          );
        }
      }

      const updated = await updateEventMeta(event.eventId, updates, {
        ...(imageChanged && imageDataUrl ? { image: imageDataUrl } : {}),
        // Route a replacement-image stamp to the event's own batch (Etherna vs WoCo).
        ...(event.gatewayUrl ? { gatewayUrl: event.gatewayUrl } : {}),
        feedSigner,
      });
      saved = true;
      void pageRefresh.now();
      if (updated) onsaved(updated);
    } catch (e) {
      error = e instanceof Error ? e.message : "Failed to save changes";
    } finally {
      saving = false;
    }
  }

  async function handleDelete() {
    if (deleting || deleteBlockedReason) return;
    if (!confirm(`Delete "${event.title}"? This removes the event everywhere and cannot be undone.`)) return;
    deleting = true;
    deleteError = null;
    try {
      await auth.ensureOrganiserUnlock();
      // Phase B feeds need the owning key to tombstone the SOC — same fail-loud
      // ownership check as save.
      let feedSigner: ContentFeedSigner | null = null;
      if (event.creatorFeedSigner) {
        feedSigner = await auth.getContentFeedSigner();
        if (!feedSigner || feedSigner.address.toLowerCase() !== event.creatorFeedSigner.toLowerCase()) {
          throw new Error(
            "This event belongs to a different account than the one you're signed in with, so it can't be deleted here.",
          );
        }
      }
      await deleteEvent(event.eventId, { feedSigner });
      deleted = true;
      ondeleted();
      const pages = (await pageRefresh.now())?.kind ?? "nothing";
      // No published page showed it: nothing here is worth staying for.
      if (pages === "nothing" && !left) onleave();
    } catch (e) {
      deleteError = e instanceof Error ? e.message : "Failed to delete event";
    } finally {
      deleting = false;
    }
  }
</script>

{#if deleted}
<div class="edit-panel">
  <PagesLine said="Event deleted." otherwise="Any page that showed it is being updated. You can leave this page." />
  <button class="btn btn--ghost save-btn" onclick={onleave}>Back to your events</button>
</div>
{:else}
<div class="edit-panel">
  <p class="edit-note">
    {#if ledger2}
      Ticket types and prices are locked once published; how many are on sale can be
      changed further down. Everything below can be changed freely.
    {:else}
      Ticket tiers, pricing and supply are locked once published. Everything below
      can be changed freely.
    {/if}
  </p>

  <ImageUpload bind:imageDataUrl onchange={(url) => (imageDataUrl = url)} />

  <div class="fields">
    <label>
      <span>Event title</span>
      <input type="text" bind:value={title} maxlength="200" />
    </label>

    <label>
      <span>Sub-heading <span class="hint">optional</span></span>
      <input type="text" bind:value={tagline} maxlength="120" placeholder="A one-line strapline shown below the title" />
    </label>

    <label>
      <span>Description</span>
      <textarea bind:value={description} rows="4"></textarea>
    </label>

    <div class="row">
      <label>
        <span>Start date</span>
        <input type="datetime-local" bind:value={startDate} />
      </label>
      <label>
        <span>End date</span>
        <input type="datetime-local" bind:value={endDate} />
      </label>
    </div>
  </div>

  <LocationPicker bind:geo bind:location />
  <GenreTagPicker bind:tags />

  {#if resaleState?.stopped === false}
    <div>
      <ResaleSettings bind:resale {startDate} {endDate} />
      {#if switchingOff}<p class="resale-note" role="status">{switchOffText(resaleState)}</p>
      {:else if resale && !resale.beforeSoldOut && waitingText(resaleState.waitsFor)}<p class="resale-note">{waitingText(resaleState.waitsFor)}</p>{/if}
    </div>
  {:else if resaleState !== undefined}
    <p class="resale-note">
      {resaleState?.stopped ? "Ticket resale has closed for good for this event." : "We can't check ticket resale for this event right now. Try again shortly."}
    </p>
    {#if !resaleState?.stopped && readResaleSetting(event.resale)}
      <label class="name-toggle">
        <input type="checkbox" bind:checked={offAnyway} />
        <span>Switch ticket resale off</span>
      </label>
    {/if}
  {/if}

  {#if event.subEnsLabel}
    <!-- Removing the name is the ORGANISER's call and only theirs — the platform
         never takes a name off an event. It clears this event's claim to the
         address; it does not release the name, which stays in the account. -->
    <div class="name-row">
      <label class="name-toggle">
        <input type="checkbox" bind:checked={removeName} />
        <span>Remove the domain <strong>{event.subEnsLabel}.woco.eth</strong> from this event</span>
      </label>
      {#if removeName}
        <p class="name-hint">
          You keep the domain. It can't be left blank, so it keeps opening
          whatever it opens now until you point it somewhere else. Posters and
          links already sharing it will not change.
        </p>
      {/if}
    </div>
  {/if}

  {#if dateError}
    <p class="field-error">{dateError}</p>
  {:else if !hasPlace}
    <p class="field-error">{EVENT_PLACE_REQUIRED}.</p>
  {/if}
  {#if error}
    <p class="field-error">{error}</p>
  {/if}
  {#if endPhase && endPhase.phase !== "saved"}
    <ChangeSavingStatus phase={endPhase} oncancel={() => void endChange?.cancel()} what="new end date" />
  {/if}

  <button class="btn btn--primary save-btn" onclick={save} disabled={!canSave}>
    {saving ? "Saving…" : "Save changes"}
  </button>
  <!-- Below it: the button stays under the finger that pressed it. -->
  {#if saved && !error}
    <PagesLine said="Changes saved." otherwise="Attendee pages update within a minute or two." />
  {/if}

  {#if ledger2 && !event.cancelledAt && ledger2.series.some((s) => !s.seated)}
    <TicketNumbersPanel {event} view={ledger2} onchanged={(v) => (ledger2 = v)} />
  {/if}
  {#if ledger2 && !event.cancelledAt && ledger2.series.some((s) => s.seated)}
    <p class="seats-note">Seated tickets follow your seating plan: hold, release and move seats in the Seats tab.</p>
  {/if}

  <CancelEventPanel {event} {ordersCount} {oncancelled} />

  <div class="danger-zone">
    <h3>Delete event</h3>
    {#if deleteBlockedReason}
      <p class="danger-hint">{deleteBlockedReason}</p>
    {:else}
      <p class="danger-hint">
        No tickets have been issued, so this event can still be deleted. It will be
        removed from listings and its page will stop resolving.
      </p>
    {/if}
    {#if deleteError}
      <p class="field-error">{deleteError}</p>
    {/if}
    <button
      class="delete-btn"
      onclick={handleDelete}
      disabled={deleting || !!deleteBlockedReason}
    >
      {deleting ? "Deleting…" : "Delete event"}
    </button>
  </div>
</div>
{/if}

<style>
  .edit-panel {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    max-width: 560px;
  }

  .edit-note {
    font-size: 0.8125rem;
    color: var(--text-muted);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.75rem 1rem;
    margin: 0;
  }

  .fields {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
  }

  @media (max-width: 480px) {
    .row {
      grid-template-columns: 1fr;
    }
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }

  label span {
    color: var(--text-secondary);
    font-size: 0.8125rem;
    font-weight: 500;
  }

  .hint {
    color: var(--text-muted);
    font-weight: 400;
    font-size: 0.6875rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-left: 0.375rem;
  }

  input[type="datetime-local"] {
    width: 100%;
    min-width: 0;
  }

  .field-error {
    color: var(--error);
    font-size: 0.8125rem;
    margin: 0;
  }

  .seats-note {
    margin: 1rem 0 0;
    color: var(--text-secondary);
  }

  .save-btn {
    align-self: flex-start;
  }

  .save-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .name-row {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  .name-toggle {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.9rem;
    cursor: pointer;
  }
  .name-toggle input { cursor: pointer; }
  .name-hint {
    margin: 0;
    font-size: 0.8rem;
    color: var(--text-muted);
    line-height: 1.45;
  }

  .resale-note {
    margin: 0.5rem 0 0;
    color: var(--text-secondary);
    font-size: 0.875rem;
    line-height: 1.5;
  }

  .danger-zone {
    margin-top: 1rem;
    border: 1px solid var(--error-subtle);
    border-radius: var(--radius-md);
    padding: 1rem 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
  }

  .danger-zone h3 {
    margin: 0;
    font-size: 0.8125rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--error);
  }

  .danger-hint {
    font-size: 0.8125rem;
    color: var(--text-muted);
    margin: 0;
  }

  .delete-btn {
    align-self: flex-start;
    padding: 0.5rem 1.125rem;
    background: transparent;
    border: 1px solid var(--error);
    color: var(--error);
    border-radius: var(--radius-md);
    font-size: 0.8125rem;
    font-weight: 600;
    cursor: pointer;
    transition: background var(--transition);
  }

  .delete-btn:hover:not(:disabled) {
    background: var(--error-subtle);
  }

  .delete-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
</style>
