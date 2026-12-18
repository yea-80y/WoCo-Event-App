<script lang="ts">
  /**
   * An email or Google account's two ways to organise (#746): upgrade THIS account to
   * a passkey in place, or make a separate passkey account. The upgrade keeps the
   * account's address - its tickets, names, profile, likes and follows - and ends its
   * email sign-in. A half-done upgrade on this device is finished or undone here.
   *
   * Under Safe it is the one press (5b4b-3 PR 3b): a passkey added, this device switched to it, then email sign-in
   * turned off from it. No marker and no Undo: every stop leaves an account both sign-ins open, said as such.
   */
  import { untrack } from "svelte";
  import { ACCOUNT_STACK } from "@woco/shared/account/stack";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { navigate } from "../../router/router.svelte.js";
  import { PASSKEY_ONLY_RECOVERY_NOTE } from "../../auth/organiser-account.js";
  import { isPasskeySupported } from "../../auth/passkey-account.js";
  import { localMarkerStore, planUpgrade, type UpgradeOffer } from "../../auth/upgrade-to-passkey.js";
  import { backupsRemovable, hostsSomething } from "../../auth/upgrade-to-passkey-live.js";
  import { ONE_PRESS_CONFIRM_LINES, ONE_PRESS_DEVICE_RULE } from "../../auth/one-press.js";

  const safe = ACCOUNT_STACK === "safe";

  let { onSeparate, separateBusy }: { onSeparate: () => void; separateBusy: boolean } = $props();

  let offer = $state<UpgradeOffer | null>(null);
  let pending = $state(false);
  let confirming = $state(false);
  let running = $state(false);
  let progress = $state<string | null>(null);
  let error = $state<string | null>(null);

  function readPending(): boolean {
    if (safe) return false;
    const parent = auth.parent;
    const marker = parent ? localMarkerStore.read(parent) : null;
    return !!marker && marker.stage === "prepared" && marker.emailKey === auth.seedAddress?.toLowerCase();
  }

  async function load(): Promise<void> {
    offer = null;
    error = null;
    pending = readPending();
    if (pending) return;
    const parent = auth.parent;
    if (!parent) return;
    if (safe) {
      offer = await auth.onePressOffer();
      return;
    }
    const [hosts, removable] = await Promise.all([
      hostsSomething(parent).catch(() => "unknown" as const),
      backupsRemovable(parent).catch(() => "unknown" as const),
    ]);
    offer = planUpgrade({
      authKind: auth.kind,
      hostsSomething: hosts,
      backupsRemovable: removable,
      passkeySupported: isPasskeySupported(),
    });
  }

  // Once per account: the upgrade itself changes the signer under this screen.
  $effect(() => {
    if (auth.parent) untrack(() => void load());
  });

  async function upgrade(): Promise<void> {
    running = true;
    error = null;
    try {
      await auth.upgradeToPasskey({ onProgress: (msg) => (progress = msg) });
      navigate("/creator");
    } catch (e) {
      const said = e instanceof Error ? e.message : "The upgrade didn't go through - try again.";
      error = said;
      pending = readPending();
      confirming = false;
      // Under Safe a stop may leave a passkey on the account (or this device on it): the card reads the account again.
      // load() clears `error`, so the stop's words go back after it (Fable 3b sign-off R1).
      if (safe) {
        await load().catch(() => {});
        error = said;
      }
    } finally {
      running = false;
      progress = null;
    }
  }

  async function undo(): Promise<void> {
    running = true;
    error = null;
    try {
      await auth.cancelPasskeyUpgrade();
      await load();
    } catch (e) {
      error = e instanceof Error ? e.message : "Couldn't undo it just now - try again.";
    } finally {
      running = false;
    }
  }
</script>

{#if running && progress}
  <p class="progress" aria-live="polite">{progress}</p>
{/if}
{#if error}<p class="error" role="alert">{error}</p>{/if}

{#if pending}
  <div class="choice card">
    <h2>Your upgrade isn't finished</h2>
    <p>Your passkey is ready, but this account still opens with email. Finish to move it over, or undo to leave it as it was.</p>
    <div class="actions">
      <button class="btn btn--primary" onclick={upgrade} disabled={running}>Finish upgrade</button>
      <button class="btn btn--ghost" onclick={undo} disabled={running}>Undo</button>
    </div>
  </div>
{:else if offer === null}
  <p class="muted">Checking your account…</p>
{:else}
  {#if offer.kind === "upgrade"}
    <div class="choice card">
      <h2>Upgrade this account to a passkey</h2>
      <p>Keeps your tickets, names, profile, likes and follows. Email and Google sign-in for this account stop - your passkey opens it from then on.</p>
      {#if confirming && safe}
        <!-- ONE confirm before the email code (Fable Q6 rule 6.5): both effects, the recovery note, and the device rule
             before the passkey sheet (5b4 consult (c)). -->
        {#each ONE_PRESS_CONFIRM_LINES as line (line)}<p class="muted">{line}</p>{/each}
        <p class="muted">{PASSKEY_ONLY_RECOVERY_NOTE}</p>
        <p class="muted">{ONE_PRESS_DEVICE_RULE}</p>
        <div class="actions">
          <button class="btn btn--primary" onclick={upgrade} disabled={running}>{running ? "Upgrading…" : "Upgrade now"}</button>
          <button class="btn btn--ghost" onclick={() => (confirming = false)} disabled={running}>Back</button>
        </div>
      {:else if confirming}
        <p class="muted">
          Your passkey will be the only way into this account. If your password manager syncs passkeys, it's on your other devices
          too. Any account backups are removed. This can't be undone. {PASSKEY_ONLY_RECOVERY_NOTE}
        </p>
        <div class="actions">
          <button class="btn btn--primary" onclick={upgrade} disabled={running}>{running ? "Upgrading…" : "Upgrade now"}</button>
          <button class="btn btn--ghost" onclick={() => (confirming = false)} disabled={running}>Back</button>
        </div>
      {:else}
        <button class="btn btn--primary" onclick={() => (confirming = true)} disabled={running || separateBusy}>Upgrade to a passkey</button>
      {/if}
    </div>
  {:else}
    <p class={offer.kind === "unavailable" ? "error" : "muted"}>{offer.reason}</p>
    {#if offer.kind === "unavailable"}
      <button class="btn btn--ghost" onclick={load}>Try again</button>
    {/if}
  {/if}

  {#if !confirming}
    <div class="choice card">
      <h2>Make a separate organiser account</h2>
      <p>A new passkey account for hosting. This account keeps your tickets and stays as it is.</p>
      <button class="btn btn--ghost" onclick={onSeparate} disabled={running || separateBusy}>
        {separateBusy ? "Signing out…" : "Create a passkey account"}
      </button>
    </div>
  {/if}
{/if}

<style>
  .choice {
    display: grid;
    gap: 0.6rem;
    justify-items: start;
    padding: 1rem 1.1rem;
    width: 100%;
    box-sizing: border-box;
  }
  h2 {
    margin: 0;
    font-size: 1.05rem;
  }
  p {
    margin: 0;
    color: var(--text);
  }
  .muted,
  .progress {
    color: var(--text-secondary);
  }
  .error {
    color: var(--error);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
</style>
