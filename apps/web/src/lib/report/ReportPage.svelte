<script lang="ts">
  /**
   * `#/report/:kind/:id` - report an event, a website or a profile; `#/report` for anything else,
   * a complaint about WoCo included. Opened from public pages by people with no account, so it
   * asks for nothing it does not need and works with a keyboard and a screen reader.
   */
  import {
    parseContentReport, parseReportTarget, REPORT_MAX_DETAILS, REPORT_MAX_LINK, REPORT_REASONS, SUPPORT_EMAIL,
    type IntimateReporter,
  } from "@woco/shared";
  import { post } from "../api/http.js";
  import { routeHref } from "../router/router.svelte.js";

  interface Props {
    kind: string;
    id: string;
  }
  let { kind, id }: Props = $props();

  // A broken link still opens a form that works: it asks what the report is about.
  const target = $derived(parseReportTarget(kind, id) ?? { kind: "other" as const });
  const heading = $derived(
    { event: "Report this event", site: "Report this website", profile: "Report this profile", other: "Report something or complain" }[target.kind],
  );

  let reason = $state("");
  let reporter = $state<IntimateReporter | "">("");
  let declared = $state(false);
  let link = $state("");
  let details = $state("");
  let email = $state("");

  let sending = $state(false);
  let error = $state("");
  let sent = $state<{ reference: string; dueHours: number } | null>(null);

  const body = $derived({ target, reason, details, link, email, ...(reporter ? { reporter } : {}), ...(declared ? { declared } : {}) });
  const forSubject = $derived(reason === "intimate" && (reporter === "subject" || reporter === "behalf"));

  $effect(() => { window.scrollTo(0, 0); });

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (sending) return;
    error = "";
    const parsed = parseContentReport(body);
    if (!parsed.ok) { error = parsed.error; return; }
    sending = true;
    try {
      const resp = await post<{ reference: string; dueHours: number }>("/api/reports", parsed.report, undefined, { timeoutMs: 30_000 });
      if (resp.ok && resp.data) {
        sent = resp.data;
        window.scrollTo(0, 0);
      } else {
        error = resp.error ?? `Your report was not sent. Try again, or email ${SUPPORT_EMAIL}.`;
      }
    } catch {
      error = `We could not confirm your report arrived. Try again, or email ${SUPPORT_EMAIL}.`;
    } finally {
      sending = false;
    }
  }
</script>

<svelte:head><title>{heading} - WoCo</title></svelte:head>

<main class="report">
  <a class="back" href={routeHref("/")}>WoCo</a>

  {#if sent}
    <h1 role="status">We have your report</h1>
    <p>Your reference is <strong class="ref">{sent.reference}</strong>. Keep it in case you want to add something or ask about it.</p>
    <p>We will look at it within {sent.dueHours <= 24 ? "24 hours" : "7 days"}.
      {email.trim() ? "We will email you what we decide." : `You left no email address, so we can't write to you. To hear what we decide, email ${SUPPORT_EMAIL} with your reference.`}</p>
    <p class="quiet">If you disagree with what we decide, reply or email {SUPPORT_EMAIL} and we will look at it again.</p>
  {:else}
    <h1>{heading}</h1>
    <p>You don't need an account and you don't have to give your name. We don't tell anyone who reported them.</p>
    <p class="danger">If someone is in danger now, call 999.</p>

    <form onsubmit={submit} novalidate>
      <fieldset>
        <legend>What is wrong?</legend>
        {#each REPORT_REASONS as r (r.id)}
          <label class="choice"><input type="radio" name="reason" value={r.id} bind:group={reason} /> <span>{r.label}</span></label>
        {/each}
      </fieldset>

      {#if reason === "child-abuse"}
        <p class="note">Don't save, copy or send the image to anyone, including us. You can also report it to the
          <a href="https://report.iwf.org.uk/" target="_blank" rel="noopener noreferrer">Internet Watch Foundation</a>.</p>
      {:else if reason === "intimate"}
        <fieldset>
          <legend>Is the image of you?</legend>
          <label class="choice"><input type="radio" name="reporter" value="subject" bind:group={reporter} /> <span>Yes</span></label>
          <label class="choice"><input type="radio" name="reporter" value="behalf" bind:group={reporter} /> <span>No, I'm acting for the person in it</span></label>
          <label class="choice"><input type="radio" name="reporter" value="other" bind:group={reporter} /> <span>No, I came across it</span></label>
        </fieldset>
        {#if forSubject}
          <label class="choice"><input type="checkbox" bind:checked={declared} />
            <span>I'm making this report in good faith, and it is true as far as I know.</span></label>
          <p class="note">With that ticked and an email address below, the law gives us at most 48 hours to take the image down.
            Please don't send us the image. The <a href="https://revengepornhelpline.org.uk/" target="_blank" rel="noopener noreferrer">Revenge Porn Helpline</a>
            can help with other websites. If the person is under 18, choose the first reason instead.</p>
        {/if}
      {/if}

      {#if target.kind === "other"}
        <label class="field" for="report-link">Link to it, if there is one</label>
        <input id="report-link" type="text" inputmode="url" autocomplete="off" maxlength={REPORT_MAX_LINK} bind:value={link} />
      {/if}

      <label class="field" for="report-details">Tell us more</label>
      <p class="hint" id="report-details-hint">What it says or shows, and where on the page it is.</p>
      <textarea id="report-details" rows="5" maxlength={REPORT_MAX_DETAILS} aria-describedby="report-details-hint" bind:value={details}></textarea>

      <label class="field" for="report-email">Your email address (optional)</label>
      <p class="hint" id="report-email-hint">Only so we can tell you what we decide.
        <a href={routeHref("/legal/privacy")} target="_blank" rel="noopener noreferrer">How we use it</a></p>
      <input id="report-email" type="email" autocomplete="email" aria-describedby="report-email-hint" bind:value={email} />

      <p class="error" role="alert">{error}</p>
      <button class="btn btn--primary" type="submit" disabled={sending}>{sending ? "Sending…" : "Send report"}</button>
    </form>
  {/if}
</main>

<style>
  .report {
    max-width: 620px;
    margin: 0 auto;
    padding: 1.5rem 1.25rem 5rem;
    line-height: 1.55;
  }
  .back { font-size: 0.875rem; color: var(--text-muted); }
  h1 { font-size: 1.75rem; line-height: 1.2; margin: 1.25rem 0 0.75rem; }
  p { margin: 0 0 0.75rem; color: var(--text-secondary); }
  .danger { color: var(--text); font-weight: 600; }
  .quiet { color: var(--text-muted); font-size: 0.9375rem; }
  .ref { color: var(--text); letter-spacing: 0.04em; }

  fieldset { border: 0; padding: 0; margin: 1.5rem 0 0; min-width: 0; }
  legend, .field { display: block; font-weight: 600; color: var(--text); padding: 0; margin: 0 0 0.25rem; }
  .field { margin-top: 1.5rem; }
  .hint { font-size: 0.875rem; color: var(--text-muted); margin: 0 0 0.375rem; }

  .choice {
    display: flex;
    gap: 0.75rem;
    align-items: flex-start;
    padding: 0.625rem 0;
    color: var(--text);
    cursor: pointer;
  }
  fieldset .choice { border-bottom: 1px solid var(--border); }
  .choice input { flex: none; width: 1.125rem; height: 1.125rem; margin: 0.1875rem 0 0; accent-color: var(--accent); }

  .note {
    margin: 0.875rem 0 0;
    padding-left: 0.875rem;
    border-left: 3px solid var(--accent);
    font-size: 0.9375rem;
  }
  .note a, .hint a { color: var(--accent-text); }

  textarea, input[type="text"], input[type="email"] { width: 100%; }
  .error { color: var(--error); min-height: 1.5rem; margin: 1rem 0 0.5rem; }
</style>
