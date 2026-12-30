<script lang="ts">
  import WalletLogin from "./WalletLogin.svelte";
  import CoinbaseLogin from "./CoinbaseLogin.svelte";
  import PasskeyLogin from "./PasskeyLogin.svelte";
  import Web3AuthLogin from "./Web3AuthLogin.svelte";
  import ZupassLogin from "./ZupassLogin.svelte";
  import { FEATURES } from "@woco/shared";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  // From its own module: importing this key from envelope-reprobe.ts would hoist
  // that deliberately-lazy module into the entry chunk.
  import { AUTH_NOTICE_KEY } from "../../auth/auth-notice.js";
  import { router, navigate } from "../../router/router.svelte.js";
  import { RECOVERY_CODE_RAIL } from "../../auth/backup-prompt.js";
  import { isOrganiserSignIn, ORGANISER_NEW_PASSKEY_NOTE } from "../../auth/organiser-account.js";
  import { canonicalUrl } from "../../sub-ens/host-label.js";
  import { mustSignInElsewhere } from "../../auth/sign-in-host.js";
  import type { InAppBrowser } from "../../browser/in-app-browser.js";
  import { ESCAPE_FAILED_PARAM } from "../../browser/in-app-route.js";
  import { takeStrayWeb3AuthRedirect } from "../../auth/web3auth-redirect.js";
  import { takeSignInFailure, type SignInFailureView } from "../../auth/signin-failure-notice.js";
  import SignInFailureDetails from "./SignInFailureDetails.svelte";
  import { onMount } from "svelte";
  import { readSignInHint, sheetState, type SignInHint } from "../../auth/sign-in-hint.js";

  type Method = "passkey" | "email" | "wallet" | "coinbase";

  interface Props {
    open?: boolean;
    onclose?: () => void;
  }

  let { open = $bindable(false), onclose }: Props = $props();

  // Declare that this bundle can carry a login to a conclusion (#194).
  onMount(() => {
    loginRequest.register();
    // The Android escape's fallback: Chrome was not there, so the social app
    // reloaded this page itself - with the sheet closed. Reopen it once, so the
    // "Chrome didn't open" line and the next way out are in front of them (#812).
    if (new URL(window.location.href).searchParams.get(ESCAPE_FAILED_PARAM) === "1") void loginRequest.request();
    // A Web3Auth redirect result that was not this tab's to finish (stripped at
    // boot, web3auth-redirect.ts): open on the notice that says so.
    if (takeStrayWeb3AuthRedirect()) void loginRequest.request();
  });

  // Modal is visible if either prop-driven or store-driven
  const visible = $derived(open || loginRequest.pending);

  // Organisers sign in with a passkey only (#746): Start hosting, the organiser
  // portal's Sign in, and every organiser screen's own button. Attendees keep
  // email as well. Gated by where the request came from - one modal, not two.
  const organiserSignIn = $derived(isOrganiserSignIn(loginRequest.context, router.surface));
  // Receipts are saved to passkey accounts only (holding/order-seal-key.ts): the receipt
  // sheet never promotes another way in, and says where an email account's receipt is.
  const receiptSignIn = $derived(loginRequest.context === "receipt");

  // THE choke point for every sign-in CTA in this app: they all end at
  // loginRequest.request(), which only this modal can answer. Off the canonical
  // host a sign-in either fails (a name host: `ALLOWED_HOSTS` excludes
  // `*.woco.eth.<tld>` on purpose) or lands in the wrong account, so offer
  // woco.eth.limo instead of a picker (sign-in-host.ts). Read once: the hostname
  // cannot change without a page load.
  const offCanonicalHost =
    typeof window !== "undefined" && mustSignInElsewhere(window.location.origin);

  // A social app's built-in browser can sign no one in - no passkeys, and Google
  // refuses it (#812). Checked once, when the sheet first opens, so detection
  // stays out of the first load; the browser cannot change without a page load.
  // Inside one, the sheet LEADS with the way out (owner decision 2026-10-10): no
  // passkey buttons at all (an embedded web view cannot run the ceremony), and the
  // Google / email sign-in only as a second choice that may not complete there.
  // `undefined` until the check has run, so an in-app browser never flashes the
  // passkey buttons it is about to hide.
  let inAppBrowser = $state<InAppBrowser | null | undefined>(undefined);
  let inAppChecked = false;
  $effect(() => {
    if (!visible || inAppChecked || typeof window === "undefined") return;
    inAppChecked = true;
    void import("../../browser/in-app-browser.js").then((m) => {
      inAppBrowser = m.detectInAppBrowser(navigator.userAgent, {
        telegramProxy: "TelegramWebviewProxy" in window,
        publicKeyCredential: "PublicKeyCredential" in window,
        touchMac: navigator.maxTouchPoints > 1,
      });
    });
  });

  // What this device says about who is signing in (sign-in-hint.ts). Re-read on every
  // opening - a sign-in or sign-out since the last one changes it - and `null` until
  // read, so the sheet never flashes one layout before another.
  let hint = $state<SignInHint | null>(null);
  $effect(() => {
    if (!visible) {
      hint = null;
      return;
    }
    void readSignInHint().then((h) => {
      if (visible) hint = h;
    });
  });
  const sheet = $derived(hint ? sheetState(hint, organiserSignIn) : "new");

  // A redirect sign-in coming back (iPhone/iPad): the sheet opens on the email
  // scene while the store finishes it, and closes on success. A failure returns
  // to the picker, where the notice carries its code.
  let finishingRedirect = false;
  $effect(() => {
    if (auth.redirectSignIn === "finishing") {
      finishingRedirect = true;
      if (!visible) void loginRequest.request();
      authing = "email";
    } else if (finishingRedirect) {
      finishingRedirect = false;
      if (auth.isAuthenticated) handleComplete();
      else settle();
    }
  });

  // Recomputed on each open rather than once: this instance outlives its
  // openings, and the hash it should carry across is the route the user is on
  // NOW, not the one they were on the first time the modal mounted.
  const signInHereUrl = $derived(visible ? canonicalUrl(window.location.hash) : "");

  // Which method is mid-flight — swaps the picker for the authenticating scene.
  // The picker stays MOUNTED (hidden) underneath so children keep their state
  // (CoinbaseLogin's two-step progress, per-method error text) across the scene.
  let authing = $state<Method | null>(null);
  /** The passkey attempt under way is a CREATE: an organiser's scene then says how the account is kept. */
  let creatingPasskey = $state(false);

  // Wallets get their own screen. Shown beside passkey and email they read as
  // a requirement to someone who has never held one, so the first screen only
  // offers what works for everybody. Mounted on demand: nothing a wallet needs
  // is fetched unless someone asks for it.
  // Email and social get one too (owner 2026-10-22): WoCo's own Google / Apple /
  // email screen, in place of Web3Auth's chooser, one tap from the main screen.
  let view = $state<"main" | "wallet" | "email">("main");

  // Keyboard users land on the way back, not on the page behind the modal.
  function focusOnMount(node: HTMLElement) {
    node.focus();
  }

  const sceneCopy: Record<Method, { name: string; waiting: string; finalizing: string }> = {
    passkey: {
      name: "Passkey",
      waiting: "Check your device and approve with Face ID, fingerprint, or PIN.",
      finalizing: "Unlocking your account…",
    },
    email: {
      name: "Email",
      waiting: "Finish signing in on the secure sign-in page.",
      finalizing: "Setting up your account…",
    },
    wallet: {
      name: "Wallet",
      waiting: "Check your wallet and approve the connection.",
      finalizing: "Connecting your wallet…",
    },
    coinbase: {
      name: "Coinbase",
      waiting: "Approve in the Coinbase pop-up.",
      finalizing: "Connecting your wallet…",
    },
  };

  // Something this app did ON ITS OWN and must explain: the #245 envelope
  // re-probe signing a device out of a phantom account, or a login refused
  // because its credential was orphaned by a recovery elsewhere (#255). Without
  // a line here the user meets an unexplained logout or a dead sign-in button.
  // Read once and cleared, so it explains the attempt it followed and never any
  // later one. `authing` is a dependency on purpose: a refusal posts the notice
  // mid-attempt, so it must be re-read when the scene settles back to the
  // picker, not only when the modal opens.
  let notice = $state<string | null>(null);
  // A coded sign-in failure posted for this sheet (a redirect sign-in that failed
  // on the page it came back to): shown with its code and "Show details".
  let failure = $state<SignInFailureView | null>(null);
  $effect(() => {
    if (!visible || authing) return;
    const posted = takeSignInFailure(globalThis.sessionStorage);
    if (posted) failure = posted;
    try {
      const pending = globalThis.sessionStorage?.getItem(AUTH_NOTICE_KEY);
      if (pending) {
        globalThis.sessionStorage?.removeItem(AUTH_NOTICE_KEY);
        notice = pending;
      }
    } catch {
      /* the notice is an explanation, never a step */
    }
  });

  // "waiting" until the credential step is done, then "finalizing". Wallet
  // flows that connect before auth.login runs (WalletConnect QR) read null —
  // treat that as still waiting. "stalled" is a Web3Auth wait whose spinner's
  // time is up: the picker comes back, where the email button shows the message,
  // Try again and the way out, while the attempt goes on listening underneath.
  const stage = $derived(auth.loginStage ?? "waiting");
  const sceneShown = $derived(authing !== null && stage !== "stalled");

  function start(method: Method, create = false) {
    authing = method;
    creatingPasskey = create;
    // A new attempt: an earlier attempt's failure no longer describes anything.
    failure = null;
  }

  // A settled attempt (success or failure) always returns to the picker; on
  // success handleComplete closes the modal in the same tick, on failure the
  // child's own error text is visible again.
  function settle() {
    authing = null;
  }

  function close() {
    // Closing over an attempt still waiting on the Web3Auth pop-up must also close
    // the SDK's own loader, which has no close of its own while connecting.
    if (authing) auth.cancelLogin();
    open = false;
    authing = null;
    view = "main";
    // The modal instance outlives its openings, so drop the notice here or it
    // re-renders on every later open — sessionStorage was already cleared.
    notice = null;
    failure = null;
    loginRequest.resolve(false);
    onclose?.();
  }

  function handleComplete() {
    open = false;
    authing = null;
    view = "main";
    notice = null;
    failure = null;
    loginRequest.resolve(true);
    onclose?.();
  }

  function handleBackdrop(e: MouseEvent) {
    if (e.target === e.currentTarget) close();
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") close();
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if visible}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div class="backdrop" role="presentation" onclick={handleBackdrop}>
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="login-title">
      <header>
        <div class="modal-heading">
          <span class="kicker kicker--plain">WoCo</span>
          <h2 id="login-title">
            {authing ? "Signing in"
              : view === "wallet" ? "Connect a wallet"
              : loginRequest.context === "invite" ? "Create your account"
              : loginRequest.context === "ticket" ? "Add your ticket"
              : loginRequest.context === "receipt" ? "Keep your receipt"
              : organiserSignIn ? "Organiser sign in"
              : sheet === "known" ? "Welcome back"
              : hint && sheet === "new" && !offCanonicalHost && inAppBrowser === null ? "Welcome"
              : "Sign in"}
          </h2>
          {#if authing || view === "wallet"}
            <!-- The context line describes the first screen's choices, not this one. -->
          {:else if loginRequest.context === "invite"}
            <p class="context-sub">
              Organisers sign in with a passkey. Takes a minute. Then you verify with Stripe so you can get paid.
            </p>
          {:else if loginRequest.context === "ticket"}
            <p class="context-sub">Sign in, or create a free account. Your ticket goes straight into it.</p>
          {:else if loginRequest.context === "receipt"}
            <!-- Receipts are saved to passkey accounts only (KeepCard, holding/order-seal-key.ts): said before the choice. -->
            <p class="context-sub">Sign in with a passkey, or create a free account with one. Your private receipt is saved into it.</p>
          {:else if loginRequest.context === "checkout"}
            <!-- The buying flow's one line (owner, 2026-11-25): never passkey, receipt, keys or private. -->
            <p class="context-sub">Sign in to save this ticket to your WoCo account.</p>
          {:else if organiserSignIn}
            <!-- "New here?" is the sheet's own Create button now. -->
            <p class="context-sub">Organisers sign in with a passkey.</p>
          {/if}
        </div>
        <button class="close-btn" onclick={close} aria-label="Close">
          &times;
        </button>
      </header>

      {#if offCanonicalHost}
        <p class="notice" role="status">
          Accounts live on WoCo's main address — sign in there and this page opens with you.
        </p>
        <a class="btn btn--primary signin-elsewhere" href={signInHereUrl}>Sign in on woco.eth.limo</a>
      {/if}

      {#if notice && !authing}
        <p class="notice" role="status">{notice}</p>
      {/if}

      {#if failure && !authing}
        <div class="notice notice--failure" role="alert">
          {#key failure}
            <SignInFailureDetails {failure} />
          {/key}
        </div>
      {/if}

      {#if authing && sceneShown}
        {@const c = sceneCopy[authing]}
        <div class="scene" role="status" aria-live="polite">
          <div class="stamp" aria-hidden="true">
            <span class="ring"></span>
            <span class="ring ring--late"></span>
            <div class="glyph">
              {#if authing === "passkey"}
                <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M17.81 4.47c-.08 0-.16-.02-.23-.06C15.66 3.42 14 3 12.01 3c-1.98 0-3.86.47-5.57 1.41-.24.13-.54.04-.68-.2-.13-.24-.04-.55.2-.68C7.82 2.52 9.86 2 12.01 2c2.13 0 3.99.47 6.03 1.52.25.13.34.43.21.67-.09.18-.26.28-.44.28zM3.5 9.72a.499.499 0 0 1-.25-.93C5.45 7.33 8.34 6.25 12 6.25c3.67 0 6.56 1.08 8.75 2.54.23.16.29.48.13.71-.16.23-.48.29-.71.13C18.14 8.31 15.36 7.25 12 7.25c-3.35 0-6.13 1.06-8.25 2.34-.08.09-.16.13-.25.13zM12 22c-1.23 0-2.4-.32-3.37-.96-.13-.09-.21-.23-.21-.39 0-.16.07-.32.21-.41l.66-.45a.678.678 0 0 1 .68-.03c.65.37 1.33.56 2.03.56 2.37 0 4.3-2.07 4.3-4.61 0-2.55-1.93-4.61-4.3-4.61-2.33 0-4.29 2.02-4.3 4.53v.08c-.01.53-.19 1.88-1.3 3.48-.07.1-.18.16-.3.18h-.02c-.12 0-.24-.05-.31-.15A8.24 8.24 0 0 1 4 14.35C4 9.73 7.59 6 12 6s8 3.73 8 8.35S16.41 22 12 22zM7.33 15.63c-.56 0-1.01-.49-1.01-1.09 0-.6.45-1.09 1.01-1.09.56 0 1.01.49 1.01 1.09 0 .6-.45 1.09-1.01 1.09z" fill="currentColor"/>
                </svg>
              {:else if authing === "email"}
                <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <rect x="3" y="5" width="18" height="14" rx="1.5" stroke="currentColor" stroke-width="1.6"/>
                  <path d="m4 7 8 6 8-6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              {:else if authing === "coinbase"}
                <svg viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <circle cx="16" cy="16" r="13" stroke="currentColor" stroke-width="1.8"/>
                  <path d="M16 22.667a6.667 6.667 0 1 1 6.553-7.94.667.667 0 0 1-.655.793h-3.45a.667.667 0 0 1-.61-.4 2.667 2.667 0 1 0 0 2.16c.107-.243.35-.4.61-.4h3.45c.418 0 .733.378.655.793A6.667 6.667 0 0 1 16 22.667Z" fill="currentColor"/>
                </svg>
              {:else}
                <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18a2 2 0 0 1 2 2v.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
                  <rect x="4" y="7" width="16" height="12" rx="2" stroke="currentColor" stroke-width="1.6"/>
                  <circle cx="16" cy="13" r="1.25" fill="currentColor"/>
                </svg>
              {/if}
            </div>
          </div>
          <p class="scene-eyebrow">{c.name}</p>
          <p class="scene-copy">{stage === "finalizing" ? c.finalizing : c.waiting}</p>
          {#if authing === "passkey" && creatingPasskey && organiserSignIn}
            <!-- Said while the account is made, not to every organiser signing in. -->
            <p class="scene-note">{ORGANISER_NEW_PASSKEY_NOTE}</p>
          {/if}
        </div>
      {/if}

      <!-- Not rendered off the canonical host: on a name host every method ends
           at a session the server refuses, and anywhere else it ends at the wrong
           account, so the redirect above is the only honest sign-in. -->
      {#if !offCanonicalHost}
      <div class="options" class:offstage={sceneShown}>
        <!-- Hidden rather than unmounted on the wallet screen, so a passkey
             error or the create-account offer is still there on the way back. -->
        <div class="methods" class:offstage={view !== "main"}>
          {#if inAppBrowser === undefined || hint === null}
            <!-- The in-app check or the device hint has not answered yet: nothing to flash. -->
          {:else if inAppBrowser}
            <!-- An app's built-in browser: the way out comes first and alone.
                 Passkeys are not offered - the ceremony is refused before any
                 sheet there (#841) - and the Google / email sign-in is a second
                 choice whose wait is bounded (web3auth-signin-wait.ts). -->
            {#await import("./InAppBrowserNotice.svelte") then { default: InAppBrowserNotice }}
              <InAppBrowserNotice found={inAppBrowser} />
            {/await}
            {#if receiptSignIn}
              <p class="in-app-invite">Receipts are kept in accounts with a passkey, which this browser can't create. Open the Keep my receipt link from your ticket email in your browser.</p>
            {:else if !organiserSignIn}
              <div class="group-label"><span>Or try here anyway</span></div>
              <Web3AuthLogin
                oncomplete={handleComplete}
                onstart={() => start("email")}
                onsettle={settle}
                inApp={inAppBrowser}
                onexpand={() => (view = "email")}
              />
            {:else}
              <p class="in-app-invite">Organiser accounts use a passkey, which this browser can't create. Open WoCo in your browser to continue.</p>
            {/if}
          {:else}
          <PasskeyLogin
            organiser={organiserSignIn}
            {sheet}
            oncomplete={handleComplete}
            onstart={(mode) => start("passkey", mode === "create")}
            onsettle={settle}
            onlink={() => { close(); navigate("/link"); }}
            oncode={RECOVERY_CODE_RAIL ? () => { close(); navigate("/recovery-code"); } : undefined}
          >
            <!-- Placed by PasskeyLogin right under its own button: the two main ways in, together. -->
            {#snippet alternative()}
              <!-- Organising needs a passkey account (#746 step 5): an organiser sign-in offers no other way in. -->
              {#if !organiserSignIn}
                <!-- Kept on the receipt sheet (every passkey refusal points "below" to it), never promoted there. -->
                <Web3AuthLogin oncomplete={handleComplete} onstart={() => start("email")} onsettle={settle} inApp={null} lastUsed={sheet === "email" && !receiptSignIn} onexpand={() => (view = "email")} />
                {#if receiptSignIn}
                  <p class="receipt-note">With email or social sign-in, your receipt stays in your ticket email.</p>
                {/if}
              {/if}
            {/snippet}
          </PasskeyLogin>

          {#if !organiserSignIn && !receiptSignIn}
            {#if FEATURES.walletLoginAllowed}
              <div class="wallet-door">
                <span>Already use a crypto wallet?</span>
                <button type="button" class="text-btn" onclick={() => (view = "wallet")}>
                  Connect it <span aria-hidden="true">→</span>
                </button>
              </div>
            {/if}
          {/if}
          {/if}
        </div>

        {#if view === "email"}
          <div class="methods">
            <button type="button" class="text-btn back-btn" onclick={() => (view = "main")} use:focusOnMount>
              <span aria-hidden="true">←</span> All sign-in options
            </button>
            <Web3AuthLogin panel oncomplete={handleComplete} onstart={() => start("email")} onsettle={settle} inApp={inAppBrowser ?? null} />
          </div>
        {/if}

        {#if view === "wallet"}
          <div class="methods">
            <button type="button" class="text-btn back-btn" onclick={() => (view = "main")} use:focusOnMount>
              <span aria-hidden="true">←</span> All sign-in options
            </button>

            {#if FEATURES.walletLoginAllowed}
              <WalletLogin oncomplete={handleComplete} onstart={() => start("wallet")} onsettle={settle} />
            {/if}

            {#if FEATURES.coinbaseLoginAllowed}
              <CoinbaseLogin oncomplete={handleComplete} onstart={() => start("coinbase")} onsettle={settle} />
            {/if}

            <div class="group-label"><span>Coming soon</span></div>

            <ZupassLogin />
          </div>
        {/if}
      </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.6);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
    animation: backdrop-in 0.12s ease-out;
  }

  .modal {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1.5rem;
    min-width: 320px;
    max-width: 400px;
    width: 90vw;
    max-height: 90svh;
    overflow-y: auto;
    animation: modal-in 0.16s cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  @keyframes backdrop-in {
    from { opacity: 0; }
  }

  @keyframes modal-in {
    from {
      opacity: 0;
      transform: translateY(6px) scale(0.98);
    }
  }

  header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 1.5rem;
    padding-bottom: 1rem;
    border-bottom: 1px solid var(--border);
  }

  /* A phone: less frame, so both main buttons sit high. After
     .modal and header, so it overrides both. */
  @media (max-width: 420px) {
    .modal {
      padding: 1.25rem 1rem;
    }

    header {
      margin-bottom: 1rem;
      padding-bottom: 0.75rem;
    }
  }

  .modal-heading {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  h2 {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 700;
    color: var(--text);
    letter-spacing: -0.025em;
  }

  .context-sub {
    margin: 0.25rem 0 0;
    font-size: 0.75rem;
    color: var(--text-muted);
    line-height: 1.4;
    max-width: 28ch;
  }

  .notice {
    margin: 0 0 1rem;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: var(--radius-sm);
    background: var(--accent-subtle);
    font-size: 0.8125rem;
    line-height: 1.45;
    color: var(--text-secondary);
  }

  .notice--failure {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }

  /* Layout only — .btn/.btn--primary carry the appearance, from app.css. */
  .signin-elsewhere {
    display: flex;
    width: 100%;
  }

  .close-btn {
    color: var(--text-dim);
    font-size: 1.25rem;
    line-height: 1;
    transition: color var(--transition);
    flex-shrink: 0;
    padding: 0.125rem;
  }

  .close-btn:hover {
    color: var(--text);
  }

  /* ------------------------------------------------------------------ */
  /* Authenticating scene — the stamp                                    */
  /* ------------------------------------------------------------------ */

  .scene {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.375rem;
    padding: 1.75rem 0 1.25rem;
    animation: scene-in 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  @keyframes scene-in {
    from {
      opacity: 0;
      transform: scale(0.96);
    }
  }

  .stamp {
    position: relative;
    width: 140px;
    height: 140px;
    display: grid;
    place-items: center;
    margin-bottom: 0.75rem;
  }

  .ring {
    position: absolute;
    inset: 22px;
    border: 1.5px solid var(--accent);
    border-radius: 50%;
    opacity: 0;
    animation: ring-pulse 1.8s cubic-bezier(0.2, 0.6, 0.3, 1) infinite;
  }

  .ring--late {
    animation-delay: 0.9s;
  }

  @keyframes ring-pulse {
    0% {
      transform: scale(0.78);
      opacity: 0.8;
    }
    100% {
      transform: scale(1.42);
      opacity: 0;
    }
  }

  .glyph {
    width: 72px;
    height: 72px;
    border-radius: var(--radius-lg);
    background: var(--accent-subtle);
    border: 1px solid var(--accent);
    display: grid;
    place-items: center;
    color: var(--accent-text);
    animation: glyph-breathe 1.8s ease-in-out infinite;
  }

  .glyph svg {
    width: 34px;
    height: 34px;
  }

  @keyframes glyph-breathe {
    0%,
    100% {
      transform: scale(1);
    }
    50% {
      transform: scale(1.045);
    }
  }

  .scene-eyebrow {
    margin: 0;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--accent-text);
  }

  .scene-copy {
    margin: 0;
    color: var(--text-secondary);
    font-size: 0.9rem;
    line-height: 1.5;
    text-align: center;
    max-width: 30ch;
  }

  .scene-note {
    margin: 0.5rem 0 0;
    max-width: 34ch;
    font-size: 0.8125rem;
    line-height: 1.45;
    text-align: center;
    color: var(--text-secondary);
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .modal,
    .scene {
      animation: none;
    }
    .ring {
      animation: none;
      opacity: 0.3;
      transform: scale(1.1);
    }
    .glyph {
      animation: none;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Method picker                                                        */
  /* ------------------------------------------------------------------ */

  .options {
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
  }

  /* Children stay mounted while the scene plays so their state (Coinbase's
     two-step progress, error text) survives the round-trip. */
  .options.offstage,
  .methods.offstage {
    display: none;
  }

  .methods {
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
  }

  .text-btn {
    font-family: var(--font-body);
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-secondary);
    background: none;
    border: none;
    padding: 0.25rem 0;
    cursor: pointer;
    transition: color var(--transition);
  }

  .text-btn:hover {
    color: var(--accent-text);
  }

  /* The way in to wallets: present for anyone who looks for it, quiet enough
     that nobody else reads it as a step they are missing. */
  .wallet-door {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: center;
    gap: 0.25rem 0.5rem;
    margin-top: 0.25rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border);
    font-size: 0.8125rem;
    color: var(--text-muted);
  }

  .back-btn {
    align-self: flex-start;
    margin-top: -0.5rem;
  }

  .in-app-invite {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--text-secondary);
    text-align: center;
  }

  .receipt-note {
    margin: 0.75rem 0 0;
    font-size: 0.75rem;
    color: var(--text-muted);
    text-align: center;
    line-height: 1.4;
  }

  .group-label {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    margin-top: 0.25rem;
    color: var(--text-dim);
    font-family: var(--font-mono);
    font-size: 0.625rem;
    text-transform: uppercase;
    letter-spacing: 0.1em;
  }

  .group-label::before,
  .group-label::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
  }
</style>
