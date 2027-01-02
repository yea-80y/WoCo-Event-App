<script lang="ts">
  /** The email a link holds, to read before the composer can open: signed out, locked, or not verified yet. */
  import type { PreparedEmail } from "@woco/shared/marketing/email-link";
  import { dayOf } from "./email-checks.js";
  import type { SentEmail } from "./email-drafts.js";

  interface Props { email: PreparedEmail; signedIn: boolean; sent: SentEmail | null }
  let { email, signedIn, sent }: Props = $props();
</script>

<section aria-labelledby="as-written-heading">
  <h3 id="as-written-heading">The email in your link</h3>
  <p class="note">
    {#if sent}You have already pressed Send on this email, on {dayOf(sent.at)}.
    {:else if signedIn}Nothing has been sent. It is kept on this device, and what you need to do before sending it is below.
    {:else}Nothing has been sent. Sign in to change it, send yourself a test, and send it.{/if}
  </p>
  <dl>
    {#if email.from}<div><dt>From</dt><dd>{email.from}</dd></div>{/if}
    {#if email.subject}<div><dt>Subject</dt><dd>{email.subject}</dd></div>{/if}
    {#if email.event}<div><dt>Event</dt><dd>{email.event}</dd></div>{/if}
  </dl>
  {#if email.message}<p class="words">{email.message}</p>{/if}
</section>

<style>
  section { display: flex; flex-direction: column; gap: 0.625rem; padding: 1rem 1.25rem; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--bg-surface); }
  h3 { margin: 0; font-size: 0.9375rem; font-weight: 700; color: var(--text); }
  .note { margin: 0; font-size: 0.8125rem; line-height: 1.5; color: var(--text-secondary); }
  dl { margin: 0; display: grid; gap: 0.25rem; font-size: 0.875rem; }
  dl div { display: flex; gap: 0.625rem; }
  dt { flex: none; width: 3.75rem; color: var(--text-muted); }
  dd { margin: 0; min-width: 0; color: var(--text); overflow-wrap: anywhere; }
  .words { margin: 0; padding-top: 0.625rem; border-top: 1px solid var(--border); font-size: 0.9375rem; line-height: 1.6; color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
