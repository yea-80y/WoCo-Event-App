<script lang="ts">
  /**
   * "Door" tab — sets up the scanner for an event and shows live check-in
   * counts. The pass secret is worked out CLIENT-SIDE from the account's current
   * keys and the pass's id (#186) - never stored, so this device keeps only the
   * pass token; the roster is encrypted under a key derived from it and uploaded as
   * ciphertext only, and the secret travels solely in the door-pass URL fragment.
   * Making a pass also registers its door entries key, with proof that this device
   * holds the account's order key (a session alone cannot), so each later sale's
   * email and card name reach the door phones sealed.
   * Regenerating the pass rotates the server jti and revokes every previously
   * provisioned device, and so does a change of the account's keys.
   *
   * The organiser picks a door mode per pass (#641): one scanner, which works
   * with no signal because no other phone can use the pass, or several, where
   * every scan is confirmed with WoCo first so no ticket gets in twice.
   */
  import { onMount } from "svelte";
  import QRCode from "qrcode";
  import { buildDoorPassUrl, type DoorMode, type RosterEntry } from "@woco/shared";
  import type { EventFeed, OrderEntry } from "@woco/shared";
  import { issueDoorPass, pushCheckinRoster, getCheckinStatus, requestDoorPassChallenge, type CheckinStatus } from "../../api/checkin.js";
  import { issueDoorPassWithProof } from "./door-pass-issue.js";
  import { buildRosterEntries } from "./door-roster.js";
  import StopResale from "./StopResale.svelte";
  import { shortfall, type ListGate } from "./list-completeness.js";
  import { DOOR_PASS_FORMAT, parseStoredDoorPass, storedPassStale, type StoredDoorPass } from "./door-pass-stored.js";
  import { encryptRoster } from "../../scanner/roster-crypto.js";
  import { doorPassSecretB64url } from "../../scanner/door-pass-key.js";
  import { auth } from "../../auth/auth-store.svelte.js";

  interface DecryptedOrder {
    fields?: Record<string, string>;
    seriesId?: string;
    claimerEmail?: string;
    claimerAddress?: string;
  }

  interface Props {
    eventId: string;
    event: EventFeed;
    orders: OrderEntry[];
    decryptedOrders: Map<number, DecryptedOrder>;
    decrypting: boolean;
    /** Whether every attendee's details are in (list-completeness.ts). */
    rosterGate: ListGate;
    onEnsureDecrypted: () => Promise<void>;
  }

  let { eventId, event, orders, decryptedOrders, decrypting, rosterGate, onEnsureDecrypted }: Props = $props();

  const SCANNER_ORIGIN =
    import.meta.env.VITE_SCANNER_URL ||
    (import.meta.env.DEV ? "http://localhost:5175" : "https://scan.woco.eth.limo");

  let stored = $state<StoredDoorPass | null>(null);
  // The full pass link (token + key), in memory only - shown once the account's keys are open.
  let passUrl = $state<string | null>(null);
  // Why the stored pass no longer works (older keys, or made before P); null while it does.
  let passStale = $state<string | null>(null);
  let qrDataUrl = $state<string | null>(null);
  let working = $state(false);
  let workError = $state<string | null>(null);
  let copied = $state(false);
  let confirmRegen = $state(false);
  let confirmSwitch = $state(false);
  // Some attendees' details are missing: the next tap goes ahead without their names.
  let confirmGaps = $state(false);
  let mode = $state<DoorMode>("single");
  let status = $state<CheckinStatus | null>(null);

  const storageKey = $derived(`woco:doorpass:${eventId}`);
  const hasEncrypted = $derived(orders.some((o) => !!o.encryptedOrder));
  const needsDecrypt = $derived(hasEncrypted && decryptedOrders.size === 0);

  onMount(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      // A pass stored with its key in clear (before #186) is dropped: make a new one.
      stored = parseStoredDoorPass(raw);
      if (!stored && raw) localStorage.removeItem(storageKey);
    } catch {
      stored = null;
    }
    if (stored && stored.exp * 1000 < Date.now()) stored = null;
    if (stored) void showPass();

    void refreshStatus();
    const timer = setInterval(() => void refreshStatus(), 15_000);
    return () => clearInterval(timer);
  });

  $effect(() => {
    if (!passUrl) {
      qrDataUrl = null;
      return;
    }
    QRCode.toDataURL(passUrl, { margin: 1, width: 480, color: { dark: "#0B0B09", light: "#F2EBE0" } })
      .then((url: string) => (qrDataUrl = url))
      .catch(() => (qrDataUrl = null));
  });

  async function refreshStatus(): Promise<void> {
    try {
      status = await getCheckinStatus(eventId);
    } catch {
      // Not fatal — counts just don't show.
    }
  }

  /**
   * The door list goes out complete, or after the organiser has seen how many names
   * it lacks. Scanning never depends on it (a ticket verifies on chain), so a gap
   * loses name lookup at the door, not entry - but a list that silently misses
   * people reads as "not on the list". Call after the orders are opened.
   */
  function rosterReady(): boolean {
    if (rosterGate.kind === "loading") {
      workError = `Attendee details are still loading (${rosterGate.done} of ${rosterGate.total}). Try again once they have all arrived.`;
      return false;
    }
    if (rosterGate.kind === "gaps" && !confirmGaps) {
      confirmGaps = true;
      return false;
    }
    return true;
  }

  /** Name, email and ticket only (door-roster.ts): the other order answers never reach the door. */
  function doorRoster(): RosterEntry[] {
    return buildRosterEntries(orders, decryptedOrders, new Map(event.series.map((s) => [s.seriesId, s.name])));
  }


  /** The account's current keys, for sealing: asks for the passkey if they're locked. */
  async function currentKeys(): Promise<{ current: string; gen: number }> {
    const keys = await auth.getAccountSecrets({ toSeal: true });
    if (!keys) throw new Error("Confirm it's you, then try again.");
    return keys;
  }

  /**
   * Show the stored pass: its link needs the account's keys. With `ask` the passkey is
   * asked for; without, only keys already open are used (never a prompt on page open).
   */
  async function showPass(ask = false): Promise<void> {
    if (!stored) return;
    try {
      if (ask) await auth.ensureOrganiserUnlock();
      const keys = await auth.getAccountSecrets();
      if (!keys) return;
      const stale = storedPassStale(stored, keys.gen);
      if (stale) {
        passStale = stale;
        passUrl = null;
        return;
      }
      passUrl = buildDoorPassUrl(SCANNER_ORIGIN, stored.token, doorPassSecretB64url(keys.current, eventId, stored.token));
    } catch (err) {
      if (ask) workError = err instanceof Error ? err.message : "Couldn't open the door pass";
    }
  }

  /** First-time setup AND regenerate: new pass + its secret (old devices die). Challenge,
   *  then the pass with its door entries key and the order-key proof, then the roster
   *  encrypted under the pass secret. */
  async function generatePass(passMode: DoorMode): Promise<void> {
    working = true;
    workError = null;
    confirmRegen = false;
    confirmSwitch = false;
    try {
      await auth.ensureOrganiserUnlock();
      if (needsDecrypt) await onEnsureDecrypted();
      if (!rosterReady()) return;
      const keys = await currentKeys();
      const parent = auth.parent?.toLowerCase();
      if (!parent) throw new Error("Sign in again, then try again.");

      const issued = await issueDoorPassWithProof(
        { eventId, parent, mode: passMode, secrets: keys },
        { challenge: requestDoorPassChallenge, issue: issueDoorPass },
      );
      const passSecret = doorPassSecretB64url(keys.current, eventId, issued.token);
      const roster = await encryptRoster(doorRoster(), passSecret);
      await pushCheckinRoster(eventId, roster);

      confirmGaps = false;
      stored = { v: DOOR_PASS_FORMAT, token: issued.token, exp: issued.exp, mode: issued.mode, gen: keys.gen, rosterPushedAt: new Date().toISOString() };
      passUrl = buildDoorPassUrl(SCANNER_ORIGIN, issued.token, passSecret);
      passStale = null;
      localStorage.setItem(storageKey, JSON.stringify(stored));
    } catch (err) {
      workError = err instanceof Error ? err.message : "Setup failed";
    } finally {
      working = false;
    }
  }

  /** Re-push the roster under the EXISTING key so provisioned devices keep working. */
  async function refreshRoster(): Promise<void> {
    if (!stored) return;
    working = true;
    workError = null;
    try {
      await auth.ensureOrganiserUnlock();
      if (needsDecrypt) await onEnsureDecrypted();
      if (!rosterReady()) return;
      const keys = await currentKeys();
      const stale = storedPassStale(stored, keys.gen);
      if (stale) {
        passStale = stale;
        passUrl = null;
        throw new Error(stale);
      }
      const roster = await encryptRoster(doorRoster(), doorPassSecretB64url(keys.current, eventId, stored.token));
      await pushCheckinRoster(eventId, roster);
      confirmGaps = false;
      stored = { ...stored, rosterPushedAt: new Date().toISOString() };
      localStorage.setItem(storageKey, JSON.stringify(stored));
    } catch (err) {
      workError = err instanceof Error ? err.message : "Roster refresh failed";
    } finally {
      working = false;
    }
  }

  async function copyLink(): Promise<void> {
    if (!passUrl) return;
    try {
      await navigator.clipboard.writeText(passUrl);
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch {
      workError = "Could not copy — long-press the link to copy manually";
    }
  }

  function regenTap(): void {
    if (!confirmRegen) {
      confirmRegen = true;
      setTimeout(() => (confirmRegen = false), 4000);
      return;
    }
    void generatePass(stored?.mode ?? "several");
  }

  function switchTap(): void {
    if (!confirmSwitch) {
      confirmSwitch = true;
      setTimeout(() => (confirmSwitch = false), 4000);
      return;
    }
    void generatePass(stored?.mode === "single" ? "several" : "single");
  }

  function formatTime(iso: string): string {
    try {
      return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch {
      return iso;
    }
  }
</script>

{#snippet rosterNotice()}
  {#if rosterGate.kind === "loading"}
    <p class="hint">Loading attendee details ({rosterGate.done} of {rosterGate.total}) - the door list waits for them.</p>
  {:else if confirmGaps && rosterGate.kind === "gaps"}
    <p class="hint caution">
      Names for {shortfall(rosterGate)} tickets aren't in this list ({rosterGate.why}). Their tickets still scan at the
      door - only their names won't show.
    </p>
  {/if}
{/snippet}

<div class="checkin-panel">
  {#if status && status.checkedIn > 0}
    <div class="live-counts">
      <div class="count-main">
        <span class="count-num">{status.checkedIn}</span>
        <span class="count-label">checked in{status.lastCheckinAt ? ` · last ${formatTime(status.lastCheckinAt)}` : ""}</span>
      </div>
      {#each event.series as s (s.seriesId)}
        {#if status.bySeries[s.seriesId]}
          <span class="count-series">{s.name}: {status.bySeries[s.seriesId]}</span>
        {/if}
      {/each}
    </div>
  {/if}

  {#if !stored}
    <div class="setup-card">
      <h3>Door scanner</h3>
      <p>
        Generate a <strong>door pass</strong> to turn any phone into a ticket scanner for this event -
        no login needed on the door device. The pass loads what the scanner needs to check people in:
        each attendee's name, email and ticket. For each new sale, WoCo adds the buyer's email and the
        name on their card, sealed so only your door phones can read them. Scanners delete the list
        automatically after the event.
      </p>
      <fieldset class="modes">
        <legend>How many phones on the door?</legend>
        <label class="mode" class:chosen={mode === "single"}>
          <input type="radio" name="door-mode" value="single" bind:group={mode} />
          <span class="mode-name">One scanner</span>
          <span class="mode-desc">Works with no signal. Only the first phone that opens the pass can use it.</span>
        </label>
        <label class="mode" class:chosen={mode === "several"}>
          <input type="radio" name="door-mode" value="several" bind:group={mode} />
          <span class="mode-name">Several scanners</span>
          <span class="mode-desc">For busy doors. Every phone needs signal: each scan is confirmed with WoCo first, so no ticket gets in twice.</span>
        </label>
      </fieldset>
      {#if needsDecrypt}
        <p class="hint">Your order data will be decrypted first — this may ask for your signature.</p>
      {/if}
      {@render rosterNotice()}
      <button class="primary" onclick={() => void generatePass(mode)} disabled={working || decrypting || rosterGate.kind === "loading"}>
        {working ? "Setting up…" : confirmGaps && rosterGate.kind === "gaps" ? "Tap again - generate without them" : "Generate door pass"}
      </button>
    </div>
  {:else}
    <div class="pass-card">
      <h3>Door pass</h3>
      {#if stored.mode === "single"}
        <p class="mode-line"><strong>One scanner</strong> - works with no signal. The first phone to open this pass is the only one that can use it.</p>
      {:else}
        <p class="mode-line"><strong>Several scanners</strong> - every phone needs signal, and each ticket is let in once across all of them.</p>
      {/if}
      <p class="hint">
        On the door {stored.mode === "single" ? "phone" : "phones"}, open <strong>{SCANNER_ORIGIN.replace(/^https?:\/\//, "")}</strong> and scan
        this QR (or open the link). Anyone with this pass can check people in and see your attendee
        list - share it only with your door team.
      </p>
      {#if passStale}
        <p class="error">{passStale}</p>
      {:else if qrDataUrl}
        <img class="pass-qr" src={qrDataUrl} alt="Door pass QR" />
      {:else if !passUrl}
        <button onclick={() => void showPass(true)} disabled={working}>Show door pass</button>
      {/if}
      {@render rosterNotice()}
      <div class="pass-actions">
        {#if passUrl}
          <button onclick={() => void copyLink()}>{copied ? "Copied ✓" : "Copy pass link"}</button>
        {/if}
        {#if !passStale}
          <button onclick={() => void refreshRoster()} disabled={working || decrypting || rosterGate.kind === "loading"}>
            {working ? "Working…" : confirmGaps && rosterGate.kind === "gaps" ? "Tap again - re-push without them" : "Re-push attendee list"}
          </button>
        {/if}
        <button onclick={switchTap} disabled={working}>
          {confirmSwitch
            ? "Tap again - this makes a new pass and locks out every scanner"
            : stored.mode === "single" ? "Switch to several scanners" : "Switch to one scanner"}
        </button>
        <button class="danger" onclick={regenTap} disabled={working}>
          {confirmRegen
            ? stored.mode === "single" ? "Tap again - the old phone stops once it has signal" : "Tap again - this locks out every scanner"
            : stored.mode === "single" ? "Regenerate (move to another phone)" : "Regenerate (revoke all devices)"}
        </button>
      </div>
      {#if stored.mode === "single"}
        <p class="hint caution">
          Before you regenerate or switch, open the scanner on the old phone with signal and wait until it
          shows nothing unsynced. A phone that is offline when you do it keeps checking people in until it
          next gets signal - and the new pass does not know who it let in.
        </p>
      {/if}
      {#if stored.rosterPushedAt}
        <p class="meta">Attendee list pushed {new Date(stored.rosterPushedAt).toLocaleString()}</p>
      {/if}
      <p class="meta">Pass valid until {new Date(stored.exp * 1000).toLocaleString()}</p>
    </div>
  {/if}

  {#if workError}
    <p class="error">{workError}</p>
  {/if}

  {#if status?.resale}
    <StopResale {eventId} {event} state={status.resale} onstopped={() => { if (status?.resale) status = { ...status, resale: { ...status.resale, stopped: true } }; void refreshStatus(); }} />
  {/if}
</div>

<style>
  .checkin-panel {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    max-width: 560px;
  }
  .live-counts {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.5rem 1rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 1rem 1.25rem;
  }
  .count-main {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
  }
  .count-num {
    font-family: var(--font-mono);
    font-size: 2rem;
    font-weight: 700;
    color: var(--accent);
  }
  .count-label {
    color: var(--text-secondary);
    font-size: 0.875rem;
  }
  .count-series {
    font-family: var(--font-mono);
    font-size: 0.8125rem;
    color: var(--text-muted);
  }
  .setup-card,
  .pass-card {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 1.25rem;
  }
  h3 {
    margin: 0 0 0.5rem;
  }
  p {
    color: var(--text-secondary);
    font-size: 0.9375rem;
    line-height: 1.5;
    margin: 0 0 0.75rem;
  }
  .hint {
    font-size: 0.85rem;
    color: var(--text-muted);
  }
  .modes {
    border: none;
    margin: 0 0 1rem;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .modes legend {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
    margin-bottom: 0.5rem;
  }
  .mode {
    display: grid;
    grid-template-columns: auto 1fr;
    column-gap: 0.6rem;
    row-gap: 0.15rem;
    align-items: center;
    padding: 0.75rem 0.85rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    cursor: pointer;
  }
  .mode.chosen {
    border-color: var(--accent);
    background: var(--accent-subtle);
  }
  .mode input {
    accent-color: var(--accent);
    margin: 0;
  }
  .mode-name {
    font-weight: 600;
    color: var(--text);
  }
  .mode-desc {
    grid-column: 2;
    font-size: 0.85rem;
    color: var(--text-secondary);
    line-height: 1.45;
  }
  .caution {
    margin: 0.75rem 0 0;
    color: var(--warning);
  }
  .mode-line {
    font-size: 0.875rem;
  }
  .pass-qr {
    display: block;
    width: 100%;
    max-width: 300px;
    margin: 0.5rem auto 1rem;
    border-radius: var(--radius-md);
  }
  .pass-actions {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  button {
    background: var(--bg-elevated);
    border: 1px solid var(--border-hover);
    border-radius: var(--radius-md);
    color: var(--text);
    font-weight: 600;
    font-size: 0.9375rem;
    padding: 0.65rem 1rem;
    transition: background var(--transition);
  }
  button:hover:not(:disabled) {
    background: var(--bg-surface-hover);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  button.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-ink);
  }
  button.primary:hover:not(:disabled) {
    background: var(--accent-hover);
  }
  button.danger {
    color: var(--error);
    border-color: var(--error-subtle);
  }
  .meta {
    margin: 0.75rem 0 0;
    font-size: 0.78rem;
    color: var(--text-dim);
  }
  .error {
    color: var(--error);
    font-size: 0.875rem;
  }
</style>
