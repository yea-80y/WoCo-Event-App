<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { CodeRecoverRefusedError, kitAddress } from "../../auth/code-recover.js";
  import type { CodeRecovery } from "../../auth/code-recovery.js";
  import { primePasskeyWindow } from "../../auth/passkey-window.js";
  import { accountPath, navigate } from "../../router/router.svelte.js";
  import { shownMessage } from "../../shown-error.js";
  import { joinedAccountLabel } from "./joined-label.js";

  /**
   * Getting back in with a recovery code (two doors PR 4). The code is typed only in the passkey window; this holds what
   * it opened, makes a new passkey on its own tap, and signs this device in with it.
   */

  type Stage = "intro" | "entering" | "opening" | "refused" | "opened" | "working" | "done";
  type Step = Parameters<NonNullable<Parameters<CodeRecovery["addPasskey"]>[0]>>[0];

  let stage = $state<Stage>("intro");
  let step = $state<Step>("making");
  let error = $state<string | null>(null);
  /** The code opened nothing by itself: the kit's address may say which account. */
  let askAddress = $state(false);
  let typed = $state("");
  let label = $state("");
  /** A passkey made here that has not signed in: "off" = not on the account, kept for another try or to be deleted;
   *  "maybe" = it may be on, so never "delete it". */
  let spare = $state<CodeRecovery["passkeyLeft"]>(null);
  let unfinished = $state(false);
  let recovery: CodeRecovery | null = null;
  let left = false;

  const STEP_LINES: Record<Step, string> = {
    making: "Make your new passkey in the window that opened.",
    checking: "Checking your account…",
    saving: "Preparing your account for your new passkey…",
    adding: "Adding it to your account…",
    "signing-in": "Signing you in…",
  };
  const NEEDS_ADDRESS = new Set(["no-account", "unread-account", "not-at-address"]);
  const UNREAD = "Couldn't check your account just now. Nothing was changed - try again in a moment.";

  const cancelled = (e: unknown) => e instanceof Error && e.name === "PasskeyCeremonyCancelledError";
  /** The passkey errors are written for the person too, though not marked so. */
  const said = (e: unknown, fallback: string) =>
    e instanceof Error && e.name.startsWith("Passkey") && e.message ? e.message : shownMessage(e, fallback);

  async function enter(): Promise<void> {
    // First, inside the tap: a browser opens the window for nothing else.
    primePasskeyWindow();
    recovery?.close();
    recovery = null;
    error = null;
    askAddress = false;
    spare = null;
    stage = "entering";
    try {
      const r = await auth.startCodeRecovery();
      if (left) return r.close();
      recovery = r;
    } catch (e) {
      error = cancelled(e) ? "No code was entered." : said(e, "Couldn't open the window for your code. Try again.");
      stage = "intro";
      return;
    }
    await open(null);
  }

  async function open(address: string | null): Promise<void> {
    if (!recovery) return;
    stage = "opening";
    error = null;
    try {
      label = joinedAccountLabel(await recovery.open(address));
      stage = "opened";
    } catch (e) {
      error = said(e, UNREAD);
      askAddress = e instanceof CodeRecoverRefusedError && NEEDS_ADDRESS.has(e.reason);
      stage = recovery.ended ? "intro" : "refused";
    }
  }

  async function lookUp(ev: SubmitEvent): Promise<void> {
    ev.preventDefault();
    const address = kitAddress(typed);
    if (!address) {
      error = "That doesn't look like an account address. It starts with 0x and is 42 characters long.";
      return;
    }
    await open(address);
  }

  async function addPasskey(): Promise<void> {
    if (!recovery || stage === "working") return;
    // A passkey already made is used again, and an ended recovery asks for the code first: neither needs a window.
    if (!recovery.passkeyMade && !recovery.ended) primePasskeyWindow();
    stage = "working";
    step = "making";
    error = null;
    try {
      const { finished } = await recovery.addPasskey((s) => (step = s));
      unfinished = !finished;
      spare = null;
      stage = "done";
    } catch (e) {
      error = cancelled(e) ? "No passkey was made. Try again when you're ready." : said(e, UNREAD);
      spare = recovery.passkeyLeft;
      stage = recovery.ended ? "intro" : "opened";
    }
  }

  // Leaving ends the recovery and drops the code's keys, once a step already running has settled.
  $effect(() => () => {
    left = true;
    recovery?.close();
  });
</script>

<section class="recover">
  <h2>Use your recovery code</h2>

  {#if stage === "intro" || stage === "entering"}
    <p class="muted">
      Your recovery code gets you back into your account when your passkey has stopped working. You'll enter the code, then
      make a new passkey here.
    </p>
    <p class="muted">Do this on your own device, never a shared one: the new passkey stays on it and opens your account.</p>
    {#if error}<p class="err" role="alert">{error}</p>{/if}
    {#if spare === "off"}
      <p class="muted">The passkey you made isn't on your account. Delete it from your password manager.</p>
    {:else if spare === "maybe"}
      <p class="muted">We couldn't tell whether the passkey you made was added, so keep it for now. Enter your code again to get back in, then check Your passkeys and remove any you don't use.</p>
    {/if}
    <button class="btn btn--primary" onclick={enter} disabled={stage === "entering"}>
      {stage === "entering" ? "Enter it in the window that opened…" : "Enter your code"}
    </button>
  {:else if stage === "opening"}
    <p class="muted" role="status">Looking up your account…</p>
  {:else if stage === "refused"}
    {#if error}<p class="err" role="alert">{error}</p>{/if}
    {#if askAddress}
      <form onsubmit={lookUp}>
        <label for="kit-address">Account address, from your recovery kit</label>
        <input id="kit-address" type="text" bind:value={typed} autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="0x…" />
        <button class="btn btn--primary" type="submit">Find my account</button>
      </form>
    {:else}
      <button class="btn btn--primary" onclick={() => open(null)}>Try again</button>
    {/if}
    <button class="btn btn--ghost" onclick={enter}>Enter the code again</button>
  {:else if stage === "opened"}
    <p class="ok">Your code opens your account, {label}.</p>
    {#if error}
      <p class="err" role="alert">{error}</p>
      {#if spare === "off"}
        <p class="muted">The passkey you made is kept for another try. If you stop here, delete it from your password manager: it doesn't open your account.</p>
      {:else if spare === "maybe"}
        <p class="muted">The passkey you made may already be on your account, so keep it. Press Try again in a minute to find out.</p>
      {/if}
      <button class="btn btn--primary" onclick={addPasskey}>Try again</button>
    {:else}
      <p class="muted">Now make a new passkey. It becomes a way into your account, and signs you in on this device.</p>
      <button class="btn btn--primary" onclick={addPasskey}>Make a new passkey on this device</button>
    {/if}
  {:else if stage === "working"}
    <p class="muted" role="status" aria-live="polite">{STEP_LINES[step]}</p>
  {:else}
    <p class="ok" role="status">You're back in. This device signs in to {label} with the passkey you just made.</p>
    {#if unfinished}
      <p class="muted">One last step didn't finish. WoCo finishes it the next time you use your passkey here.</p>
    {/if}
    <p class="muted">Your recovery code still works, so keep it somewhere safe.</p>
    <p class="muted">If a passkey was lost or has stopped working, take it off your account now. Once it's off, you can delete it from your password manager.</p>
    <button class="btn btn--primary" onclick={() => navigate(accountPath())}>Check your passkeys</button>
    <button class="btn btn--ghost" onclick={() => navigate("/home")}>Continue</button>
  {/if}
</section>

<style>
  .recover {
    display: grid;
    gap: 1rem;
    justify-items: start;
    max-width: 32rem;
    margin: 0 auto;
    padding: 1.5rem 1rem;
  }
  h2 {
    margin: 0;
    font-family: var(--font-display);
  }
  p {
    margin: 0;
  }
  form {
    display: grid;
    gap: 0.5rem;
    width: 100%;
    justify-items: start;
  }
  label {
    color: var(--text);
    font-size: 0.925rem;
  }
  input {
    width: 100%;
    padding: 0.7rem 0.8rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-surface);
    color: var(--text);
    font: inherit;
    /* 16px: below it iOS zooms the page into the field. */
    font-size: 1rem;
  }
  .muted {
    color: var(--text-secondary);
  }
  .err {
    color: var(--error);
  }
  .ok {
    color: var(--accent-text);
  }
</style>
