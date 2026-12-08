<!--
  KeepCard - one private ticket receipt on the Keep page (spec-receipt-note 5.2).

  Every network step is a button press: "Show my receipt" fetches and checks the box,
  "Save to your WoCo account" signs in, saves, reads back and THEN erases our copy,
  "Delete our copy" erases it again for a receipt already saved. Rendering reads only
  what the device already holds; on mount a box the device keeps is checked again,
  locally, so a page that reloaded mid-save (a sign-in redirect) offers Save at once.

  Wording (spec 13a item 6): these are the ORDER'S KEYS, never "valid" - whether the
  tickets still stand is the verifier's question, against the chain. No "never" claims.
-->
<script lang="ts">
  import { onMount } from "svelte";
  import type { CheckedReceipt } from "@woco/shared/holding/open";
  import type { EraseResult } from "../../api/holdings.js";
  import type { DeviceReceipt } from "../../holding/device-store.js";
  import type { ShowResult } from "../../holding/keep-flow.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { DOORS_UNREAD_MESSAGE } from "../../auth/organiser-account.js";
  import { navigate } from "../../router/router.svelte.js";

  let { receipt, fromLink = false, onchange }: { receipt: DeviceReceipt; fromLink?: boolean; onchange?: () => void } = $props();

  // svelte-ignore state_referenced_locally
  let kept = $state<DeviceReceipt>(receipt);
  let checked = $state<CheckedReceipt[] | null>(null);
  let busy = $state<"show" | "save" | "erase" | null>(null);
  let problem = $state<string | null>(null);
  let eraseNote = $state<EraseResult | null>(null);
  let unconfirmed = $state(false);

  const tickets = $derived(kept.box ? kept.box.receipts.map((e) => e.edition).sort((a, b) => a - b) : []);
  const savedHere = $derived(!!kept.savedTo && kept.savedTo === auth.parent?.toLowerCase());
  const eventId = $derived(kept.box?.receipts[0]?.wocoEventId ?? null);
  // An email door's keys come from a signature: receipts are saved only in an account every way into which holds its
  // keys (`auth.doors`, 5b4b-3). "checking" is not a refusal: Save waits for the answer.
  const passkeyOnly = $derived(auth.isConnected && auth.doors === "no");

  function short(addr: string): string {
    return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
  }

  const GONE_FROM_DEVICE =
    "This receipt is no longer kept on this device. Open Keep my receipt in your ticket email again.";
  const SAVE_FAILED =
    "Couldn't save your receipt just now - try again in a moment. Nothing is lost: our copy stays until your account's copy is confirmed.";
  const NOT_READY = "Your account isn't ready on this device yet - try again.";
  const SAVE_REFUSED = "This receipt didn't check out, so it can't be saved. Open the link in your ticket email again.";
  // Never "on this device": every device copy goes at sign-out (device-store.ts).
  // A sign-in with no box key (email): the account keeps receipts once it signs in with passkeys only - adding one is
  // not enough while email sign-in stays on (5b4b-3 PR 2).
  const PASSKEY_ONLY_WORDS =
    "Your receipt is in your ticket email - keep that email. Your account can keep it too once it signs in with passkeys only.";
  // A passkey sign-in on an account where another way in does not hold its keys yet (5b4b-3): nothing to create.
  const DOORS_NOT_READY =
    "Your receipt is in your ticket email - keep that email. Your account can keep it too once every way into it holds its keys - Your passkeys shows which one doesn't yet.";
  const PASSKEY_ONLY = $derived(auth.holdsBoxSeed ? DOORS_NOT_READY : PASSKEY_ONLY_WORDS);

  /** LOCAL ONLY: a box this device keeps, checked again - never a fetch. */
  async function recheck() {
    if (!kept.box) return;
    try {
      const [flow, device] = await Promise.all([
        import("../../holding/keep-flow.js"),
        import("../../holding/device-store.js"),
      ]);
      const got = await flow.recheckDeviceBox(kept.pickupId, { device });
      if (got && !checked) {
        kept = got.receipt;
        checked = got.receipts;
      }
    } catch {
      /* the Show button stays */
    }
  }

  onMount(() => {
    void recheck();
  });

  /**
   * Only messages written for people reach the screen: the account's own sign-in and key
   * messages, and a save that stopped for a reason it explains (`HoldingSaveError`).
   * Anything else ("Failed to fetch", a refused box) shows `fallback`.
   */
  function sayable(e: unknown, fallback: string, HoldingSaveError?: new (...a: never[]) => Error): string {
    if (HoldingSaveError && e instanceof HoldingSaveError) return e.message.charAt(0).toUpperCase() + e.message.slice(1);
    return fallback;
  }

  const SHOW_PROBLEM: Record<Exclude<ShowResult["kind"], "shown">, string> = {
    "not-found":
      "We couldn't find this receipt. If you already saved it to a WoCo account, it's there. Otherwise try again later - this device keeps your link.",
    later: "Couldn't load your receipt just now. Try again in a minute - this device keeps your link.",
    refused: "This receipt didn't check out, so it isn't shown or kept.",
    "unknown-ledger": "This receipt names a ticket system this app doesn't recognise, so it isn't shown.",
    "not-on-device": GONE_FROM_DEVICE,
  };

  const ERASE_NOTE: Record<EraseResult, string> = {
    erased: "Our copy is deleted.",
    gone: "There was no copy of ours left to delete.",
    busy: "Our copy is still being stored, so it can't be deleted yet - try again in a minute.",
    refused: "We couldn't delete our copy: this device's clock looks wrong. Set the correct time, then try again.",
    later: "We couldn't delete our copy just now - try again later. Your receipt is safe in your account either way.",
  };

  async function refreshKept() {
    try {
      const got = await (await import("../../holding/device-store.js")).readDeviceReceipt(kept.pickupId);
      if (got) kept = got;
    } catch {
      /* keep what is shown */
    }
    onchange?.();
  }

  /** The event's public name, for display: from the cache, else one read of its public page. */
  async function loadTitle(rHex: string, id: string) {
    try {
      const [{ cacheGet, cacheKey }, device] = await Promise.all([
        import("../../cache/cache.js"),
        import("../../holding/device-store.js"),
      ]);
      let title = cacheGet<{ title?: string }>(cacheKey.event(id))?.title;
      if (!title) title = (await (await import("../../api/events.js")).getEvent(id))?.title;
      const got = title ? await device.rememberDeviceTitle(rHex, title) : null;
      if (got) kept = got;
    } catch {
      /* the receipt stands without its event's name */
    }
  }

  async function show() {
    busy = "show";
    problem = null;
    try {
      const flow = await import("../../holding/keep-flow.js");
      const got = await flow.showReceipt(kept.pickupId, await flow.liveKeepFlowDeps());
      if (got.kind === "shown") {
        kept = got.receipt;
        checked = got.receipts;
        const first = got.receipt.box?.receipts[0];
        if (first && !got.receipt.title) void loadTitle(got.receipt.r, first.wocoEventId);
      } else {
        problem = SHOW_PROBLEM[got.kind];
      }
    } catch {
      problem = "Couldn't load your receipt just now - try again. This device keeps your link.";
    } finally {
      busy = null;
      onchange?.();
    }
  }

  async function save() {
    problem = null;
    eraseNote = null;
    unconfirmed = false;
    if (!auth.isConnected && !(await loginRequest.request({ context: "receipt" }))) return;
    // A no is not an error: the status line says where the receipt is (`passkeyOnly`). An unread answer leaves the
    // state where it was, so anything but "no" is said as unread (Fable PR 1 sign-off change 2).
    if (!(await auth.confirmDoors())) {
      if (auth.doors !== "no") problem = DOORS_UNREAD_MESSAGE;
      return;
    }
    busy = "save";
    let orderSecretKey: Uint8Array | null = null;
    try {
      let secrets: { current: string } | null;
      try {
        if (!(await auth.ensureAccountSetup({ identity: true }))) {
          problem = NOT_READY;
          return;
        }
        // The CURRENT generation, confirmed (a passkey account's keys checked against the chain).
        secrets = await auth.getAccountSecrets({ toSeal: true });
      } catch (e) {
        // Only the account's key messages are written to be shown: a cancelled passkey
        // prompt or a network fault throws the browser's own words. The same fault can
        // fail this import too: then the fallback, never no message at all.
        problem = NOT_READY;
        try {
          const { keysVerdictMessage } = await import("../../keyring/account-keys.js");
          const written = [...(["behind", "keyless", "foreign", "unknown", "passkeys-only"] as const).map(keysVerdictMessage), DOORS_UNREAD_MESSAGE];
          if (e instanceof Error && written.includes(e.message)) problem = e.message;
        } catch {
          /* NOT_READY stands */
        }
        return;
      }
      const account = auth.parent?.toLowerCase();
      // The account's doors read again after the waits (a sign-in may have changed), as `orderSealKeyFor` does.
      if (!secrets || !account || !(await auth.confirmDoors())) {
        problem = "Your account's keys aren't on this device - sign in again and retry.";
        return;
      }
      const [copy, flow, pause] = await Promise.all([
        import("../../holding/account-copy.js"),
        import("../../holding/keep-flow.js"),
        import("../../holding/upgrade-pause.js"),
      ]);
      // Saved under the email account's keys now, it would miss the upgrade's carry.
      if (pause.receiptSavesPaused(account, auth.kind)) {
        problem = pause.RECEIPT_SAVES_PAUSED_MESSAGE;
        return;
      }
      try {
        const keys = await copy.holdingGenKeysOf(secrets.current);
        orderSecretKey = keys.orderSecretKey;
        const out = await flow.saveToAccount(kept.pickupId, keys, account, await flow.liveKeepFlowDeps());
        if (out.kind === "saved") eraseNote = out.erase;
        else if (out.kind === "unconfirmed") unconfirmed = true;
        else if (out.kind === "not-on-device") problem = GONE_FROM_DEVICE;
        else problem = "Show your receipt first, then save it.";
      } catch (e) {
        // A box that no longer checks: trying again cannot help (rare - it was checked at Show).
        const { HoldingBoxRefusedError } = await import("@woco/shared/holding/open");
        problem = e instanceof HoldingBoxRefusedError ? SAVE_REFUSED : sayable(e, SAVE_FAILED, copy.HoldingSaveError);
      }
    } finally {
      orderSecretKey?.fill(0);
      busy = null;
      await refreshKept();
    }
  }

  async function eraseAgain() {
    busy = "erase";
    problem = null;
    try {
      const account = auth.parent?.toLowerCase();
      if (!account) return;
      const flow = await import("../../holding/keep-flow.js");
      const got = await flow.finishErase(kept.pickupId, account, await flow.liveKeepFlowDeps());
      if (got === "not-on-device") problem = GONE_FROM_DEVICE;
      else if (got !== "not-saved") eraseNote = got;
    } catch {
      problem = "Couldn't delete our copy just now - try again later. Your receipt is safe in your account either way.";
    } finally {
      busy = null;
      await refreshKept();
    }
  }
</script>

<article class="card" class:card--link={fromLink}>
  <header class="top">
    <span class="kicker">{fromLink ? "From your ticket email" : "On this device"}</span>
    <h2 class="name">{kept.title ?? (kept.box ? "Your tickets" : "Your private receipt")}</h2>
    {#if tickets.length > 0}
      <p class="meta">{tickets.length === 1 ? `Ticket ${tickets[0]}` : `Tickets ${tickets.join(", ")}`}</p>
    {/if}
  </header>

  {#if checked}
    <div class="keys">
      <p class="keys-title">Your order's keys</p>
      <p class="keys-note">Each ticket has its own key. Only your link opens them.</p>
      <ul class="keys-list">
        {#each checked as c (c.receipt.slot)}
          <li><span>Ticket {c.receipt.edition}</span><code>{short(c.receipt.holder)}</code></li>
        {/each}
      </ul>
    </div>
  {:else if !kept.box}
    <p class="body">Nothing has been loaded yet. Press the button to open your receipt.</p>
  {/if}

  {#if kept.savedTo}
    <p class="status status--ok">
      {savedHere ? "Saved in your WoCo account." : "Saved in a WoCo account."}
      {#if kept.serverErased}Our copy is deleted.{/if}
    </p>
  {/if}
  {#if unconfirmed}
    <p class="status">
      Sent to your account, but not confirmed yet. Try again in a moment - we keep our copy until it's confirmed.
    </p>
  {/if}
  {#if eraseNote && !(kept.serverErased && (eraseNote === "erased" || eraseNote === "gone"))}
    <p class="status">{ERASE_NOTE[eraseNote]}</p>
  {/if}
  {#if checked && !savedHere && passkeyOnly && !problem}
    <p class="status">{PASSKEY_ONLY}</p>
  {/if}
  {#if problem}
    <p class="problem" role="alert">{problem}</p>
  {/if}

  <div class="actions">
    {#if !checked}
      <button class="btn btn--ghost" disabled={busy !== null} onclick={show}>
        {busy === "show" ? "Opening…" : "Show my receipt"}
      </button>
    {/if}
    {#if checked && !savedHere && !passkeyOnly}
      <button class="btn btn--primary" disabled={busy !== null} onclick={save}>
        {busy === "save" ? "Saving…" : "Save to your WoCo account"}
      </button>
    {/if}
    {#if savedHere && !kept.serverErased}
      <button class="btn btn--ghost" disabled={busy !== null} onclick={eraseAgain}>
        {busy === "erase" ? "Deleting…" : "Delete our copy"}
      </button>
    {/if}
    {#if eventId}
      <button class="btn btn--text" onclick={() => navigate(`/event/${eventId}`)}>See the event</button>
    {/if}
  </div>
</article>

<style>
  .card {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 14px);
    padding: 1.25rem 1.125rem;
  }
  .card--link {
    border-color: var(--border-focus);
  }
  .top {
    margin-bottom: 0.75rem;
  }
  .kicker {
    font-size: 0.6875rem;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .name {
    font-size: 1.125rem;
    font-weight: 600;
    color: var(--text);
    margin: 0.25rem 0 0.125rem;
  }
  .meta,
  .body,
  .keys-note {
    font-size: 0.875rem;
    color: var(--text-secondary);
    line-height: 1.5;
    margin: 0;
  }
  .keys {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.75rem 0.875rem;
    margin: 0.5rem 0 0.75rem;
  }
  .keys-title {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
    margin: 0 0 0.125rem;
  }
  .keys-list {
    list-style: none;
    margin: 0.5rem 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .keys-list li {
    display: flex;
    justify-content: space-between;
    gap: 0.75rem;
    font-size: 0.8125rem;
    color: var(--text-secondary);
  }
  .keys-list code {
    font-family: ui-monospace, "SF Mono", "Cascadia Code", monospace;
    color: var(--text);
  }
  .status {
    font-size: 0.875rem;
    color: var(--text-secondary);
    line-height: 1.5;
    margin: 0.5rem 0 0;
  }
  .status--ok {
    color: var(--success);
  }
  .problem {
    font-size: 0.875rem;
    color: var(--text);
    background: var(--error-subtle);
    border: 1px solid color-mix(in srgb, var(--error) 35%, transparent);
    border-radius: var(--radius-md);
    padding: 0.625rem 0.875rem;
    line-height: 1.5;
    margin: 0.5rem 0 0;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.875rem;
  }
</style>
