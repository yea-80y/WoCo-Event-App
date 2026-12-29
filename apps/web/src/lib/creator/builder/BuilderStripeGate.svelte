<script lang="ts">
  /**
   * The website builder's Stripe notice. Anyone may design (owner 2026-12-28); saving to
   * WoCo, photo uploads and going live need a Stripe-verified organiser, which the server
   * checks on every one (`routes/sites.ts` websiteStorageRefusal). Said while they design,
   * so nobody first hears of it at Publish. Nothing shows while the answer is on its way.
   * The host mounts it per account, so signing in or switching accounts asks Stripe again.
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

<div class="notice" hidden={verified === null}>
  <StripeVerifyGate
    bind:verified
    title="Design your website now. Verify Stripe to publish it."
    sub="Your design is saved on this device only until then. Verifying is free and takes about five minutes."
    reason="Publishing a website needs a verified Stripe account. Your design is saved on this device."
    signedOutSub="Your design is saved on this device only. Sign in and verify Stripe when you're ready to publish."
  />
</div>

<style>
  .notice {
    padding: 0.625rem 1rem;
    background: var(--bg-surface);
    border-bottom: 1px solid var(--border);
  }
</style>
