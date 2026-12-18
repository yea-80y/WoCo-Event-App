<script lang="ts">
  /**
   * The organiser workspace for an account that is not a passkey account (#746
   * step 5): organising needs one, so this says so and offers to make one. The
   * account keeps its tickets, names and profile; the new one is separate. An email
   * or Google account may instead upgrade itself in place (UpgradeToPasskey).
   */
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { navigate } from "../../router/router.svelte.js";
  import { ORGANISER_DOORS_MESSAGE, ORGANISER_OWED_MESSAGE, ORGANISER_PASSKEY_MESSAGE } from "../../auth/organiser-account.js";
  import UpgradeToPasskey from "./UpgradeToPasskey.svelte";
  import PasskeyReadyNotice from "../../components/auth/PasskeyReadyNotice.svelte";

  let busy = $state(false);
  let error = $state<string | null>(null);

  async function createPasskeyAccount(): Promise<void> {
    busy = true;
    error = null;
    try {
      await auth.logout();
    } catch (e) {
      // Sign-out refuses rather than leave an email session behind (#182); say
      // so here, or the button just stops spinning with nothing explained.
      error = e instanceof Error ? e.message : "Couldn't sign out - please try again.";
      busy = false;
      return;
    }
    try {
      if (await loginRequest.request({ context: "invite" })) navigate("/creator");
    } finally {
      busy = false;
    }
  }
</script>

<section class="needs-passkey">
  {#if auth.kind === "passkey" && !auth.onePressRunning}
    <!-- A passkey sign-in on an account where another way in does not hold its keys yet (5b4b-3): nothing to create. -->
    <h1>Your account isn't ready to host yet</h1>
    <!-- Where an upgrade stopped after this device switched to its passkey (5b4b-3 PR 3b): its card is gone by now. -->
    {#if auth.onePressNotice}<p class="error" role="alert">{auth.onePressNotice}</p>{/if}
    <!-- A passkey taken off whose keys did not move yet says so first: it has an action (5b4b-3 PR 3). -->
    <p>{auth.doorsOwed.length > 0 ? ORGANISER_OWED_MESSAGE : ORGANISER_DOORS_MESSAGE}</p>
    <!-- The stop's words have done their job once the person goes to act on them; the row there says what is left. -->
    <button
      class="btn btn--primary"
      onclick={() => {
        auth.dismissOnePressNotice();
        navigate("/account");
      }}>Your passkeys</button
    >
  {:else if auth.kind === "web3auth" || auth.onePressRunning}
    <!-- The one press keeps this card up while this device switches to the new passkey under it. -->
    <h1>Organising uses a passkey account</h1>
    <!-- What this phone needs before the passkey step, said here rather than after a failed sheet. -->
    <PasskeyReadyNotice invite />
    <p class="muted">Your attendees' details are protected by your passkey, so only you can open them.</p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <UpgradeToPasskey onSeparate={createPasskeyAccount} separateBusy={busy} />
  {:else}
    <h1>Organising uses a passkey account</h1>
    <PasskeyReadyNotice invite />
    <p>{ORGANISER_PASSKEY_MESSAGE}</p>
    <p class="muted">Your attendees' details are protected by your passkey, so only you can open them.</p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <button class="btn btn--primary" onclick={createPasskeyAccount} disabled={busy}>
      {busy ? "Signing out…" : "Create a passkey account"}
    </button>
  {/if}
  <button class="btn btn--ghost" onclick={() => navigate("/")} disabled={busy}>Back to Home</button>
</section>

<style>
  .needs-passkey {
    display: grid;
    gap: 0.85rem;
    justify-items: start;
    max-width: 34rem;
    margin: 2rem auto;
    padding: 0 1rem;
  }
  h1 {
    margin: 0;
    font-family: var(--font-display);
  }
  p {
    margin: 0;
    color: var(--text);
  }
  .muted {
    color: var(--text-secondary);
  }
  .error {
    color: var(--error);
  }
</style>
