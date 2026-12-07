<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { navigate } from "../../router/router.svelte.js";
  import { joinedAccountLabel } from "./joined-label.js";
  import PairingCode from "./PairingCode.svelte";

  /**
   * "Add this device" (#746), on the device being added: make its own passkey, show a
   * code for one of the account's devices to scan, and sign in once it answers. The
   * answer's keys are kept only once the account's key ring names them, locked under this
   * passkey; the sign-in itself waits for the server to agree.
   */

  // "unfinished" (Safe only): signed in here, but the passkey's sign-in details for other devices are not saved yet
  // (Fable 5b4b-2 Q2) - never shown as linked until they are.
  let stage = $state<"intro" | "creating" | "waiting" | "linking" | "unfinished" | "done">("intro");
  let retrying = $state(false);
  let code = $state<{ typed: string; qr: string } | null>(null);
  // Which account this device joined - the one check a person has that the answer
  // came from their own main device (Fable sign-off SHOULD-8). Address only (joined-label.ts).
  let joinedLabel = $state<string | null>(null);
  let error = $state<string | null>(null);
  let controller: AbortController | null = null;

  async function start(): Promise<void> {
    if (stage !== "intro") return;
    error = null;
    stage = "creating";
    controller = new AbortController();
    try {
      const { finished } = await auth.linkThisDevice({
        signal: controller.signal,
        onStep: (s) => (stage = s),
        onCode: (c) => (code = c),
      });
      stage = finished ? "done" : "unfinished";
      void name(auth.parent);
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      error =
        name === "AbortError"
          ? null
          : name === "PasskeyCeremonyCancelledError"
            ? "No passkey was made. Try again when you're ready."
            : e instanceof Error
              ? e.message
              : "Couldn't link this device. Start again.";
      stage = "intro";
    } finally {
      code = null;
      controller = null;
    }
  }

  async function finish(): Promise<void> {
    if (retrying) return;
    retrying = true;
    error = null;
    try {
      if (await auth.finishLinkedPasskey()) stage = "done";
      else error = "That didn't finish yet. Try again in a moment.";
    } catch (e) {
      error =
        e instanceof Error && e.name === "PasskeyCeremonyCancelledError"
          ? null
          : e instanceof Error
            ? e.message
            : "That didn't finish yet. Try again in a moment.";
    } finally {
      retrying = false;
    }
  }

  async function name(parent: string | null): Promise<void> {
    if (parent) joinedLabel = joinedAccountLabel(parent);
  }

  // Leaving the screen ends the wait; the passkey already made is reused next time.
  $effect(() => () => controller?.abort());
</script>

<section class="link-this">
  <h2>Add this device</h2>

  {#if auth.isConnected && stage !== "done" && stage !== "unfinished" && stage !== "linking"}
    <p class="muted">You're already signed in on this device.</p>
    <button class="btn btn--ghost" onclick={() => navigate("/account")}>Account & security</button>
  {:else if stage === "intro" || stage === "creating"}
    <p class="muted">
      You'll make a passkey on this device, then confirm on the device you already use. Nothing changes until it
      confirms.
    </p>
    <button class="btn btn--primary" onclick={start} disabled={stage === "creating"}>
      {stage === "creating" ? "Making a passkey…" : "Make a passkey for this device"}
    </button>
    <button class="btn btn--ghost" onclick={() => loginRequest.request()} disabled={stage === "creating"}>
      Already have your WoCo passkey here? Sign in
    </button>
  {:else if stage === "waiting"}
    <p class="muted">
      On your phone, open WoCo, then tap Profile, Account & security, Add a device, Scan the code. Point it at this
      code, or type the code there.
    </p>
    <p class="muted">Your phone's own camera app can't read this code - use the scanner inside WoCo.</p>
    {#if code}<PairingCode qr={code.qr} typed={code.typed} />{/if}
    <p class="muted">Waiting for your other device… The code works for 10 minutes.</p>
    <button class="btn btn--ghost" onclick={() => controller?.abort()}>Cancel</button>
  {:else if stage === "linking"}
    <p class="muted">Linking…</p>
  {:else if stage === "unfinished"}
    <p class="muted">
      This device is signed in{joinedLabel ? ` to ${joinedLabel}` : ""}, but one step didn't finish: until it does, this
      passkey works on this device only. WoCo finishes it the next time you use your passkey here.
    </p>
    {#if auth.linkNotice}<p class="err" role="alert">{auth.linkNotice}</p>{/if}
    {#if joinedLabel}<p class="muted">If that isn't the account on your phone, remove this device from your phone now.</p>{/if}
    <button class="btn btn--primary" onclick={finish} disabled={retrying}>{retrying ? "Trying again…" : "Try again"}</button>
    <button class="btn btn--ghost" onclick={() => navigate("/home")} disabled={retrying}>Continue</button>
  {:else}
    <p class="ok">
      This device is on your account{joinedLabel ? `, ${joinedLabel}` : ""}. It signs in with the passkey you just made and
      can do everything your other device can.
    </p>
    {#if joinedLabel}<p class="muted">If that isn't the account on your phone, remove this device from your phone now.</p>{/if}
    <button class="btn btn--primary" onclick={() => navigate("/home")}>Continue</button>
  {/if}
  {#if error}<p class="err">{error}</p>{/if}
</section>

<style>
  .link-this {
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
  .muted {
    margin: 0;
    color: var(--text-secondary);
  }
  .err {
    margin: 0;
    color: var(--error);
  }
  .ok {
    margin: 0;
    color: var(--accent-text);
  }
</style>
