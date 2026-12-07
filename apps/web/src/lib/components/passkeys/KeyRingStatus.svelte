<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { FLIP_UNCONFIRMED_MESSAGE, relistedMessage } from "../../keyring/rotate.js";

  /**
   * Where the account's keys stand on this device (#186), wherever the person is: a
   * passkey removal under way (it takes a minute or two), one that didn't finish, one
   * that just finished, and the keys having changed from another passkey. Mounted only
   * when there is something to say.
   */

  const STEPS = [
    { step: "keys", label: "Making new keys" },
    { step: "events", label: "Moving your events" },
    { step: "sites", label: "Moving your websites" },
    { step: "profile", label: "Updating your profile" },
    { step: "onchain", label: "Saving onchain" },
  ] as const;
  const ORDER = ["keys", "events", "sites", "profile", "onchain", "after"];

  const progress = $derived(auth.removalProgress);
  const at = $derived(progress ? ORDER.indexOf(progress.step) : -1);

  let finishing = $state(false);
  let error = $state<string | null>(null);

  // A passkey left out of the keys asks another for them with a code.
  let keysCode = $state<{ typed: string; qr: string } | null>(null);
  let asking = $state(false);

  async function askForKeys(): Promise<void> {
    asking = true;
    error = null;
    try {
      const verdict = await auth.requestKeys({ onCode: (c) => (keysCode = c) });
      if (verdict !== "ok") error = "The keys were saved, but this device couldn't take them yet. Close and reopen WoCo.";
    } catch (e) {
      error =
        e instanceof Error && (e.name === "PasskeyCeremonyCancelledError" || e.name === "NotAllowedError")
          ? "Nothing changed."
          : e instanceof Error
            ? e.message
            : "Couldn't show the code - try again.";
    } finally {
      asking = false;
      keysCode = null;
    }
  }

  async function finish(): Promise<void> {
    finishing = true;
    error = null;
    try {
      await auth.finishRemoval();
    } catch (e) {
      error =
        e instanceof Error && (e.name === "PasskeyCeremonyCancelledError" || e.name === "NotAllowedError")
          ? "Nothing changed."
          : e instanceof Error
            ? e.message
            : "Couldn't finish - try again.";
    } finally {
      finishing = false;
    }
  }
</script>

{#if progress}
  <div class="box" role="status" aria-live="polite">
    <p class="title">Securing your account</p>
    <ol class="steps">
      {#each STEPS as s, i (s.step)}
        <li class:done={i < at} class:now={i === at}>
          {s.label}{#if s.step === "events" && progress.step === "events" && progress.total > 0}&nbsp;({progress.done} of {progress.total}){/if}
        </li>
      {/each}
    </ol>
    <p class="body">Keep this page open.</p>
  </div>
{:else if auth.pendingRemoval}
  <div class="box warn" role="alert">
    {#if auth.pendingRemoval.confirming}
      <p class="body">{FLIP_UNCONFIRMED_MESSAGE}</p>
    {:else}
      <p class="title">Removal didn't finish.</p>
      <p class="body">The passkey still works until it does - nothing else changed.</p>
    {/if}
    <div class="pair">
      <button class="btn btn--primary" onclick={finish} disabled={finishing}>{finishing ? "Finishing…" : "Finish removing"}</button>
    </div>
    {#if error}<p class="err">{error}</p>{/if}
  </div>
{:else if auth.removalDone}
  {@const relisted = auth.removalDone.relisted.length > 0}
  <div class="box" class:warn={relisted} role={relisted ? "alert" : "status"}>
    <p class="title">Passkey removed.</p>
    <p class="body">Your account now uses new keys.</p>
    {#if auth.removalDone.hadEvents}
      <p class="body">Door passes made before now have stopped working - make new ones from the event's Check-in tab.</p>
    {/if}
    {#if auth.removalDone.unfinished.some((s) => s === "server" || s === "records")}
      <p class="body">
        One last step didn't finish: until it does, the removed passkey may still be able to sign in. WoCo tries again the
        next time you open it.
      </p>
    {/if}
    {#if auth.removalDone.relisted.length > 0}
      <p class="body">{relistedMessage(auth.removalDone.relisted.length)}</p>
    {/if}
    <div class="pair">
      <button class="btn btn--ghost" onclick={auth.dismissRemovalDone}>Done</button>
    </div>
  </div>
{:else if auth.keyRingNotice === "changed"}
  <div class="box warn" role="alert">
    <p class="body">
      Your account's keys were changed from another of your passkeys. If that wasn't you, remove any passkey you don't recognise.
    </p>
    <div class="pair">
      <button class="btn btn--ghost" onclick={auth.dismissKeyRingNotice}>OK</button>
    </div>
  </div>
{:else if auth.keyRingNotice === "attention"}
  <div class="box warn" role="alert">
    <p class="body">
      Your account's key for managing your events isn't the one this device expects. If you didn't change it, remove any
      passkey you don't recognise.
    </p>
    <div class="pair">
      <button class="btn btn--ghost" onclick={auth.dismissKeyRingNotice}>OK</button>
    </div>
  </div>
{:else if auth.keyRingNotice === "keyless"}
  <div class="box warn" role="alert">
    <p class="body">
      This passkey doesn't have your account's latest keys. Open WoCo on another of your passkeys and scan this code.
    </p>
    {#if keysCode}
      {#await import("./PairingCode.svelte") then { default: PairingCode }}
        <PairingCode qr={keysCode.qr} typed={keysCode.typed} />
      {/await}
    {:else}
      <div class="pair">
        <button class="btn btn--primary" onclick={askForKeys} disabled={asking}>{asking ? "Opening…" : "Show the code"}</button>
      </div>
    {/if}
    {#if error}<p class="err">{error}</p>{/if}
  </div>
{/if}

<style>
  .box {
    display: grid;
    gap: 0.5rem;
    margin: 0.75rem 1rem 0;
    padding: 0.9rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
  }
  .warn {
    border-color: var(--error);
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
  .steps {
    margin: 0;
    padding-left: 1.25rem;
    display: grid;
    gap: 0.25rem;
    color: var(--text-muted);
    font-size: 0.925rem;
  }
  .steps .now {
    color: var(--text);
    font-weight: 600;
  }
  .steps .done {
    color: var(--text-secondary);
  }
  .steps .done::marker {
    content: "✓ ";
  }
  .pair {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .err {
    margin: 0;
    color: var(--error);
    font-size: 0.875rem;
  }
</style>
