<script lang="ts">
  /**
   * The website builder's front door (owner 2026-12-15). Websites are for
   * Stripe-verified organisers: the server already refuses every save, logo
   * upload and go-live without it (`routes/sites.ts` websiteStorageRefusal).
   * Asking here, before anything is designed, follows the same up-front rule as
   * the event form and broadcasts, instead of a refusal at Publish after the
   * work is done. The host mounts it per account, so signing in or switching
   * accounts asks Stripe again.
   *
   * The answer goes back through `onverdict`, named with the account this copy
   * was opened for, never through a `bind:` into the host's per-account map: a
   * bind to a key not yet in the map passes `undefined`, which Svelte refuses for
   * a prop with a fallback (props_invalid_value - it crashed the builder for
   * everyone), and a bound setter would file a late Stripe answer under whichever
   * account is signed in when it lands. The account is read once, and the relay
   * is an effect, so a copy that has been replaced reports nothing at all.
   */
  import { untrack } from "svelte";
  import StripeVerifyGate from "../events/StripeVerifyGate.svelte";

  interface Props {
    /** The account this gate asks about ('' = signed out). */
    account: string;
    /** null = still checking · false = not verified · true = charges_enabled. */
    onverdict: (account: string, verified: boolean | null) => void;
  }
  let { account, onverdict }: Props = $props();

  const askedFor = untrack(() => account);
  let verified = $state<boolean | null>(null);
  $effect(() => {
    const answer = verified;
    untrack(() => onverdict(askedFor, answer));
  });
</script>

<div class="screen">
  <header class="header">
    <div class="header-inner">
      <h1 class="title">Your websites</h1>
      <p class="subtitle">Build a website for your events.</p>
    </div>
  </header>

  <main class="main">
    <StripeVerifyGate
      bind:verified
      title="Verify Stripe to build your website"
      sub="Websites are for organisers selling on WoCo, so building one needs a connected, verified Stripe account - the same check as selling tickets. It's free and takes about five minutes."
    />
  </main>
</div>

<style>
  .screen {
    min-height: calc(100vh - 10rem);
    display: flex;
    flex-direction: column;
    background: var(--bg-surface);
  }

  .header {
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
    padding: 2rem 1.5rem 1.5rem;
  }

  .header-inner,
  .main {
    width: 100%;
    max-width: 960px;
    margin: 0 auto;
  }

  .title {
    font-size: clamp(1.5rem, 3vw, 2rem);
    font-weight: 800;
    color: var(--text);
    margin: 0 0 0.25rem;
    letter-spacing: -0.02em;
  }

  .subtitle {
    margin: 0;
    font-size: 0.9375rem;
    color: var(--muted);
  }

  .main {
    flex: 1;
    padding: 2rem 1.5rem 3rem;
    box-sizing: border-box;
  }
</style>
