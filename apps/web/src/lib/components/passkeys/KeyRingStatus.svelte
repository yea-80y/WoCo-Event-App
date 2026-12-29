<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { router } from "../../router/router.svelte.js";
  import { FLIP_UNCONFIRMED_MESSAGE, relistedMessage } from "../../keyring/rotate.js";
  import { CONFIRMING_ON_BASE_MESSAGE, finishingLine, OLD_CODE_CONFIRMING_MESSAGE, unfinishedLines } from "../../keyring/removal-steps.js";
  import RemovalSteps from "./RemovalSteps.svelte";
  import {
    EMAIL_OFF_DONE_LINE,
    EMAIL_OFF_PARTLY_TITLE,
    EMAIL_OFF_TITLE,
    EMAIL_OFF_UNFINISHED_BODY,
    EMAIL_OFF_UNFINISHED_TITLE,
    OWED_BOX_BODY,
    OWED_BOX_TITLE,
    OWED_FINISHED_LINE,
  } from "../../auth/organiser-account.js";

  /**
   * Where the account's keys stand on this device (#186), wherever the person is: a
   * passkey removal under way (it takes a minute or two), one that didn't finish, one
   * that just finished, and the keys having changed from another passkey. Mounted only
   * when there is something to say.
   */

  const progress = $derived(auth.removalProgress);
  // Account & security shows the steps beside the passkey being removed (owner test 12-07: up here, the
  // confirm below kept saying "Removing..." and it looked stuck).
  const shownBelow = $derived(router.route === "account");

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
  {#if !shownBelow}
    <div class="box" role="status" aria-live="polite">
      <p class="title">Securing your account</p>
      <RemovalSteps />
      <p class="body">{progress.step === "confirming" ? CONFIRMING_ON_BASE_MESSAGE : "Keep this page open."}</p>
    </div>
  {/if}
{:else if auth.pendingRemoval}
  <div class="box warn" role="alert">
    {#if auth.pendingRemoval.confirming}
      <p class="body">{auth.pendingRemoval.code ? OLD_CODE_CONFIRMING_MESSAGE : FLIP_UNCONFIRMED_MESSAGE}</p>
    {:else if auth.pendingRemoval.owed}
      <!-- The passkey is already off: what is left is the keys (5b4b-3 PR 3 rule 1.8). -->
      <p class="title">Removal didn't finish.</p>
      <p class="body">{OWED_BOX_BODY}</p>
    {:else if auth.pendingRemoval.emailSignIn}
      <!-- "Turn off email sign-in" (rule 4.4): the record says what the row was. -->
      <p class="title">{EMAIL_OFF_UNFINISHED_TITLE}</p>
      <p class="body">{EMAIL_OFF_UNFINISHED_BODY}</p>
    {:else if auth.pendingRemoval.code}
      <p class="title">Removal didn't finish.</p>
      <p class="body">The recovery code still works until it does - nothing else changed.</p>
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
  {@const done = auth.removalDone}
  {@const relisted = done.relisted.length > 0}
  {@const lockoutLeft = done.unfinished.some((s) => s === "server" || s === "records" || s === "organiser")}
  <div class="box" class:warn={!done.removed} role={done.removed ? "status" : "alert"}>
    {#if done.removed && done.emailSignIn}
      <p class="title">{EMAIL_OFF_TITLE}</p>
      <p class="body">{EMAIL_OFF_DONE_LINE}</p>
    {:else if done.removed && done.code}
      <p class="title">Recovery code removed.</p>
      <p class="body">It can no longer get into your account.</p>
    {:else if done.removed}
      <p class="title">Passkey removed.</p>
      <p class="body">{done.finishedOwed ? OWED_FINISHED_LINE : "It can no longer sign in or change your account."}</p>
    {:else}
      <p class="title">{done.emailSignIn ? EMAIL_OFF_PARTLY_TITLE : done.code ? "The recovery code isn't fully removed yet." : "The passkey isn't fully removed yet."}</p>
    {/if}
    {#if done.owedAgain}
      <!-- Rule 1.5: another passkey was taken off while this ran - its keys move with one more press, offered here. -->
      <p class="body">Another passkey was removed while this ran - finish removing it too.</p>
    {/if}
    {#if relisted}
      <p class="body">{relistedMessage(done.relisted.length, done.unfinished.length > 0)}</p>
    {/if}
    {#each unfinishedLines(done.unfinished) as line (line)}
      <p class="body">{line}</p>
    {/each}
    {#if done.hadEvents}
      <p class="body">Door passes made before now have stopped working - make new ones from the event's Check-in tab.</p>
    {/if}
    {#if auth.removalFinishing}
      <p class="body finishing" role="status" aria-live="polite">{finishingLine(auth.removalFinishing)}</p>
    {/if}
    {#if error}<p class="err">{error}</p>{/if}
    <div class="pair">
      {#if lockoutLeft && !auth.removalFinishing}
        <button class="btn btn--primary" onclick={finish} disabled={finishing}>{finishing ? "Trying again…" : "Try again"}</button>
      {:else if done.owedAgain && !auth.removalFinishing}
        <button class="btn btn--primary" onclick={finish} disabled={finishing}>{finishing ? "Finishing…" : "Finish removing"}</button>
      {/if}
      <button class="btn btn--ghost" onclick={auth.dismissRemovalDone}>Done</button>
    </div>
  </div>
{:else if auth.doorsOwed.length > 0 && auth.owedFinish === "here" && !shownBelow}
  <!--
    A passkey taken off by a plain removal still opens the account's data and can change the profile and posts until
    the keys move (5b4b-3 PR 3 rule 3.3 ii): on every screen, never only in settings - for the sign-in that can press it.
    On Account & security, Your passkeys shows it at the top of its list instead.
  -->
  <div class="box warn" role="alert">
    <p class="title">{OWED_BOX_TITLE}</p>
    <p class="body">{OWED_BOX_BODY}</p>
    <div class="pair">
      <button class="btn btn--primary" onclick={finish} disabled={finishing}>{finishing ? "Finishing…" : "Finish removing"}</button>
    </div>
    {#if error}<p class="err">{error}</p>{/if}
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
  .finishing {
    color: var(--text-muted);
  }
</style>
