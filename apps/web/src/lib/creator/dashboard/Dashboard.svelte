<script lang="ts">
  import { FEATURES, type EventFeed, type OrderEntry, type OrderField } from "@woco/shared";
  import { cancelEvent, getEvent } from "../../api/events.js";
  import type { ContentFeedSigner } from "../../swarm/content-feed.js";
  import { getEventOrderCount, webhookRelay, type EventOrdersResponse } from "../../api/events.js";
  import { startBroadcast, pollBroadcast, type BroadcastJobStatus } from "../../api/broadcasts.js";
  import BroadcastProgress from "../audience/BroadcastProgress.svelte";
  import { buildEventBroadcastHtml } from "./event-broadcast-email.js";
  import {
    SERVICE_NOTICE_TYPES,
    SERVICE_NOTICE_LABELS,
    serviceNoticeSubject,
    serviceNoticeDisclosure,
    type ServiceNoticeType,
  } from "@woco/shared";
  import { getEventSWR, getEventOrdersSWR } from "../../api/creator-cache.js";
  import UnlockPanel from "../../components/auth/UnlockPanel.svelte";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { getSessionDelegation } from "../../auth/session-delegation.js";
  import { navigate, routeHref } from "../../router/router.svelte.js";
  import { reportPath } from "../../report/report-link.js";
  import { onMount, untrack } from "svelte";
  import StripeConnect from "./StripeConnect.svelte";
  import CheckinPanel from "./CheckinPanel.svelte";
  import EditEventPanel from "../events/EditEventPanel.svelte";
  import CancellationStatus from "./CancellationStatus.svelte";
  import { pageRefresh } from "../pages/page-refresh.svelte.js";
  import UndeliveredTickets from "./UndeliveredTickets.svelte";
  import ReplaceTicket from "./ReplaceTicket.svelte";
  import { cancellationNoticeTemplate } from "./cancellation-notice.js";
  import { OpenedOrders, ORDERS_POLL_MS, RunQueue, createOrdersPoller, orderSlotKey } from "./live-orders.js";
  import { BrowserOrders, OrdersStatusUnavailable } from "./browser-orders.js";
  import { canReadLedger, liveBrowserOrdersDeps, liveBundleVerifier, liveGatewayFetcher, liveOrderOpenerWorker } from "./browser-orders-live.js";
  import type { BundleVerifier } from "./bundle-verifier.js";
  import { DetailQueue, type DetailState } from "./detail-queue.js";
  import { OrderOpenerPool, poolWidth } from "./order-opener.js";
  import { openContact } from "./order-opener-core.js";
  import { ADDRESS_UNREADABLE, withCorrectedAddress } from "./order-contact.js";
  import { registerForeground } from "./gateway-share.js";
  import { DETAIL_CSV, listGate, rowDetail, shortfall, type RowDetail } from "./list-completeness.js";
  import { withoutSealedOrders } from "../../api/orders-cache.js";
  import type { RequestSigningOptions } from "../../auth/request-session.js";
  import { cacheSet, cacheDel, cacheKey, TTL } from "../../cache/cache.js";
  import { buildCsv, downloadCsv } from "../../utils/csv.js";

  interface Props {
    eventId: string;
  }

  let { eventId }: Props = $props();

  // State
  let event = $state<EventFeed | null>(null);
  // Raw, not deep: a list is only ever replaced whole, and proxying 24k rows and their
  // sealed boxes made every walk of it slow (#1061).
  let ordersResponse = $state.raw<EventOrdersResponse | null>(null);
  let decryptedOrders = $state<Map<number, DecryptedOrder>>(new Map());
  let loading = $state(true);
  let decrypting = $state(false);
  let error = $state<string | null>(null);
  let decryptError = $state<string | null>(null);
  // The account keys are locked on this device (#746 fix 1): sales still show, and
  // the attendee details wait for one tap rather than asking on page open.
  let ordersLocked = $state(false);
  // The server's list is on screen (not just the cached paint): live polling may start.
  let ordersFromServer = $state(false);
  // The list could not be read (ledger or erasure check): what is on screen stays, the poller retries.
  let ordersReadError = $state<string | null>(null);
  // Bumped when the background detail queue changes what a row shows.
  let detailTick = $state(0);
  // Page shown per series (ORDERS_PAGE_SIZE rows each).
  let seriesPage = $state<Record<string, number>>({});
  const ORDERS_PAGE_SIZE = 100;

  let activeTab = $state<"orders" | "seats" | "broadcast" | "payments" | "door" | "edit">("orders");
  // Allocated seating (docs/SEATING.md S6): its own tab, an operational surface like Door.
  const hasSeats = $derived(
    FEATURES.seatedEventsAllowed && !!event?.series.some((s) => !!s.seating && !!s.onChainEventId && !!s.swarmManifestRef),
  );
  const seatsPanel = () => import("../seating/SeatsPanel.svelte");
  /**
   * Seated ticket types (S6): where each sold ticket sits now, and where it sat before its
   * last move - read from the chain in the browser, labelled from the plan. Keyed like the
   * rows (`orderSlotKey`). Missing = not read yet (the cell says so), never "no seat".
   */
  let orderSeats = $state.raw<Map<string, { seat: string; from?: string }>>(new Map());
  let orderSeatsFor = "";
  async function loadOrderSeats(): Promise<void> {
    const ev = event;
    const orders = ordersResponse?.orders ?? [];
    if (!ev || !hasSeats || orders.length === 0) return;
    const [{ seatMapFor, seatLedgerSource }, data, { seatLabel, formatSeatLabel }, { ownLedger2Deployment }] = await Promise.all([
      import("../../seating/seat-map-source.js"),
      import("../seating/organiser-seat-data.js"),
      import("@woco/shared/seating/plan"),
      import("../../keyring/organiser-event-scan.js"),
    ]);
    const ledger = seatLedgerSource()?.ledger;
    const call = ledger ? await data.liveMulticall(ledger) : null;
    if (!ledger || !call) return;
    const deployment = await ownLedger2Deployment();
    const out = new Map<string, { seat: string; from?: string }>();
    for (const s of ev.series) {
      if (!s.seating || !s.onChainEventId || !s.swarmManifestRef) continue;
      const loaded = await seatMapFor(ev.eventId, s, import.meta.env.VITE_API_URL || "");
      if (!loaded.ok) continue;
      const plan = loaded.map.plan.plan;
      const text = (k: number) => {
        const l = seatLabel(plan, k);
        return l ? formatSeatLabel(l) : `Seat ${k + 1}`;
      };
      const last = Math.max(0, ...orders.filter((o) => o.seriesId === s.seriesId).map((o) => o.edition));
      const [seats, moves] = await Promise.all([
        data.readTicketSeats(call, ledger, s.onChainEventId, last),
        deployment
          ? data.liveMoveLogIO(ledger, s.onChainEventId).then((io) => data.scanSeatMoves(io, deployment.deployBlock)).catch(() => null)
          : Promise.resolve(null),
      ]);
      const from = moves ? data.movedFrom(moves.moves) : new Map<number, number>();
      for (const [slot, k] of seats.seats) {
        const f = from.get(slot);
        out.set(orderSlotKey({ seriesId: s.seriesId, edition: slot + 1 }), {
          seat: k < 0 ? "No seat" : text(k),
          ...(f !== undefined ? { from: text(f) } : {}),
        });
      }
    }
    orderSeats = out;
  }
  $effect(() => {
    const key = hasSeats && ordersResponse ? `${eventId}:${ordersResponse.orders.length}` : "";
    if (!key || key === orderSeatsFor) return;
    orderSeatsFor = key;
    untrack(() => void loadOrderSeats().catch(() => {}));
  });

  /** What the Seats tab may know about a ticket: its buyer's email once orders are open here. */
  function seatTicketInfo(seriesId: string, edition: number) {
    const order = ordersResponse?.orders.find((o) => o.seriesId === seriesId && o.edition === edition);
    if (!order) return null;
    const dec = decryptedOrders.get(listIndex.position.get(order) ?? -1);
    return {
      ...(dec?.claimerEmail && !order.erased ? { email: dec.claimerEmail } : {}),
      refunded: order.refund === "refunded",
      erased: !!order.erased,
    };
  }

  // Webhook state
  interface WebhookConfig {
    url: string;
    authHeaderName?: string;
    authHeaderValue?: string;
  }
  interface SentRecord {
    sentAt: string;
    statusCode: number;
    success: boolean;
  }

  let webhookConfig = $state<WebhookConfig | null>(null);
  let sentMap = $state<Record<string, SentRecord>>({});
  let sending = $state<Set<string>>(new Set());
  let showWebhookConfig = $state(false);
  let webhookFormUrl = $state("");
  let webhookFormAuthName = $state("Authorization");
  let webhookFormAuthValue = $state("");
  let bulkSending = $state<string | null>(null); // seriesId currently bulk-sending
  let relayError = $state<string | null>(null);

  // Broadcast state
  let broadcastSubject = $state("");
  let broadcastBody = $state("");
  let broadcastSending = $state(false);
  let broadcastJob = $state<BroadcastJobStatus | null>(null);
  let broadcastError = $state<string | null>(null);
  let broadcastSeriesFilter = $state<string>("all");
  /**
   * Empty = an ordinary broadcast. Any other value makes this a SERVICE NOTICE,
   * which is the one message that reaches a ticket-holder who unsubscribed from
   * this organiser's marketing (#60 item 1).
   *
   * The organiser picks the category and writes the note; the SERVER composes
   * the subject and the whole email and injects the disclosure line. Nothing
   * here is the enforcement point — the API refuses an unknown category and
   * ignores any subject or body sent alongside one. This is the way in, not
   * the guard.
   */
  let broadcastServiceType = $state<ServiceNoticeType | "">("");

  /** #644: cancelled, but the organiser's own page feed could not be re-signed from here. */
  let cancelPageNotUpdated = $state(false);
  let cancelledJustNow = $state(false);

  /**
   * Re-sign the organiser's page feed with the cancellation. Pressing cancel on
   * an already-cancelled event is the server's repair path: it changes nothing
   * and hands back the feed with `cancelledAt` to sign. The organiser asked for
   * this, so a signing prompt here is expected.
   */
  async function updateCancelledPage(): Promise<void> {
    if (!event?.cancelledAt) return;
    await auth.ensureOrganiserUnlock();
    let feedSigner: ContentFeedSigner | null = null;
    if (event.creatorFeedSigner) {
      let signer: ContentFeedSigner | null;
      try {
        signer = await auth.getContentFeedSigner();
      } catch {
        throw new Error("The page was not signed, so it has not been updated.");
      }
      if (!signer || signer.address.toLowerCase() !== event.creatorFeedSigner.toLowerCase()) {
        throw new Error("This account can't sign this event's page. Sign in with the account that created the event.");
      }
      feedSigner = signer;
    }
    const result = await cancelEvent(eventId, event.title, { feedSigner });
    cancelPageNotUpdated = !result.feedUpdated;
    if (result.eventFeed) {
      event = result.eventFeed;
      cacheSet(cacheKey.event(eventId), result.eventFeed, TTL.EVENT);
    }
    if (!result.feedUpdated) throw new Error("The event page could not be updated. Try again shortly.");
  }

  function openCancellationNotice(): void {
    if (!event) return;
    activeTab = "broadcast";
    broadcastServiceType = "cancelled";
    if (!broadcastBody.trim()) broadcastBody = cancellationNoticeTemplate(event);
  }
  let showPreview = $state(false);
  let showRecipientList = $state(false);

  interface DecryptedOrder {
    fields?: Record<string, string>;
    seriesId?: string;
    claimerEmail?: string;
    claimerAddress?: string;
    /** The buyer's address was corrected, and the new one did not open here. */
    addressUnreadable?: boolean;
  }

  // ---------------------------------------------------------------------------
  // localStorage helpers
  // ---------------------------------------------------------------------------

  function loadWebhookConfig(): WebhookConfig | null {
    try {
      const raw = localStorage.getItem(`woco:webhook:${eventId}`);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function loadSentMap(): Record<string, SentRecord> {
    try {
      const raw = localStorage.getItem(`woco:webhook-sent:${eventId}`);
      return raw ? JSON.parse(raw) : {};
    } catch { return {}; }
  }

  function saveWebhookConfig() {
    const cfg: WebhookConfig = {
      url: webhookFormUrl.trim(),
      authHeaderName: webhookFormAuthName.trim() || undefined,
      authHeaderValue: webhookFormAuthValue || undefined,
    };
    if (!cfg.url) return;
    localStorage.setItem(`woco:webhook:${eventId}`, JSON.stringify(cfg));
    webhookConfig = cfg;
    showWebhookConfig = false;
  }

  function clearWebhookConfig() {
    localStorage.removeItem(`woco:webhook:${eventId}`);
    webhookConfig = null;
    webhookFormUrl = "";
    webhookFormAuthName = "Authorization";
    webhookFormAuthValue = "";
  }

  function persistSentMap() {
    localStorage.setItem(`woco:webhook-sent:${eventId}`, JSON.stringify(sentMap));
  }

  // ---------------------------------------------------------------------------
  // Grouping / CSV helpers
  // ---------------------------------------------------------------------------

  function groupBySeries(orders: OrderEntry[]): Map<string, OrderEntry[]> {
    const map = new Map<string, OrderEntry[]>();
    for (const order of orders) {
      const list = map.get(order.seriesId) ?? [];
      list.push(order);
      map.set(order.seriesId, list);
    }
    return map;
  }

  /** The list by series, and each row's position in it: built once per list, not per render. */
  const listIndex = $derived.by(() => {
    const orders = ordersResponse?.orders ?? [];
    return { bySeries: groupBySeries(orders), position: new Map(orders.map((o, i) => [o, i])) };
  });

  /**
   * Each row's details standing (list-completeness.ts), for actions on the whole
   * list. Reads `detailTick` and the opened map, so a gate re-renders as details land.
   */
  function rowDetailsOf(rows: OrderEntry[]): RowDetail[] {
    void detailTick;
    if (!ordersResponse) return [];
    const position = listIndex.position;
    return rows.map((o) => rowDetail(o, decryptedOrders.has(position.get(o) ?? -1), detailState(o), decrypting, ordersLocked));
  }

  /** The orders a whole-list action covers: one series, or all. */
  function ordersIn(seriesFilter: string): OrderEntry[] {
    const all = ordersResponse?.orders ?? [];
    return seriesFilter === "all" ? all : all.filter((o) => o.seriesId === seriesFilter);
  }

  function downloadCSV(seriesName: string, seriesOrders: OrderEntry[], fields: OrderField[]) {
    const details = rowDetailsOf(seriesOrders);
    const gate = listGate(details);
    if (gate.kind === "loading") return;
    if (
      gate.kind === "gaps" &&
      !confirm(
        `Details for ${shortfall(gate)} tickets are not in this export (${gate.why}). Their rows are marked in the Details column. Export anyway?`,
      )
    ) {
      return;
    }
    const seated = seriesOrders.some((o) => orderSeats.has(orderSlotKey(o)));
    const headers = ["Edition", ...(seated ? ["Seat"] : []), "Claimer", "Email", "Paid via", "Refund", "Claimed At", "Details", ...fields.map((f) => f.label)];
    const position = listIndex.position;
    const rows = seriesOrders.map((order, i) => {
      const dec = decryptedOrders.get(position.get(order) ?? -1);
      return [
        String(order.edition),
        ...(seated ? [orderSeats.get(orderSlotKey(order))?.seat ?? "Not read"] : []),
        order.erased
          ? "Erased on request"
          : order.claimerAddress.startsWith("email:") || order.claimerAddress.startsWith("wallet:")
            ? dec?.claimerAddress ?? ""
            : order.claimerAddress,
        dec?.addressUnreadable ? ADDRESS_UNREADABLE : dec?.claimerEmail ?? "",
        order.via ?? "",
        order.refund === "refunded"
          ? "Refunded"
          : order.refund === "disputed"
            ? "Disputed"
            : order.refund === "partial"
              ? "Part refunded"
              : "",
        order.claimedAt ? new Date(order.claimedAt).toLocaleString() : "",
        DETAIL_CSV[details[i]],
        ...fields.map((f) => dec?.fields?.[f.id] ?? ""),
      ];
    });

    // The shared writer guards formula cells: names and answers here are typed by buyers.
    downloadCsv(`${seriesName.replace(/[^a-zA-Z0-9]/g, "_")}_orders.csv`, buildCsv([headers, ...rows]));
  }

  // ---------------------------------------------------------------------------
  // Webhook send helpers
  // ---------------------------------------------------------------------------

  function orderKey(order: OrderEntry): string {
    return `${order.seriesId}:${order.edition}`;
  }

  function buildPayload(order: OrderEntry, dec: DecryptedOrder): Record<string, unknown> {
    // Map field IDs to human-readable labels
    const labeledFields: Record<string, string> = {};
    if (event?.orderFields && dec.fields) {
      for (const f of event.orderFields) {
        if (dec.fields[f.id] !== undefined) {
          labeledFields[f.label] = dec.fields[f.id];
        }
      }
    }

    return {
      event: event!.title,
      eventId,
      series: order.seriesName,
      edition: order.edition,
      claimerAddress: dec.claimerAddress ?? order.claimerAddress,
      ...(dec.claimerEmail ? { claimerEmail: dec.claimerEmail } : {}),
      claimedAt: order.claimedAt,
      fields: labeledFields,
    };
  }

  async function sendOne(order: OrderEntry, globalIdx: number) {
    if (!webhookConfig) return;
    const key = orderKey(order);
    const dec = decryptedOrders.get(globalIdx);
    if (!dec) return;
    relayError = null;
    try {
      await auth.ensureOrganiserUnlock();
    } catch (e) {
      relayError = e instanceof Error ? e.message : "Couldn't confirm it's you.";
      return;
    }

    sending = new Set([...sending, key]);
    try {
      const headers: Record<string, string> = {};
      if (webhookConfig.authHeaderName && webhookConfig.authHeaderValue) {
        headers[webhookConfig.authHeaderName] = webhookConfig.authHeaderValue;
      }

      const payload = buildPayload(order, dec);
      const result = await webhookRelay(eventId, webhookConfig.url, headers, payload);

      sentMap[key] = {
        sentAt: new Date().toISOString(),
        statusCode: result.status,
        success: result.status >= 200 && result.status < 300,
      };
      sentMap = { ...sentMap };
      persistSentMap();
    } catch (err) {
      sentMap[key] = {
        sentAt: new Date().toISOString(),
        statusCode: 0,
        success: false,
      };
      sentMap = { ...sentMap };
      persistSentMap();
    } finally {
      const next = new Set(sending);
      next.delete(key);
      sending = next;
    }
  }

  function unsentCount(seriesOrders: OrderEntry[]): number {
    const position = listIndex.position;
    return seriesOrders.filter((o) => decryptedOrders.has(position.get(o) ?? -1) && !sentMap[orderKey(o)]).length;
  }

  async function sendAllUnsent(seriesId: string, seriesOrders: OrderEntry[]) {
    // Once for the whole run: a decline must stop it, not ask again per order.
    relayError = null;
    try {
      await auth.ensureOrganiserUnlock();
    } catch (e) {
      relayError = e instanceof Error ? e.message : "Couldn't confirm it's you.";
      return;
    }
    bulkSending = seriesId;
    const position = listIndex.position;
    for (const order of seriesOrders) {
      const key = orderKey(order);
      const globalIdx = position.get(order) ?? -1;
      if (!decryptedOrders.has(globalIdx) || sentMap[key]) continue;
      await sendOne(order, globalIdx);
      // 200ms delay between sends
      await new Promise((r) => setTimeout(r, 200));
    }
    bulkSending = null;
  }

  // ---------------------------------------------------------------------------
  // Broadcast helpers
  // ---------------------------------------------------------------------------

  function getEmailRecipients(seriesFilter: string = "all"): Array<{ email: string; name?: string; seriesName?: string }> {
    const recipients: Array<{ email: string; name?: string; seriesName?: string }> = [];
    const seen = new Set<string>();
    for (const [idx, dec] of decryptedOrders) {
      const order = ordersResponse?.orders[idx];
      if (seriesFilter !== "all" && order?.seriesId !== seriesFilter) continue;
      if (dec.claimerEmail && !seen.has(dec.claimerEmail.toLowerCase())) {
        seen.add(dec.claimerEmail.toLowerCase());
        recipients.push({ email: dec.claimerEmail, seriesName: order?.seriesName });
      }
    }
    return recipients;
  }

  async function handleSendBroadcast(resumeOf?: string) {
    if (!event || broadcastSending) return;
    broadcastError = null;
    try {
      await auth.ensureOrganiserUnlock();
    } catch (e) {
      broadcastError = e instanceof Error ? e.message : "Couldn't confirm it's you.";
      return;
    }

    // Recipients come from opened orders: never send to part of the room without saying so.
    const gate = listGate(rowDetailsOf(ordersIn(broadcastSeriesFilter)));
    // A resume re-sends to recipients the server already holds: nothing here to wait for.
    if (!resumeOf && gate.kind === "loading") {
      broadcastError = `Attendee details are still loading (${gate.done} of ${gate.total}). Send once they have all arrived.`;
      return;
    }
    const recipients = getEmailRecipients(broadcastSeriesFilter);
    if (recipients.length === 0) {
      broadcastError = "No email recipients found. Only attendees who claimed with an email can receive broadcasts.";
      return;
    }

    // A resume re-sends what the server already holds; the compose box was
    // cleared when the first job queued, so there is nothing here to validate.
    if (!resumeOf) {
      // A service notice has no subject field — the platform writes it.
      if (!broadcastServiceType && !broadcastSubject.trim()) {
        broadcastError = "Subject is required.";
        return;
      }
      if (!broadcastBody.trim()) {
        broadcastError = broadcastServiceType ? "Write a short note explaining what changed." : "Message body is required.";
        return;
      }
    }

    const seriesLabel = broadcastSeriesFilter === "all"
      ? "all series"
      : event.series.find((s) => s.seriesId === broadcastSeriesFilter)?.name ?? "selected series";

    const verb = resumeOf
      ? "Send again to the attendees who missed it"
      : broadcastServiceType && event
        ? `Send "${serviceNoticeSubject(broadcastServiceType, event.title)}"`
        : `Send "${broadcastSubject.trim()}"`;
    // Say the quiet part at the moment of sending. A service notice reaches
    // people who told this organiser to stop emailing them; that is lawful for
    // a booking change and still not something to discover afterwards.
    const crossingWarning = broadcastServiceType && !resumeOf
      ? "\n\nThis is a service notice, so it will also reach ticket-holders who unsubscribed from your marketing. It cannot reach addresses that bounced or reported spam."
      : "";
    const gapWarning =
      !resumeOf && gate.kind === "gaps"
        ? `\n\nDetails for ${shortfall(gate)} tickets are missing (${gate.why}), so those ticket holders will NOT receive this.`
        : "";
    if (!confirm(`${verb} — ${recipients.length} recipient${recipients.length !== 1 ? "s" : ""} (${seriesLabel})?${crossingWarning}${gapWarning}`)) {
      return;
    }

    broadcastSending = true;
    broadcastJob = null;
    try {
      // Returns once the send is QUEUED. It runs on the server from here, so a
      // large attendee list no longer has to finish inside this request.
      broadcastJob = await startBroadcast({
        kind: "event",
        eventId,
        recipients,
        ...(resumeOf
          ? { resumeOf }
          : broadcastServiceType
            ? { serviceType: broadcastServiceType, note: broadcastBody.trim() }
            : {
                subject: broadcastSubject.trim(),
                htmlBody: buildEventBroadcastHtml(broadcastBody.trim(), event.title),
              }),
      });
      broadcastSubject = "";
      broadcastBody = "";
      broadcastServiceType = "";
      showPreview = false;
      void pollBroadcast(broadcastJob.jobId, (update) => { broadcastJob = update; }).catch(() => {
        // A dropped poll says nothing about a send running on the server.
      });
    } catch (err) {
      broadcastError = err instanceof Error ? err.message : "Failed to send broadcast";
    } finally {
      broadcastSending = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** What this page has opened, by ticket - so a poll opens only the new orders. */
  const opened = new OpenedOrders<DecryptedOrder>();
  const openRuns = new RunQueue((err) => console.error("[dashboard] opening orders failed:", err));
  /**
   * During a run, what it opened reaches the screen at most this often: each update
   * re-reads the whole list, and once per 50-order step held the page at 20k orders (#1061).
   */
  const SHOW_OPENED_MS = 500;
  let openedShownAt = 0;
  function showOpened(now = false): void {
    if (!now && performance.now() - openedShownAt < SHOW_OPENED_MS) return;
    openedShownAt = performance.now();
    if (ordersResponse) decryptedOrders = opened.remap(ordersResponse.orders);
  }
  /** Bumped when the keys lock: an opening run still going stops and keeps nothing. */
  let openEpoch = 0;
  /** Opened per step when no worker runs, then the page gets a turn. */
  const OPEN_CHUNK = 20;
  /** Orders per message to each opening worker. */
  const OPEN_BATCH = 50;
  /** Rows kept in the page's saved copy of the list (localStorage); none above it. */
  const ROW_CACHE_MAX = 5_000;

  /**
   * Opening runs in workers (order-opener.ts): thousands of orders never freeze the
   * page, and a long list splits across several (#1061). null = this browser has no
   * workers; the page opens them itself.
   */
  let opener: OrderOpenerPool | null | undefined;
  /** The account whose keys the workers hold (auth.seedAddress at hand-over). */
  let keyedAccount: string | null = null;
  function orderOpener(): OrderOpenerPool | null {
    if (opener === undefined) {
      opener =
        typeof Worker === "undefined"
          ? null
          : new OrderOpenerPool(
              liveOrderOpenerWorker,
              // Sized at each unlock, from the list then on screen.
              () => poolWidth(ordersResponse?.orders.length ?? 0, navigator.hardwareConcurrency),
            );
    }
    return opener;
  }
  // Leaving the page ends the worker, its keys and every run (Fable sign-off M1).
  $effect(() => () => endOpening());

  /**
   * Show a freshly read list. The display map is rebuilt in the same step from
   * what is already open: it is keyed by position, and a sale in an earlier
   * series shifts every later one.
   */
  function showOrders(fresh: EventOrdersResponse): void {
    ordersResponse = fresh;
    // An order erased (or re-sealed) since: what was opened from its old box goes now.
    opened.prune(fresh.orders);
    decryptedOrders = opened.remap(fresh.orders);
  }

  /**
   * Open the loaded orders with the organiser's seed-derived key - only those not
   * already open. Runs one at a time: a poll landing mid-run queues behind it.
   *
   * `prompt` only from a tap: on page open a locked seed shows the unlock panel
   * instead of a passkey or wallet sheet nobody asked for (#746 fix 1).
   */
  function decryptCurrent(prompt = false): Promise<void> {
    // One run at a time, a call joining one still waiting to start (live-orders.ts RunQueue).
    return openRuns.enqueue(prompt, decryptOnce);
  }

  async function decryptOnce(prompt: boolean): Promise<void> {
    // Left the page: nothing is opened for a dashboard no longer on screen.
    if (destroyed || !ordersResponse) return;
    const hasEncryptedOrders = ordersResponse.orders.some((o) => !!o.encryptedOrder);
    if (!hasEncryptedOrders) return;

    decrypting = true;
    try {
      await openOrders(prompt);
    } finally {
      // Everything opened is on screen before "Opening..." stops, on every way out: a step
      // that threw after its puts would otherwise read as "could not be opened" (Fable
      // sign-off #1061 F1). After a lock this shows nothing, as endOpening left it.
      showOpened(true);
      // Every way out - a lock, a failure, leaving the page - stops showing "Opening...".
      decrypting = false;
    }
  }

  async function openOrders(prompt: boolean): Promise<void> {
    if (!ordersResponse) return;
    if (!auth.seedAddress) {
      decryptError = "Not logged in. Cannot decrypt orders.";
      decrypting = false;
      return;
    }
    let secrets = await auth.getAccountSecrets();
    if (!secrets && prompt) {
      if (!(await auth.ensureAccountSetup({ identity: true }))) {
        decryptError = auth.seedUnavailable
          ? "Your account keys aren't on this device. Sign in again to fetch them."
          : "Attendee details stay locked until you confirm it's you.";
        decrypting = false;
        return;
      }
      secrets = await auth.getAccountSecrets();
      if (!secrets) {
        decryptError = "No signing key on this device. Restore from recovery to read order details.";
        decrypting = false;
        return;
      }
    }
    if (!secrets) {
      // No keys on this device now: nothing opened earlier may outlive them.
      endOpening();
      ordersLocked = true;
      decrypting = false;
      return;
    }
    ordersLocked = false;
    // Whose keys these are: the worker is keyed for this account only.
    const account = auth.seedAddress;

    // Every generation's order key this device holds (#642, #186): an order is sealed
    // to whichever was current when it was bought. Loaded on first use.
    const [{ orderKeysOf, openJsonWithAnyKey }, { orderSealContext, orderContactSealContext }] = await Promise.all([
      import("../../keyring/order-keys.js"),
      import("@woco/shared/crypto/sealed-box"),
    ]);
    const epoch = openEpoch;
    opened.markOpened();

    const worker = orderOpener();
    let useWorker = worker !== null;
    let pageKeys: Uint8Array[] | null = null;
    for (;;) {
      // Each step from the rows on screen NOW, so an order erased mid-run is never
      // opened (a new list is a new array, walked afresh); one that would not open is
      // recorded and not retried with this box.
      // A step is OPEN_BATCH per keyed worker (one before the first hand-over).
      const step = worker && useWorker ? OPEN_BATCH * Math.max(1, worker.width) : OPEN_CHUNK;
      const batch = ordersResponse ? opened.nextUnopened(ordersResponse.orders, step) : [];
      if (batch.length === 0) break;
      if (worker && useWorker) {
        if (!worker.keyedFor(epoch)) {
          const { secretKeys: keys } = await orderKeysOf(secrets);
          // Locked, left, or another account signed in while the keys were derived:
          // never hand them to a new worker (Fable sign-off S4).
          if (epoch !== openEpoch || destroyed || auth.seedAddress !== account) return;
          keyedAccount = account;
          worker.unlock(epoch, keys);
        }
        // Bound to THIS event and the SLOT's series (order-opener-core.ts).
        const out = await worker.open(
          epoch,
          eventId,
          // A plain copy: a worker message cannot carry a reactive proxy (2026-11-02), and the
          // list is raw now only because nothing proxies it - this holds if that changes.
          batch.map(({ order }, id) => ({ id, seriesId: order.seriesId, box: $state.snapshot(order.encryptedOrder), ...(order.contact ? { contact: $state.snapshot(order.contact) } : {}) })),
        );
        if (out.kind === "unavailable") {
          // Locked, or left, meanwhile: stop here, never re-walk and re-derive keys for nothing.
          if (epoch !== openEpoch || destroyed) return;
          // No worker after all: the rest open on this page.
          useWorker = false;
          continue;
        }
        // Locked, or left, while this batch ran: keep nothing it opened.
        if (out.kind === "locked" || epoch !== openEpoch || destroyed) return;
        const answered = new Map(out.results.map((r) => [r.id, r]));
        batch.forEach(({ order }, id) => {
          const r = answered.get(id);
          // No answer for a box counts as a failure, so a run can never loop on it.
          if (r?.data !== undefined) opened.put(order, r.data as DecryptedOrder);
          else opened.fail(order);
        });
        showOpened();
        continue;
      }
      // No worker (or it failed to start): open on this page, in steps.
      const keys = (pageKeys ??= (await orderKeysOf(secrets)).secretKeys);
      if (epoch !== openEpoch || destroyed) return;
      const results = await Promise.allSettled(
        batch.map(async ({ order }) => {
          // Bound to THIS event and the SLOT's series (the server sets
          // `order.seriesId` from the slot) — never the payload's own seriesId, so
          // an order lifted from another series fails to open instead of showing.
          const dec = await openJsonWithAnyKey<DecryptedOrder>(keys, order.encryptedOrder, orderSealContext(eventId, order.seriesId));
          if (!order.contact) return dec;
          return withCorrectedAddress(dec, await openContact({ open: openJsonWithAnyKey, contactContext: orderContactSealContext }, keys, eventId, order.seriesId, order.contact));
        }),
      );
      // Locked, or left, while this step ran: keep nothing it opened.
      if (epoch !== openEpoch || destroyed) return;
      results.forEach((r, k) => {
        if (r.status === "fulfilled") opened.put(batch[k].order, r.value);
        else opened.fail(batch[k].order);
      });
      // Against the list on screen now - a poll may have replaced it while this ran.
      showOpened();
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (epoch !== openEpoch || destroyed) return;
    }
    // The rest of the run's openings go on screen in decryptOnce's finally.
    decryptError = opened.failures > 0 ? `Failed to decrypt ${opened.failures} order(s)` : null;
  }

  // Unlocked - by the panel's tap or elsewhere this app open: show the details.
  // Locked again (the page sat hidden past the relock): hide them, and show the
  // panel, so a phone found unlocked does not keep attendee details on screen.
  $effect(() => {
    if (auth.hasIdentitySeed && ordersLocked && !decrypting) void decryptCurrent();
  });
  $effect(() => {
    // A keyed worker whose every open failed still holds keys (Fable sign-off S3).
    if (auth.kind === "passkey" && !auth.hasIdentitySeed && (decryptedOrders.size > 0 || decrypting || keyedAccount !== null)) {
      endOpening();
      ordersLocked = true;
    }
  });
  // The worker's keys belong to the account that opened them: signing out, or another
  // account on this page, ends it and everything it opened - for every login kind.
  $effect(() => {
    const account = auth.isConnected ? auth.seedAddress : null;
    if (keyedAccount !== null && account !== keyedAccount) endOpening();
  });

  /** Stop any opening run, end the worker, and forget everything opened. */
  function endOpening(): void {
    openEpoch++;
    keyedAccount = null;
    opener?.lock();
    opened.clear();
    decryptedOrders = new Map();
    decrypting = false;
  }

  /**
   * The browser reads the list itself (#965): rows from the chain and the server's
   * erasure answer (browser-orders.ts), then sealed orders in the background
   * (detail-queue.ts). This page's reads are kept in memory only.
   */
  /** The order row (seriesId + edition) whose tickets are being replaced. */
  let replacing = $state<string | null>(null);
  /** Bumped when tickets were replaced, so the undelivered list above is read again. */
  let undeliveredStale = $state(0);

  let browserOrders: { eventId: string; reader: BrowserOrders; queue: DetailQueue; verifier: BundleVerifier } | null = null;
  /** Where the list on screen came from: only the browser's list takes boxes from the queue. */
  let ordersSource: "browser" | "server" | null = null;
  function ordersReader(): { reader: BrowserOrders; queue: DetailQueue } {
    if (browserOrders?.eventId !== eventId) {
      browserOrders?.queue.stop();
      browserOrders?.verifier.dispose();
      // Each bundle is checked in a key-free worker, off this page's thread (#1061).
      const verifier = liveBundleVerifier();
      const queue = new DetailQueue({
        // Bundles of up to 100 orders where the gateway has them, one at a time where not.
        ...liveGatewayFetcher(verifier),
        now: () => Date.now(),
        setTimer: (cb, ms) => setTimeout(cb, ms),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        random: Math.random,
        // A long background load needs a fresh erasure answer: never asks to sign in.
        wantCoverage: () => void refreshOrders(),
        onChange: scheduleRebuild,
      });
      browserOrders = { eventId, reader: new BrowserOrders(liveBrowserOrdersDeps(eventId), canReadLedger), queue, verifier };
    }
    return browserOrders;
  }
  /**
   * The page is gone. A read, a poll or a batch of boxes still in flight can land
   * after this; none of them may start opening orders (Fable sign-off M1).
   */
  let destroyed = false;
  $effect(() => () => {
    destroyed = true;
    openEpoch++;
    browserOrders?.queue.stop();
    if (rebuildTimer !== null) clearTimeout(rebuildTimer);
    rebuildTimer = null;
    browserOrders?.verifier.dispose();
  });
  /**
   * This page is reading: a read in progress, or orders still to fetch. A queue stuck
   * waiting for a fresh erasure answer fetches nothing, so it holds nobody up.
   */
  function readingNow(): boolean {
    if (destroyed) return false;
    if (ordersLoad !== null) return true;
    const queue = browserOrders?.queue;
    return !!queue && queue.progress().waiting > 0 && queue.waitingOn() !== "erasure-check";
  }
  // The audience sync reads behind this page, never beside it (gateway-share.ts).
  $effect(() => registerForeground(readingNow));

  /**
   * Boxes arrive one by one: show them in batches, not one repaint per order. A rebuild
   * walks the whole list, so a long one waits longer between them (#1061).
   */
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  const REBUILD_MS = 250;
  const REBUILD_MS_LONG_LIST = 1_000;
  function scheduleRebuild(): void {
    if (rebuildTimer !== null || destroyed) return;
    const wait = (ordersResponse?.orders.length ?? 0) > ROW_CACHE_MAX ? REBUILD_MS_LONG_LIST : REBUILD_MS;
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null;
      detailTick++;
      if (destroyed || ordersSource !== "browser" || !browserOrders || !ordersResponse) return;
      const { reader, queue } = browserOrders;
      showOrders(reader.build((root) => queue.box(root)));
      void decryptCurrent();
    }, wait);
  }

  /**
   * The orders. Rows come from the chain and the server's erasure answer, and show
   * at once; their sealed orders follow from the queue. The server's full read only
   * for a series on a ledger this browser cannot read - not when a chain read or the
   * server's answer failed: its full read is the per-ticket cost #965 removed, and
   * would fail on the answer the same way (Fable consult 2026-11-01 Q7). Then what is
   * on screen stays, and the poller retries with backoff.
   */
  let ordersLoad: Promise<EventOrdersResponse | null> | null = null;
  function loadOrders(opts?: RequestSigningOptions): Promise<EventOrdersResponse | null> {
    // One read at a time: a poll, a page open and the queue's refresh share it.
    return (ordersLoad ??= readOrders(opts).finally(() => (ordersLoad = null)));
  }

  async function readOrders(opts?: RequestSigningOptions): Promise<EventOrdersResponse | null> {
    const { reader, queue } = ordersReader();
    try {
      const read = await reader.loadRows(opts);
      if (read) {
        queue.cover(read.coverage);
        const data = reader.build((root) => queue.box(root));
        ordersSource = "browser";
        ordersReadError = null;
        // Rows only (no boxes), and not past ROW_CACHE_MAX: ~200 KB per 1,000 rows, and the
        // site's whole storage is ~5 MB. Above it, an older smaller copy would paint wrong.
        if (data.orders.length <= ROW_CACHE_MAX) {
          cacheSet(cacheKey.eventOrders(eventId), withoutSealedOrders(data), TTL.EVENT_ORDERS);
        } else {
          cacheDel(cacheKey.eventOrders(eventId));
        }
        return data;
      }
    } catch (err) {
      console.warn("[dashboard] reading orders failed; retrying on the next check:", err);
      ordersReadError =
        err instanceof OrdersStatusUnavailable
          ? "Couldn't check your orders right now. Retrying..."
          : "Couldn't read the ticket ledger right now. Retrying...";
      return null;
    }
    const data = (await getEventOrdersSWR(eventId).refresh(opts)).data ?? null;
    if (data) {
      ordersSource = "server";
      ordersReadError = null;
    }
    return data;
  }

  /** A poll found the count moved: read the list, show it, open only the new orders - never asking. */
  async function refreshOrders(): Promise<boolean> {
    const fresh = await loadOrders({ establish: false });
    if (destroyed || !fresh || !event) return false;
    showOrders(fresh);
    // A real list is on screen now - also after a failed first read - so polling stays on
    // once that read's error clears (Fable sign-off M2).
    ordersFromServer = true;
    void decryptCurrent();
    return true;
  }

  /** The row's order root, when the browser read it (none for the server's list). */
  function rootOfRow(order: OrderEntry): string | null {
    return ordersSource === "browser" && browserOrders ? browserOrders.reader.rootOf(order) : null;
  }

  /** Where a row's attendee details stand, when they are not on screen. Reads `detailTick`. */
  function detailState(order: OrderEntry): DetailState | undefined {
    void detailTick;
    const root = rootOfRow(order);
    return root && browserOrders ? browserOrders.queue.state(root) : undefined;
  }

  const DETAIL_LABEL: Record<DetailState, string> = {
    queued: "Loading details...",
    fetching: "Loading details...",
    retrying: "Details unavailable - retrying",
    ready: "Opening...",
    missing: "Details not found",
    unreadable: "Details unreadable",
  };

  /** What a row shows in place of attendee details it does not have. */
  function detailLabel(order: OrderEntry): string {
    if (order.encryptedOrder) return ordersLocked ? "Locked" : decrypting ? "Opening..." : "-";
    const state = detailState(order);
    return state ? DETAIL_LABEL[state] : "-";
  }

  /** The background load's tally, while the browser's list is on screen. Reads `detailTick`. */
  function detailProgress() {
    void detailTick;
    if (ordersSource !== "browser" || !browserOrders) return null;
    return { ...browserOrders.queue.progress(), waitingOn: browserOrders.queue.waitingOn() };
  }

  // The page on screen is fetched first.
  $effect(() => {
    if (!ordersResponse || !browserOrders || ordersSource !== "browser") return;
    const { reader, queue } = browserOrders;
    const visible: string[] = [];
    for (const [seriesId, rows] of listIndex.bySeries) {
      const page = seriesPage[seriesId] ?? 0;
      for (const order of rows.slice(page * ORDERS_PAGE_SIZE, (page + 1) * ORDERS_PAGE_SIZE)) {
        const root = reader.rootOf(order);
        if (root) visible.push(root);
      }
    }
    untrack(() => queue.prioritise(visible));
  });

  // New sales appear while the page is open and in view (rules: live-orders.ts).
  // Also after a failed first read: the poller's backoff is the retry.
  const liveReady = $derived((ordersFromServer || ordersReadError !== null) && !error && !!event);
  $effect(() => {
    if (!liveReady) return;
    const id = eventId;
    const poller = createOrdersPoller({
      intervalMs: ORDERS_POLL_MS,
      // From the chain once the browser knows the registrations; the server's count before that.
      count: async () =>
        (await ordersReader().reader.count().catch(() => null)) ?? (await getEventOrderCount(id, { establish: false })).count,
      refresh: refreshOrders,
      // A session already on this device: a poll never starts a sign-in.
      canRequest: () => auth.isConnected && auth.hasSession,
      // The in-memory flag outlives a sign-out in another tab; the stored delegation does not.
      sessionStored: async () => {
        const parent = auth.parent;
        return !!parent && !!(await getSessionDelegation(parent));
      },
      isVisible: () => document.visibilityState === "visible",
      onVisibilityChange: (cb) => {
        document.addEventListener("visibilitychange", cb);
        window.addEventListener("focus", cb);
        return () => {
          document.removeEventListener("visibilitychange", cb);
          window.removeEventListener("focus", cb);
        };
      },
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
    });
    // After a failed first read no count matches, so the first check reads the list again.
    poller.start(untrack(() => (ordersReadError !== null ? -1 : (ordersResponse?.orders.length ?? 0))));
    return () => poller.stop();
  });

  onMount(async () => {
    // Webhooks off: drop any stored config, which held the endpoint's auth header in clear.
    if (!FEATURES.webhooksAllowed) clearWebhookConfig();
    webhookConfig = FEATURES.webhooksAllowed ? loadWebhookConfig() : null;
    sentMap = loadSentMap();
    if (webhookConfig) {
      webhookFormUrl = webhookConfig.url;
      webhookFormAuthName = webhookConfig.authHeaderName ?? "Authorization";
      webhookFormAuthValue = webhookConfig.authHeaderValue ?? "";
    }

    if (!auth.isConnected) {
      error = "Please sign in to view the dashboard";
      loading = false;
      return;
    }

    // EIP-712 must be signed before any user-specific data (orders, attendees)
    // is rendered. Cache key is per-event but the contents
    // are private to the organiser, so painting pre-session would skip the
    // boundary that proves the wallet is currently controlled.
    if (!auth.hasSession) {
      const ok = await auth.ensureSession();
      if (!ok) {
        error = "Session authentication required to view order data.";
        loading = false;
        return;
      }
    }

    // ── Step 1: Paint from cache if we have it ────────────────────────────
    // Only if the cached event confirms the current user is the organiser —
    // never reveal another organiser's cached orders.
    const evSWR = getEventSWR(eventId);
    const ordersSWR = getEventOrdersSWR(eventId);

    let cachedShown = false;
    if (
      evSWR.cached &&
      ordersSWR.cached &&
      auth.parent?.toLowerCase() === evSWR.cached.creatorAddress.toLowerCase()
    ) {
      event = evSWR.cached;
      showOrders(ordersSWR.cached);
      loading = false;
      cachedShown = true;
      // Decrypt the cached set in the background while fresh data is loading.
      decryptCurrent();
    }

    // ── Step 2: Refresh from the server ───────────────────────────────────
    try {
      const evResp = await evSWR.refresh();
      const ev = evResp.data;
      if (!ev) {
        if (!cachedShown) {
          // Only a 404 means the event is not there. Every other failure — a
          // rejected session, an offline phone, a 500 — used to render here as
          // "Event not found", telling an organiser their event had vanished
          // when nothing had happened to it (#291).
          error = evResp.status === 404
            ? "Event not found"
            : "Couldn't load this event right now — it hasn't gone anywhere. Try again in a moment.";
          loading = false;
        }
        return;
      }
      if (auth.parent?.toLowerCase() !== ev.creatorAddress.toLowerCase()) {
        const me = auth.parent ?? "(not signed in)";
        error = `Only the event organizer can view this dashboard.\nSigned in as: ${me}\nEvent owner:  ${ev.creatorAddress}`;
        // If we showed cached data, clear it — user is not the organiser.
        event = null;
        ordersResponse = null;
        loading = false;
        return;
      }

      const freshOrders = await loadOrders();

      event = ev;
      if (freshOrders) {
        showOrders(freshOrders);
        ordersFromServer = true;
      }
      loading = false;

      // Decrypt fresh data (replaces any prior decrypt run).
      await decryptCurrent();
    } catch (e) {
      if (!cachedShown) {
        error = e instanceof Error ? e.message : "Failed to load dashboard";
      }
      loading = false;
      decrypting = false;
    }
  });
</script>

<div class="dashboard">
  <button class="back-link" onclick={() => navigate(`/event/${eventId}`)}>
    &larr; Back to event
  </button>

  {#if loading}
    <p class="status">Loading dashboard...</p>
  {:else if error}
    <p class="error">{error}</p>
  {:else if event && ordersResponse}
    <span class="kicker">Event Admin</span>
    <h1>Orders Dashboard</h1>
    <p class="subtitle">{event.title}</p>

    {#if event.removed}
      <p class="removed-note">
        WoCo took this event down, so nobody can find it or buy a ticket. Tickets already sold still work at the
        door, and the takings are held. Think that's wrong? <a href={routeHref(reportPath("event", eventId))}>Tell us</a>.
      </p>
    {/if}

    {#if event.cancelledAt}
      <CancellationStatus
        {eventId}
        cancelledAt={event.cancelledAt}
        pageNotUpdated={cancelPageNotUpdated}
        onupdatepage={updateCancelledPage}
        onnotify={openCancellationNotice}
        justNow={cancelledJustNow}
      />
    {/if}

    {#key undeliveredStale}
      <UndeliveredTickets {eventId} onchanged={() => void refreshOrders()} />
    {/key}

    <!-- Tab bar -->
    <div class="tab-bar">
      <button
        class="tab-btn"
        class:active={activeTab === "orders"}
        onclick={() => (activeTab = "orders")}
      >
        Orders
      </button>
      {#if hasSeats}
        <button
          class="tab-btn"
          class:active={activeTab === "seats"}
          onclick={() => (activeTab = "seats")}
        >
          Seats
        </button>
      {/if}
      <button
        class="tab-btn"
        class:active={activeTab === "broadcast"}
        onclick={() => (activeTab = "broadcast")}
      >
        Broadcast
      </button>
      <button
        class="tab-btn"
        class:active={activeTab === "payments"}
        onclick={() => (activeTab = "payments")}
      >
        Payments
      </button>
      <button
        class="tab-btn"
        class:active={activeTab === "door"}
        onclick={() => (activeTab = "door")}
      >
        Door
      </button>
      <button
        class="tab-btn"
        class:active={activeTab === "edit"}
        onclick={() => (activeTab = "edit")}
      >
        Edit
      </button>
    </div>

    {#if activeTab === "seats" && hasSeats}
      {#await seatsPanel()}
        <p class="seats-loading">Loading seats…</p>
      {:then { default: SeatsPanel }}
        <SeatsPanel {event} apiUrl={import.meta.env.VITE_API_URL || ""} ticketInfo={seatTicketInfo} />
      {:catch}
        <p class="seats-loading">Seats couldn't be loaded. Reload the page to try again.</p>
      {/await}
    {:else if activeTab === "edit"}
      <!-- Edit tab — event-level metadata (tiers/pricing are on-chain committed) -->
      <EditEventPanel
        {event}
        ordersCount={ordersResponse.orders.length}
        onsaved={(feed) => {
          event = feed;
          // Keep the SWR paint cache in step so re-entering the dashboard
          // doesn't flash the pre-edit event.
          cacheSet(cacheKey.event(eventId), feed, TTL.EVENT);
        }}
        ondeleted={() => cacheDel(cacheKey.event(eventId))}
        onleave={() => navigate("/creator/events")}
        oncancelled={(feed, feedUpdated) => {
          event = feed;
          cancelledJustNow = true;
          void pageRefresh.now();
          cancelPageNotUpdated = !feedUpdated;
          cacheSet(cacheKey.event(eventId), feed, TTL.EVENT);
          openCancellationNotice();
        }}
      />
    {:else if activeTab === "payments"}
      <!-- Payments tab — Stripe Connect onboarding + status -->
      <div class="payments-section">
        <StripeConnect />
      </div>
    {:else if activeTab === "door"}
      <!-- Door tab — scanner setup + live check-in counts -->
      <CheckinPanel
        {eventId}
        {event}
        orders={ordersResponse.orders}
        {decryptedOrders}
        {decrypting}
        rosterGate={listGate(rowDetailsOf(ordersResponse.orders))}
        onEnsureDecrypted={() => decryptCurrent(true)}
      />
    {:else if activeTab === "broadcast"}
      <!-- Broadcast tab -->
      {@const emailRecipients = getEmailRecipients(broadcastSeriesFilter)}
      {@const broadcastGate = listGate(rowDetailsOf(ordersIn(broadcastSeriesFilter)))}
      <div class="broadcast-section">

        {#if decryptedOrders.size === 0 && ordersResponse && ordersResponse.orders.some((o) => !!o.encryptedOrder)}
          <div class="broadcast-notice">
            Orders need to be decrypted before you can send broadcasts.
            Switch to the Orders tab to trigger decryption, then come back here.
          </div>
        {:else if ordersResponse && ordersResponse.orders.length === 0}
          <div class="empty-state">
            <p>No attendees yet. Broadcasts will be available once people claim tickets with an email address.</p>
          </div>
        {:else}

          <!-- Series filter + recipient count -->
          <div class="broadcast-toolbar">
            <div class="broadcast-filter">
              <label class="filter-label" for="series-filter">Audience</label>
              <select id="series-filter" class="filter-select" bind:value={broadcastSeriesFilter}>
                <option value="all">All series ({getEmailRecipients("all").length} emails)</option>
                {#if event}
                  {#each event.series as series}
                    {@const count = getEmailRecipients(series.seriesId).length}
                    {#if count > 0}
                      <option value={series.seriesId}>{series.name} ({count})</option>
                    {/if}
                  {/each}
                {/if}
              </select>
            </div>

            <button
              class="btn-toggle-recipients"
              onclick={() => (showRecipientList = !showRecipientList)}
              disabled={emailRecipients.length === 0}
            >
              {emailRecipients.length} recipient{emailRecipients.length !== 1 ? "s" : ""}
              <span class="chevron-sm" class:open={showRecipientList}></span>
            </button>
          </div>

          <!-- Collapsible recipient list -->
          {#if showRecipientList && emailRecipients.length > 0}
            <div class="recipient-list">
              {#each emailRecipients as r}
                <div class="recipient-row">
                  <span class="recipient-email">{r.email}</span>
                  {#if r.seriesName}
                    <span class="recipient-series">{r.seriesName}</span>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}

          <!-- Compose form -->
          <div class="broadcast-compose">
            <label class="broadcast-field">
              <span>Message type</span>
              <select class="filter-select" bind:value={broadcastServiceType}>
                <option value="">Regular update</option>
                {#each SERVICE_NOTICE_TYPES as t}
                  <option value={t}>{SERVICE_NOTICE_LABELS[t]}</option>
                {/each}
              </select>
            </label>

            {#if broadcastServiceType && event}
              <div class="service-notice-banner">
                <p>
                  <strong>This reaches everyone holding a ticket</strong> — including people who
                  unsubscribed from your marketing. That is allowed because it is about their
                  booking, not promotion, so WoCo writes the subject and the wording around your
                  note and you cannot change them.
                </p>
                <p class="service-notice-sub">
                  It will not reach addresses that bounced or reported spam — nothing can.
                </p>
              </div>

              <div class="broadcast-field">
                <span>Subject <em>(written for you)</em></span>
                <input type="text" value={serviceNoticeSubject(broadcastServiceType, event.title)} readonly />
              </div>
            {:else}
              <label class="broadcast-field">
                <span>Subject</span>
                <input
                  type="text"
                  placeholder="e.g. Important update about the event"
                  bind:value={broadcastSubject}
                  maxlength="200"
                />
              </label>
            {/if}

            <label class="broadcast-field">
              <span>{broadcastServiceType ? "Your note" : "Message"}</span>
              <textarea
                placeholder={broadcastServiceType
                  ? "Say what changed and what happens next — e.g. refunds are automatic and arrive within 5 working days."
                  : "Write your message here. Line breaks will be preserved in the email."}
                bind:value={broadcastBody}
                rows="8"
              ></textarea>
            </label>
          </div>

          <!-- Preview toggle -->
          {#if broadcastBody.trim()}
            <button
              class="btn-preview-toggle"
              onclick={() => (showPreview = !showPreview)}
            >
              {showPreview ? "Hide preview" : "Preview email"}
            </button>

            {#if showPreview && event}
              <div class="email-preview">
                <div class="preview-header">
                  <div class="preview-meta">
                    <span class="preview-label">From:</span>
                    <span>"{event.title}" &lt;events@woco-net.com&gt;</span>
                  </div>
                  <div class="preview-meta">
                    <span class="preview-label">Subject:</span>
                    <span>
                      {#if broadcastServiceType}
                        {serviceNoticeSubject(broadcastServiceType, event.title)}
                      {:else}
                        {broadcastSubject || "(no subject)"}
                      {/if}
                    </span>
                  </div>
                  <div class="preview-meta">
                    <span class="preview-label">To:</span>
                    <span>{emailRecipients.length} recipient{emailRecipients.length !== 1 ? "s" : ""} (sent individually)</span>
                  </div>
                </div>
                {#if broadcastServiceType}
                  <!--
                    Rendered from the same shared strings the server composes with,
                    rather than re-implementing its HTML builder here. Duplicating the
                    builder is how two copies drift, which is exactly what #252 was.
                    So this shows the CONTENT faithfully and not the exact chrome.
                  -->
                  <div class="preview-body service-notice-preview">
                    <p class="service-notice-disclosure">{serviceNoticeDisclosure(event.title)}</p>
                    <p class="service-notice-note">{broadcastBody.trim()}</p>
                    <p class="service-notice-footnote">
                      WoCo adds your unsubscribe link and postal address below this.
                    </p>
                  </div>
                {:else}
                  <div class="preview-body">
                    {@html buildEventBroadcastHtml(broadcastBody.trim(), event.title)}
                  </div>
                {/if}
              </div>
            {/if}
          {/if}

          <!-- Feedback -->
          {#if broadcastError}
            <p class="broadcast-error">{broadcastError}</p>
          {/if}

          {#if broadcastJob}
            <BroadcastProgress
              job={broadcastJob}
              onResume={(dead) => void handleSendBroadcast(dead.jobId)}
              onDismiss={() => { broadcastJob = null; }}
            />
          {/if}

          <!-- Send button -->
          <div class="broadcast-actions">
            <button
              class="btn-broadcast"
              disabled={broadcastSending
                || broadcastGate.kind === "loading"
                || emailRecipients.length === 0
                || !broadcastBody.trim()
                || (!broadcastServiceType && !broadcastSubject.trim())}
              onclick={() => void handleSendBroadcast()}
            >
              {#if broadcastSending}
                Starting…
              {:else if broadcastGate.kind === "loading"}
                Loading attendee details ({broadcastGate.done} of {broadcastGate.total})…
              {:else}
                Send to {emailRecipients.length} recipient{emailRecipients.length !== 1 ? "s" : ""}
              {/if}
            </button>
            <span class="broadcast-rate-hint">Max 5 broadcasts per hour</span>
          </div>
          {#if broadcastGate.kind === "gaps"}
            <p class="warning">
              Details for {shortfall(broadcastGate)} tickets are missing ({broadcastGate.why}). Those ticket holders
              won't receive this.
            </p>
          {/if}

        {/if}
      </div>

    {:else}

    <!-- Webhook config panel -->
    {#if FEATURES.webhooksAllowed}
    <div class="webhook-section">
      <button
        class="webhook-toggle"
        onclick={() => (showWebhookConfig = !showWebhookConfig)}
      >
        Webhook {webhookConfig ? "(configured)" : "(not configured)"}
        <span class="chevron" class:open={showWebhookConfig}></span>
      </button>

      {#if showWebhookConfig}
        <div class="webhook-config">
          <label class="config-field">
            <span>Endpoint URL</span>
            <input
              type="url"
              placeholder="https://api.example.com/webhook"
              bind:value={webhookFormUrl}
            />
          </label>
          <label class="config-field">
            <span>Auth header name</span>
            <input
              type="text"
              placeholder="Authorization"
              bind:value={webhookFormAuthName}
            />
          </label>
          <label class="config-field">
            <span>Auth header value</span>
            <input
              type="password"
              placeholder="Bearer sk-..."
              bind:value={webhookFormAuthValue}
            />
          </label>
          <p class="config-hint">Credentials stored only in your browser.</p>
          <div class="config-actions">
            <button class="btn-save" onclick={saveWebhookConfig}>Save</button>
            {#if webhookConfig}
              <button class="btn-remove" onclick={clearWebhookConfig}>Remove</button>
            {/if}
          </div>
        </div>
      {/if}
    </div>
    {/if}

    <!-- ── Sales overview (organiser-only) ────────────────────────────────────
         Replaces the customer-facing "X / Y available" line on the event
         page. Shows every series with sold / total / remaining so the
         organiser sees real-time stock at a glance, including series that
         haven't sold yet. ─────────────────────────────────────────────── -->
    {@const _grouped = listIndex.bySeries}
    {@const _totalSold = ordersResponse.orders.length}
    {@const _totalSupply = event.series.reduce((acc, s) => acc + s.totalSupply, 0)}
    <div class="sales-panel">
      <div class="sales-summary">
        <div class="sales-stat">
          <span class="sales-stat-label">Sold</span>
          <span class="sales-stat-value">{_totalSold}</span>
        </div>
        <div class="sales-stat">
          <span class="sales-stat-label">Remaining</span>
          <span class="sales-stat-value">{Math.max(0, _totalSupply - _totalSold)}</span>
        </div>
        <div class="sales-stat">
          <span class="sales-stat-label">Total</span>
          <span class="sales-stat-value">{_totalSupply}</span>
        </div>
      </div>
      <table class="sales-table">
        <thead>
          <tr>
            <th>Ticket</th>
            <th class="num">Sold</th>
            <th class="num">Remaining</th>
            <th class="num">Total</th>
            <th class="num">% sold</th>
          </tr>
        </thead>
        <tbody>
          {#each event.series as series}
            {@const sold = (_grouped.get(series.seriesId) ?? []).length}
            {@const remaining = Math.max(0, series.totalSupply - sold)}
            {@const pct = series.totalSupply > 0 ? Math.round((sold / series.totalSupply) * 100) : 0}
            <tr>
              <td>{series.name}</td>
              <td class="num">{sold}</td>
              <td class="num">{remaining}</td>
              <td class="num">{series.totalSupply}</td>
              <td class="num">{pct}%</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    {#if ordersResponse.orders.length === 0}
      <div class="empty-state">
        <p>No orders yet. Orders will appear here when attendees claim tickets with order data.</p>
      </div>
    {:else}
      {#if decrypting}
        <p class="status">Decrypting order data...</p>
      {/if}

      {#if decryptError}
        <p class="warning">{decryptError}</p>
      {/if}

      {#if ordersLocked}
        <UnlockPanel subject="Attendee details" action="Show attendees" />
      {/if}

      {#if ordersReadError}
        <p class="warning">{ordersReadError}</p>
      {/if}

      {@const progress = detailProgress()}
      {#if progress && progress.total > progress.ready}
        <p class="status detail-progress">
          Attendee details: {progress.ready} of {progress.total} loaded{#if progress.missing > 0}, {progress.missing} not found{/if}{#if progress.unreadable > 0}, {progress.unreadable} unreadable{/if}{#if progress.retrying > 0}, {progress.retrying} retrying{/if}.
          {#if progress.waitingOn === "gateway"}Paused briefly - the storage gateway asked us to slow down.{:else if progress.waitingOn === "erasure-check"}Waiting for the latest erasure check.{/if}
        </p>
      {/if}

      {@const grouped = listIndex.bySeries}
      {@const rowIndex = listIndex.position}
      {#each event.series as series}
        {@const seriesOrders = grouped.get(series.seriesId) ?? []}
        {#if seriesOrders.length > 0}
          {@const remaining = Math.max(0, series.totalSupply - seriesOrders.length)}
          {@const pages = Math.ceil(seriesOrders.length / ORDERS_PAGE_SIZE)}
          {@const page = Math.min(seriesPage[series.seriesId] ?? 0, pages - 1)}
          {@const pageRows = seriesOrders.slice(page * ORDERS_PAGE_SIZE, (page + 1) * ORDERS_PAGE_SIZE)}
          <div class="series-section">
            <div class="series-header">
              <h2>{series.name}</h2>
              <span class="order-count">
                {seriesOrders.length} / {series.totalSupply} sold · {remaining} remaining
              </span>
              {#if event.orderFields && decryptedOrders.size > 0}
                {@const csvGate = listGate(rowDetailsOf(seriesOrders))}
                <button
                  class="csv-btn"
                  disabled={csvGate.kind === "loading"}
                  onclick={() => downloadCSV(series.name, seriesOrders, event!.orderFields!)}
                >
                  {csvGate.kind === "loading" ? `Export CSV (details ${csvGate.done} of ${csvGate.total})` : "Export CSV"}
                </button>
              {/if}
              {#if FEATURES.webhooksAllowed && webhookConfig && decryptedOrders.size > 0}
                {@const unsent = unsentCount(seriesOrders)}
                {#if unsent > 0}
                  <button
                    class="bulk-send-btn"
                    disabled={bulkSending === series.seriesId}
                    onclick={() => sendAllUnsent(series.seriesId, seriesOrders)}
                  >
                    {bulkSending === series.seriesId ? "Sending..." : `Send ${unsent} unsent`}
                  </button>
                {/if}
                {#if relayError}<p class="broadcast-error">{relayError}</p>{/if}
              {/if}
            </div>
            {#if event.orderFields && decryptedOrders.size > 0}
              <p class="csv-note">
                An exported guest list holds your attendees' details. Keep it secure, delete it when
                you no longer need it, and remove anyone we tell you has been erased.
              </p>
            {/if}

            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Edition</th>
                    {#if series.seating && hasSeats}<th>Seat</th>{/if}
                    <th>Claimer</th>
                    <th>Paid via</th>
                    <th>Claimed At</th>
                    {#if event.orderFields}
                      {#each event.orderFields as field}
                        <th>{field.label}</th>
                      {/each}
                    {/if}
                    {#if FEATURES.webhooksAllowed}<th>Webhook</th>{/if}
                  </tr>
                </thead>
                <tbody>
                  {#each pageRows as order (orderSlotKey(order))}
                    {@const globalIdx = rowIndex.get(order) ?? -1}
                    {@const dec = decryptedOrders.get(globalIdx)}
                    {@const key = orderKey(order)}
                    {@const sent = sentMap[key]}
                    {@const isSending = sending.has(key)}
                    <tr>
                      <td>#{order.edition}</td>
                      {#if series.seating && hasSeats}
                        {@const placed = orderSeats.get(orderSlotKey(order))}
                        <td class="seat-cell">
                          {placed?.seat ?? "…"}
                          {#if placed?.from}<span class="moved">moved from {placed.from}</span>{/if}
                        </td>
                      {/if}
                      <td class="address" title={order.erased ? "" : order.claimerAddress}>
                        {#if order.erased}
                          <!-- #546: the record is gone; the address left is only the
                               ticket's single-use key, meaningless to the organiser. -->
                          <span class="claim-type">Erased on request</span>
                        {:else if dec?.addressUnreadable}
                          <span class="claim-type">{ADDRESS_UNREADABLE}</span>
                        {:else if order.claimerAddress.startsWith("email:")}
                          {#if dec?.claimerEmail}
                            <span class="claim-email">{dec.claimerEmail}</span>
                          {:else}
                            <span class="claim-type">Email claim</span>
                          {/if}
                        {:else if dec?.claimerEmail}
                          <span class="claim-email">{dec.claimerEmail}</span>
                        {:else if order.claimerAddress.startsWith("wallet:")}
                          <!-- Feed handle is a privacy hash; the readable address
                               lives in the sealed order blob (organiser-only). -->
                          {#if dec?.claimerAddress}
                            {dec.claimerAddress.slice(0, 6)}...{dec.claimerAddress.slice(-4)}
                          {:else}
                            <span class="claim-type">Wallet claim</span>
                          {/if}
                        {:else if dec}
                          {order.claimerAddress.slice(0, 6)}...{order.claimerAddress.slice(-4)}
                        {:else}
                          <!-- The address here is the ticket's single-use key: say where the details stand instead. -->
                          <span class="claim-type">{detailLabel(order)}</span>
                        {/if}
                        {#if order.via === "stripe" && order.refund !== "refunded" && order.refund !== "disputed" && !order.erased}
                          <button class="wrong-email" onclick={() => (replacing = orderSlotKey(order))}>Wrong email?</button>
                        {/if}
                      </td>
                      <td>
                        {#if order.via === "stripe"}
                          <span class="via-badge via-badge--stripe">Card</span>
                        {:else if order.via === "crypto"}
                          <span class="via-badge via-badge--crypto">Crypto</span>
                        {:else if order.via === "free"}
                          <span class="via-badge via-badge--free">Free</span>
                        {:else}
                          <span class="via-badge via-badge--unknown">—</span>
                        {/if}
                        {#if order.refund === "refunded"}
                          <span class="refund-badge" title="Refunded in full. This ticket no longer gets in at the door.">Refunded</span>
                        {:else if order.refund === "disputed"}
                          <span class="refund-badge" title="The buyer's bank took this payment back. This ticket no longer gets in at the door. Check the dispute in Stripe.">Disputed</span>
                        {:else if order.refund === "partial"}
                          <span class="refund-badge refund-badge--partial" title="Part of this order was refunded. The tickets still get in - check the payment in Stripe.">Part refunded</span>
                        {/if}
                      </td>
                      <td>{order.claimedAt ? new Date(order.claimedAt).toLocaleString() : "—"}</td>
                      {#if event.orderFields}
                        {#each event.orderFields as field}
                          <td>{dec ? (dec.fields?.[field.id] ?? "-") : ""}</td>
                        {/each}
                      {/if}
                      {#if FEATURES.webhooksAllowed}
                      <td class="webhook-cell">
                        {#if isSending}
                          <span class="badge badge-sending">Sending...</span>
                        {:else if sent?.success}
                          <span class="badge badge-sent" title="Sent {new Date(sent.sentAt).toLocaleString()}">Sent</span>
                        {:else if sent && !sent.success}
                          <button
                            class="badge badge-failed"
                            title="Failed ({sent.statusCode}) — click to retry"
                            onclick={() => sendOne(order, globalIdx)}
                          >Failed</button>
                        {:else if webhookConfig && dec}
                          <button
                            class="btn-send"
                            onclick={() => sendOne(order, globalIdx)}
                          >Send</button>
                        {:else if !webhookConfig}
                          <span class="badge badge-none">No webhook</span>
                        {:else}
                          <span class="badge badge-none">-</span>
                        {/if}
                      </td>
                      {/if}
                    </tr>
                    {#if replacing === orderSlotKey(order)}
                      <tr>
                        <td colspan="99">
                          <ReplaceTicket {eventId} seriesId={order.seriesId} edition={order.edition} onclose={() => (replacing = null)} ondone={() => { undeliveredStale++; void refreshOrders(); }} />
                        </td>
                      </tr>
                    {/if}
                  {/each}
                </tbody>
              </table>
            </div>
            {#if pages > 1}
              <div class="pager">
                <button disabled={page === 0} onclick={() => (seriesPage = { ...seriesPage, [series.seriesId]: page - 1 })}>
                  Previous
                </button>
                <span>
                  {page * ORDERS_PAGE_SIZE + 1}-{Math.min((page + 1) * ORDERS_PAGE_SIZE, seriesOrders.length)} of {seriesOrders.length}
                </span>
                <button disabled={page >= pages - 1} onclick={() => (seriesPage = { ...seriesPage, [series.seriesId]: page + 1 })}>
                  Next
                </button>
              </div>
            {/if}
          </div>
        {/if}
      {/each}
    {/if}

    {/if} <!-- end {:else} orders tab -->
  {:else if event && ordersReadError}
    <h1>Orders Dashboard</h1>
    <p class="subtitle">{event.title}</p>
    <p class="warning">{ordersReadError}</p>
  {/if}
</div>

<style>
  .dashboard {
    max-width: 960px;
    margin: 0 auto;
  }

  .back-link {
    color: var(--text-muted);
    font-size: 0.875rem;
    margin-bottom: 1.5rem;
    display: inline-block;
    transition: color var(--transition);
  }

  .back-link:hover {
    color: var(--accent-text);
  }

  h1 {
    color: var(--text);
    margin: 0.375rem 0 0.25rem;
    font-size: 1.75rem;
    font-weight: 700;
    letter-spacing: -0.01em;
  }

  .subtitle {
    color: var(--text-muted);
    font-size: 0.9375rem;
    margin: 0 0 1.5rem;
  }

  .removed-note {
    margin: 0 0 1.5rem;
    padding: 0.875rem 1rem;
    border: 1px solid var(--error);
    border-radius: var(--radius-sm);
    color: var(--text);
    line-height: 1.5;
  }

  /* Webhook config panel */
  .webhook-section {
    margin-bottom: 1.5rem;
  }

  .webhook-toggle {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--text-secondary);
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    width: 100%;
    text-align: left;
    transition: all var(--transition);
  }

  .webhook-toggle:hover {
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .chevron {
    margin-left: auto;
    display: inline-block;
    width: 0;
    height: 0;
    border-left: 4px solid transparent;
    border-right: 4px solid transparent;
    border-top: 5px solid currentColor;
    transition: transform 0.2s;
  }

  .chevron.open {
    transform: rotate(180deg);
  }

  .webhook-config {
    padding: 1rem;
    border: 1px solid var(--border);
    border-top: none;
    border-radius: 0 0 var(--radius-sm) var(--radius-sm);
  }

  .config-field {
    display: block;
    margin-bottom: 0.75rem;
  }

  .config-field span {
    display: block;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: 0.25rem;
  }

  .config-field input {
    width: 100%;
    padding: 0.5rem 0.625rem;
    font-size: 0.8125rem;
    color: var(--text);
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .config-field input:focus {
    outline: none;
    border-color: var(--accent);
  }

  .config-hint {
    font-size: 0.75rem;
    color: var(--text-muted);
    margin: 0 0 0.75rem;
  }

  .config-actions {
    display: flex;
    gap: 0.5rem;
  }

  .btn-save {
    padding: 0.375rem 1rem;
    font-size: 0.8125rem;
    font-weight: 500;
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: var(--radius-sm);
    transition: opacity var(--transition);
  }

  .btn-save:hover {
    opacity: 0.85;
  }

  .btn-remove {
    padding: 0.375rem 1rem;
    font-size: 0.8125rem;
    font-weight: 500;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    transition: all var(--transition);
  }

  .btn-remove:hover {
    border-color: var(--error);
    color: var(--error);
  }

  /* Sales overview */
  .sales-panel {
    margin-bottom: 2rem;
    padding: 1rem 1.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-card, transparent);
  }
  .sales-summary {
    display: flex;
    gap: 1.5rem;
    flex-wrap: wrap;
    padding-bottom: 0.875rem;
    margin-bottom: 0.875rem;
    border-bottom: 1px solid var(--border);
  }
  .sales-stat {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }
  .sales-stat-label {
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.1em;
  }
  .sales-stat-value {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: 1.25rem;
    font-weight: 600;
    color: var(--text);
  }
  .sales-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.8125rem;
  }
  .sales-table th,
  .sales-table td {
    padding: 0.5rem 0.625rem;
    text-align: left;
    border-bottom: 1px solid var(--border);
  }
  .sales-table th {
    color: var(--text-muted);
    font-weight: 500;
    font-size: 0.75rem;
  }
  .sales-table tr:last-child td { border-bottom: 0; }
  .sales-table .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  /* Series sections */
  .empty-state {
    text-align: center;
    padding: 3rem 1rem;
    color: var(--text-muted);
    border: 1px dashed var(--border);
    border-radius: var(--radius-md);
  }

  .series-section {
    margin-bottom: 2rem;
  }

  .series-header {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin-bottom: 0.75rem;
    flex-wrap: wrap;
  }

  .series-header h2 {
    color: var(--text);
    font-size: 1.125rem;
    font-weight: 600;
    margin: 0;
  }

  .order-count {
    color: var(--text-muted);
    font-size: 0.8125rem;
  }

  .csv-btn {
    margin-left: auto;
    padding: 0.375rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 500;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-secondary);
    transition: all var(--transition);
  }

  .csv-btn:hover {
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .csv-note {
    margin: -0.25rem 0 0.75rem;
    color: var(--text-muted);
    font-size: 0.75rem;
    line-height: 1.5;
  }

  .detail-progress {
    padding: 0 0 1rem;
    font-size: 0.8125rem;
  }

  .pager {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.75rem;
    margin-top: 0.5rem;
    font-size: 0.8125rem;
    color: var(--text-muted);
  }

  .pager button {
    padding: 0.375rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-secondary);
    transition: all var(--transition);
  }

  .pager button:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .pager button:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .bulk-send-btn {
    padding: 0.375rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 500;
    border: 1px solid var(--accent);
    border-radius: var(--radius-sm);
    color: var(--accent-text);
    transition: all var(--transition);
  }

  .bulk-send-btn:hover:not(:disabled) {
    background: var(--accent);
    color: var(--accent-ink);
  }

  .bulk-send-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  /* Table */
  .table-wrap {
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.8125rem;
  }

  th {
    text-align: left;
    padding: 0.625rem 0.75rem;
    color: var(--text-muted);
    font-weight: 500;
    font-size: 0.75rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }

  td {
    padding: 0.5rem 0.75rem;
    color: var(--text-secondary);
    border-bottom: 1px solid var(--border);
  }

  tr:last-child td {
    border-bottom: none;
  }

  tr:hover td {
    background: var(--accent-subtle);
  }

  .address {
    font-family: var(--font-mono);
    font-size: 0.75rem;
  }

  .claim-email {
    font-family: inherit;
    color: var(--accent-text);
  }

  .claim-type {
    font-family: inherit;
    color: var(--text-muted);
    font-style: italic;
  }

  /* Webhook column */
  .webhook-cell {
    white-space: nowrap;
  }

  .badge {
    display: inline-block;
    padding: 0.125rem 0.4375rem;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 600;
    border-radius: var(--radius-sm);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .via-badge {
    display: inline-block;
    padding: 0.125rem 0.4375rem;
    font-family: var(--font-mono);
    font-size: 0.625rem;
    font-weight: 600;
    border-radius: var(--radius-sm);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    border: 1px solid currentColor;
  }
  /* Stripe brand purple — acceptable as third-party branding */
  .via-badge--stripe { color: #635bff; background: rgba(99, 91, 255, 0.1); }
  .via-badge--crypto { color: var(--warning); background: color-mix(in srgb, var(--warning) 12%, transparent); }
  .via-badge--free   { color: var(--text-muted); background: color-mix(in srgb, var(--text-muted) 8%, transparent); }
  .via-badge--unknown { color: var(--text-muted); border-color: transparent; }

  .refund-badge {
    display: inline-block;
    margin-left: 0.375rem;
    padding: 0.125rem 0.4375rem;
    font-family: var(--font-mono);
    font-size: 0.625rem;
    font-weight: 600;
    border-radius: var(--radius-sm);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    border: 1px solid currentColor;
    color: var(--error);
    background: var(--error-subtle);
  }
  .refund-badge--partial { color: var(--warning); background: color-mix(in srgb, var(--warning) 12%, transparent); }

  .badge-sent {
    background: color-mix(in srgb, var(--success) 15%, transparent);
    color: var(--success);
  }

  .badge-sending {
    background: var(--accent-subtle);
    color: var(--accent-text);
  }

  .badge-failed {
    background: color-mix(in srgb, var(--error) 12%, transparent);
    color: var(--error);
    cursor: pointer;
    border: none;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 600;
    padding: 0.125rem 0.4375rem;
    border-radius: var(--radius-sm);
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .badge-failed:hover {
    background: color-mix(in srgb, var(--error) 25%, transparent);
  }

  .badge-none {
    color: var(--text-muted);
    font-weight: 400;
  }

  .wrong-email {
    display: block;
    padding: 0.125rem 0;
    font-size: 0.75rem;
    color: var(--text-muted);
    text-decoration: underline;
  }
  .btn-send {
    padding: 0.2rem 0.625rem;
    font-size: 0.75rem;
    font-weight: 500;
    border: 1px solid var(--accent);
    border-radius: var(--radius-sm);
    color: var(--accent-text);
    transition: all var(--transition);
  }

  .btn-send:hover {
    background: var(--accent);
    color: var(--accent-ink);
  }

  /* Tab bar */
  /* The line is a shadow, not a border: a tab's own underline lies over it, and
     in a row that scrolls sideways a border would leave 1px to scroll down. */
  .tab-bar {
    display: flex;
    gap: 0;
    box-shadow: inset 0 -1px 0 var(--border);
    margin-bottom: 1.5rem;
    overflow-x: auto;
  }

  .seats-loading {
    color: var(--text-muted);
  }

  .seat-cell .moved {
    display: block;
    color: var(--text-muted);
    font-size: 0.8rem;
  }

  .tab-btn {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.625rem 1rem;
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--text-muted);
    border-bottom: 2px solid transparent;
    transition: color var(--transition), border-color var(--transition);
  }
  /* The five tabs fit a phone, so none is out of sight; six scroll. */
  @media (max-width: 480px) {
    .tab-btn { padding-inline: 0.5rem; }
  }

  .tab-btn:hover {
    color: var(--text-secondary);
  }

  .tab-btn.active {
    color: var(--accent-text);
    border-bottom-color: var(--accent);
  }

  /* Status / error */
  .status {
    text-align: center;
    color: var(--text-muted);
    padding: 3rem 0;
  }

  .error {
    text-align: center;
    color: var(--error);
    padding: 3rem 0;
    white-space: pre-wrap;
    font-family: var(--font-mono);
    font-size: 0.8125rem;
    line-height: 1.6;
  }

  .warning {
    color: var(--text-muted);
    font-size: 0.8125rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    margin-bottom: 1rem;
  }

  /* Broadcast tab */
  .broadcast-section {
    max-width: 680px;
  }

  .broadcast-notice {
    font-size: 0.875rem;
    color: var(--text-muted);
    padding: 1.25rem;
    border: 1px dashed var(--border);
    border-radius: var(--radius-md);
    text-align: center;
    line-height: 1.6;
  }

  .broadcast-toolbar {
    display: flex;
    align-items: flex-end;
    gap: 0.75rem;
    margin-bottom: 1.25rem;
    flex-wrap: wrap;
  }

  .broadcast-filter {
    flex: 1;
    min-width: 180px;
  }

  .filter-label {
    display: block;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: 0.25rem;
  }

  .filter-select {
    width: 100%;
    padding: 0.5rem 0.625rem;
    font-size: 0.8125rem;
    color: var(--text);
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: border-color var(--transition);
  }

  .filter-select:focus {
    outline: none;
    border-color: var(--accent);
  }

  .btn-toggle-recipients {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--accent-text);
    background: var(--accent-subtle);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    transition: all var(--transition);
    white-space: nowrap;
  }

  .btn-toggle-recipients:hover:not(:disabled) {
    border-color: var(--accent);
  }

  .btn-toggle-recipients:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .chevron-sm {
    display: inline-block;
    width: 0;
    height: 0;
    border-left: 3px solid transparent;
    border-right: 3px solid transparent;
    border-top: 4px solid currentColor;
    transition: transform 0.2s;
  }

  .chevron-sm.open {
    transform: rotate(180deg);
  }

  .recipient-list {
    max-height: 200px;
    overflow-y: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    margin-bottom: 1.25rem;
    background: var(--bg-surface);
  }

  .recipient-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.375rem 0.75rem;
    font-size: 0.8125rem;
    border-bottom: 1px solid var(--border);
  }

  .recipient-row:last-child {
    border-bottom: none;
  }

  .recipient-email {
    color: var(--text-secondary);
  }

  .recipient-series {
    font-family: var(--font-mono);
    font-size: 0.625rem;
    color: var(--text-muted);
    padding: 0.125rem 0.4375rem;
    background: var(--accent-subtle);
    border-radius: var(--radius-sm);
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .broadcast-compose {
    margin-bottom: 0.75rem;
  }

  .broadcast-field {
    display: block;
    margin-bottom: 1rem;
  }

  /* Service notices reach people who unsubscribed, so the banner is a warning,
     not decoration — it uses the accent border the rest of the app reserves for
     things the organiser must read before acting. */
  .service-notice-banner {
    margin: 0 0 1rem;
    padding: 0.75rem 0.875rem;
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: var(--radius-sm);
  }

  .service-notice-banner p {
    margin: 0;
    font-size: 0.8125rem;
    line-height: 1.55;
    color: var(--text-muted);
  }

  .service-notice-banner strong {
    color: var(--text);
  }

  .service-notice-sub {
    margin-top: 0.5rem !important;
    opacity: 0.75;
  }

  .broadcast-field input[readonly] {
    opacity: 0.75;
    cursor: default;
  }

  .broadcast-field span em {
    font-style: normal;
    text-transform: none;
    letter-spacing: 0;
    opacity: 0.7;
  }

  .service-notice-preview {
    padding: 1rem;
  }

  .service-notice-disclosure {
    margin: 0 0 0.875rem;
    padding: 0.625rem 0.75rem;
    font-size: 0.8125rem;
    line-height: 1.55;
    color: var(--text-muted);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .service-notice-note {
    margin: 0;
    font-size: 0.9375rem;
    line-height: 1.6;
    color: var(--text);
    white-space: pre-wrap;
  }

  .service-notice-footnote {
    margin: 0.875rem 0 0;
    font-size: 0.75rem;
    color: var(--text-muted);
    opacity: 0.7;
  }

  .broadcast-field span {
    display: block;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: 0.25rem;
  }

  .broadcast-field input,
  .broadcast-field textarea {
    width: 100%;
    padding: 0.625rem 0.75rem;
    font-size: 0.875rem;
    color: var(--text);
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-family: inherit;
    resize: vertical;
    transition: border-color var(--transition);
  }

  .broadcast-field input:focus,
  .broadcast-field textarea:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-subtle);
  }

  /* Preview */
  .btn-preview-toggle {
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--accent-text);
    padding: 0;
    margin-bottom: 0.75rem;
    transition: opacity var(--transition);
  }

  .btn-preview-toggle:hover {
    opacity: 0.75;
  }

  .email-preview {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
    margin-bottom: 1.25rem;
  }

  .preview-header {
    padding: 0.75rem 1rem;
    border-bottom: 1px solid var(--border);
    background: var(--bg-surface);
  }

  .preview-meta {
    font-size: 0.75rem;
    color: var(--text-secondary);
    line-height: 1.6;
  }

  .preview-label {
    display: inline-block;
    width: 4rem;
    font-weight: 500;
    color: var(--text-muted);
  }

  .preview-body {
    padding: 0;
    background: var(--bg-elevated);
    border-radius: 0 0 var(--radius-md) var(--radius-md);
  }

  .preview-body :global(*) {
    max-width: 100%;
  }

  /* Feedback */
  .broadcast-error {
    font-size: 0.8125rem;
    color: var(--error);
    margin: 0 0 1rem;
  }

  .broadcast-actions {
    display: flex;
    align-items: center;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .btn-broadcast {
    padding: 0.625rem 1.5rem;
    font-size: 0.875rem;
    font-weight: 600;
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: var(--radius-sm);
    transition: all var(--transition);
  }

  .btn-broadcast:hover:not(:disabled) {
    background: var(--accent-hover);
  }

  .btn-broadcast:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .broadcast-rate-hint {
    font-size: 0.75rem;
    color: var(--text-muted);
  }
</style>
