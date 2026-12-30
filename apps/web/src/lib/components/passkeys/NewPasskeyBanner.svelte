<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { RECOVERY_CODE_RAIL } from "../../auth/backup-prompt.js";

  /**
   * Shown on this device when a passkey was added to the account since it last
   * looked (#746). Once per app open, only with a session already here, and only on a
   * sign-in that manages passkeys - under Safe an email sign-in too (5b4b-3 PR 2): it
   * has no other device to warn it. "No - remove it" asks this device to confirm it's
   * you, as every removal does.
   */

  // An email sign-in takes a passkey off the list only (5b4b-3 PR 2): it keeps the account's keys (Fable sign-off
  // change 1). Here, not in your-passkeys-data: nothing new joins the eager bundle.
  const EMAIL_ALERT_LINE = "A passkey removed from here can't sign in or change your account, but it still holds your account's keys.";

  let added = $state<string[]>([]);
  let title = $state("");
  let working = $state(false);
  let error = $state<string | null>(null);
  let checked = false;

  $effect(() => {
    if (checked || !auth.managesPasskeys || !auth.hasSession || !auth.parent || !auth.seedAddress || !auth.isAccountOwner) return;
    checked = true;
    const parent = auth.parent;
    const self = auth.seedAddress;
    void import("../../auth/new-passkey-alert.js")
      .then(async (m) => {
        // Before the look: a look that finds nothing new moves the date.
        const at = m.lastLooked(parent);
        const keys = await m.passkeysAddedSinceLastLook(parent, self);
        if (keys.length === 0) return;
        const kinds = await auth.doorKinds(keys);
        const codes = keys.every((k) => kinds[k] === "code");
        const since = at === null ? null : new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "long" });
        title = m.addedTitle(keys.length, { safe: RECOVERY_CODE_RAIL, codes, since: RECOVERY_CODE_RAIL ? since : null });
        added = keys;
      })
      .catch(() => {});
  });

  async function itWasMe(): Promise<void> {
    if (!auth.parent) return;
    const shown = added;
    added = [];
    (await import("../../auth/new-passkey-alert.js")).acknowledgePasskeys(auth.parent, shown);
  }

  async function removeThem(): Promise<void> {
    working = true;
    error = null;
    const shown = added;
    try {
      // One confirm and one list change for all of them. Theirs by their own word: even an only recovery code goes.
      await auth.removePasskeys(shown, { evenLastCode: true });
      added = [];
      if (auth.parent) (await import("../../auth/new-passkey-alert.js")).acknowledgePasskeys(auth.parent, shown);
    } catch (e) {
      error = e instanceof Error && e.name !== "PasskeyCeremonyCancelledError" ? e.message : "Nothing was removed.";
    } finally {
      working = false;
    }
  }
</script>

{#if added.length > 0}
  <div class="alert" role="alert">
    <p class="title">{title}</p>
    {#if auth.holdsBoxSeed}
      <p class="body">If that wasn't you, remove {added.length === 1 ? "it" : "them"} now - {added.length === 1 ? "it stops" : "they stop"} working straight away.</p>
    {:else}
      <p class="body">If that wasn't you, remove {added.length === 1 ? "it" : "them"} now. {EMAIL_ALERT_LINE}</p>
    {/if}
    {#if RECOVERY_CODE_RAIL}
      <p class="body">Then, if you have a recovery code, replace it in Account & security: whoever has it can add a way in.</p>
    {/if}
    <div class="pair">
      <button class="btn btn--ghost" onclick={itWasMe} disabled={working}>Yes, it was me</button>
      <button class="btn btn--danger-outline" onclick={removeThem} disabled={working}>
        {working ? "Removing…" : added.length === 1 ? "No - remove it" : "No - remove them"}
      </button>
    </div>
    {#if error}<p class="err">{error}</p>{/if}
  </div>
{/if}

<style>
  .alert {
    display: grid;
    gap: 0.5rem;
    margin: 0.75rem 1rem 0;
    padding: 0.9rem 1rem;
    border: 1px solid var(--error);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
  }
  .title {
    margin: 0;
    color: var(--text);
    font-weight: 600;
  }
  .body {
    margin: 0;
    color: var(--text-secondary);
    font-size: 0.925rem;
  }
  .pair {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .btn--danger-outline {
    background: transparent;
    color: var(--error);
    border: 1px solid var(--error);
  }
  .err {
    margin: 0;
    color: var(--error);
    font-size: 0.875rem;
  }
</style>
