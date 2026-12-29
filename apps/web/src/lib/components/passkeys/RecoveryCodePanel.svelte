<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import type { CodeDoorResult, CodeDoorStep } from "../../auth/code-door.js";
  import { oldCodeLines } from "../../auth/your-passkeys-data.js";

  /**
   * Making a recovery code, or replacing the one on the account (two doors PR 3). The code itself is only ever shown in
   * the passkey window; this says what is happening around it, and what to do with it when something stopped.
   */

  let {
    replace,
    working = $bindable(false),
    onchange,
    onclose,
  }: { replace: string | null; working?: boolean; onchange: () => void; onclose: () => void } = $props();

  let step = $state<CodeDoorStep | null>(null);
  let error = $state<string | null>(null);
  // The code may still land on the account: another try now could leave two behind.
  let maybe = $state(false);
  let result = $state<CodeDoorResult | null>(null);

  const STEP_LINES: Record<CodeDoorStep, string> = {
    checking: "Checking your account…",
    confirming: "Confirm it's you…",
    making: "Your code is in the window that opened. Keep it somewhere safe, then enter it there once.",
    saving: "Preparing your account for the code…",
    adding: "Adding it to your account…",
    proving: "Checking that it works…",
    replacing: "It works. Taking the old code off your account…",
  };

  // Listed and read back, and the account knows it is a code: only then is it something to rely on.
  const ready = $derived(result !== null && result.proved && result.labelled);
  const oldCode = $derived(result ? oldCodeLines(result) : []);

  async function start(): Promise<void> {
    if (working) return;
    working = true;
    error = null;
    maybe = false;
    let changed = true;
    try {
      result = await auth.addRecoveryCode({ replace: replace ?? undefined, onStep: (s) => (step = s) });
    } catch (e) {
      const cancelled = e instanceof Error && (e.name === "PasskeyCeremonyCancelledError" || e.name === "NotAllowedError");
      changed = !cancelled;
      maybe = e instanceof Error && e.name === "CodeMaybeAddedError";
      error = cancelled ? "No recovery code was made." : e instanceof Error ? e.message : "Couldn't make a recovery code - try again.";
    } finally {
      working = false;
      step = null;
      if (changed) onchange();
    }
  }
</script>

<div class="panel">
  {#if result && ready}
    <div role="status">
      <p class="panel-title">Your {replace ? "new " : ""}recovery code is ready</p>
      <p>If your passkeys ever stop working, it gets you back into your account.</p>
      {#each oldCode as line, i (i)}<p class={i > 0 ? "hint" : undefined}>{line}</p>{/each}
    </div>
    <div class="pair"><button class="btn btn--primary" onclick={onclose}>Done</button></div>
  {:else if result}
    <div role="alert">
      <p class="panel-title">Your new code isn't ready to rely on</p>
      <p>
        It was added to your account, but WoCo couldn't finish checking it. Make another one, then remove this one from the
        list above{result.labelled ? "" : " - it's shown there as a passkey"}.
      </p>
      {#each oldCode as line, i (i)}<p class={i > 0 ? "hint" : undefined}>{line}</p>{/each}
    </div>
    <div class="pair"><button class="btn btn--primary" onclick={onclose}>Done</button></div>
  {:else}
    <p class="panel-title">{replace ? "Replace your recovery code" : "Make a recovery code"}</p>
    <p>
      First confirm it's you. Then a window shows your new code: keep it somewhere safe, and enter it once to check it.
      {replace ? "Your old code keeps working until the new one is ready." : ""}
    </p>
    {#if replace}
      <p class="hint">
        Taking the old code off gives your account new keys, which can take a minute or two. Door scanners will need a new
        door pass afterwards.
      </p>
    {/if}
    {#if error}<p class="err" role="alert">{error}</p>{/if}
    {#if working}
      <p class="muted" role="status" aria-live="polite">{step ? STEP_LINES[step] : "One moment…"}</p>
    {:else if maybe}
      <div class="pair"><button class="btn btn--primary" onclick={onclose}>Done</button></div>
    {:else}
      <div class="pair">
        <button class="btn btn--primary" onclick={start}>{error ? "Try again" : "Continue"}</button>
        <button class="btn btn--ghost" onclick={onclose}>Not now</button>
      </div>
    {/if}
  {/if}
</div>

<style>
  .panel,
  .panel > div[role] {
    display: grid;
    gap: 0.6rem;
  }
  .panel {
    padding: 1rem;
    border: 1px solid var(--border-hover);
    border-radius: var(--radius-md);
  }
  p {
    margin: 0;
    color: var(--text-secondary);
  }
  .panel-title {
    color: var(--text);
    font-weight: 500;
  }
  .muted,
  .hint {
    color: var(--text-muted);
    font-size: 0.875rem;
  }
  .pair {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .err {
    color: var(--error);
  }
</style>
