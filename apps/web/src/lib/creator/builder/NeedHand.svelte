<script lang="ts">
  /**
   * Somebody stuck asks us to help: how to reach them, and the website they have so far if they
   * like. What they wrote always goes, whatever becomes of the website.
   */
  import { untrack } from "svelte";
  import { SUPPORT_EMAIL, type Site } from "@woco/shared";
  import { HELP_MAX, HELP_REPLY_HOURS, parseHelpRequest } from "@woco/shared/help/help-request";
  import { askForHelp } from "../../api/help.js";
  import { routeHref } from "../../router/router.svelte.js";

  interface Props {
    /** The website as it is now, when one is open. */
    take?: () => Site;
    onclose: () => void;
  }
  let { take, onclose }: Props = $props();

  const site = untrack(() => take?.() ?? null);
  let name = $state("");
  let phone = $state("");
  let email = $state("");
  let when = $state("");
  let words = $state("");
  let along = $state(true);

  let busy = $state(false);
  let progress = $state<{ done: number; of: number } | null>(null);
  let problem = $state("");
  let sent = $state<{ how: string; website: "came" | "missed" | "none" } | null>(null);
  /** The website, once it has gone: asking again does not send it again. */
  let gone = "";
  let goWithout: () => void = () => {};

  /** Empty when it did not get there, or they would rather not wait for it. */
  async function sendAlong(): Promise<string> {
    if (!site) return "";
    progress = { done: 0, of: 0 };
    const waited = new Promise<string>((r) => { goWithout = () => r(""); });
    const going = (async () => {
      const [{ sendToUs }, { sentSecretIn }] = await Promise.all([import("./sent-live.js"), import("@woco/shared/site/sent-site-keys")]);
      const { link } = await sendToUs(site, (done, of) => { if (progress) progress = { done, of }; });
      return sentSecretIn(link) ?? "";
    })().catch(() => "");
    try {
      return await Promise.race([going, waited]);
    } finally {
      progress = null;
    }
  }

  async function ask(e: SubmitEvent) {
    e.preventDefault();
    if (busy) return;
    problem = "";
    const parsed = parseHelpRequest({ name, phone, email, when, words });
    if (!parsed.ok) { problem = parsed.error; return; }
    busy = true;
    try {
      const wanted = !!site && along;
      if (wanted && !gone) gone = await sendAlong();
      const design = wanted ? gone : "";
      const res = await askForHelp({ ...parsed.request, ...(design ? { design } : wanted ? { designMissed: true } : {}) });
      if (!res.ok) { problem = res.error ?? `Your message was not sent. Try again, or email ${SUPPORT_EMAIL}.`; return; }
      const { phone: number, email: address } = parsed.request;
      sent = {
        how: number && address ? `ring you on ${number} or email you at ${address}` : number ? `ring you on ${number}` : `email you at ${address}`,
        website: !wanted ? "none" : res.data?.website ? "came" : "missed",
      };
    } catch {
      problem = `We could not confirm your message arrived. Try again, or email ${SUPPORT_EMAIL}.`;
    } finally {
      busy = false;
    }
  }

  function modal(node: HTMLDialogElement) {
    node.showModal();
    return { destroy: () => node.close() };
  }
  const close = () => { if (!busy) onclose(); };
  /** A tap beside the form must not throw away what they typed. */
  const typed = $derived(!sent && !!(name || phone || email || when || words));
</script>

<dialog class="sheet" use:modal aria-labelledby="hand-heading" oncancel={(e) => { e.preventDefault(); close(); }} onclick={(e) => { if (e.target === e.currentTarget && !typed) close(); }}>
  <div class="inner">
    <header>
      <h2 id="hand-heading">{sent ? "We have your message" : "Need a hand?"}</h2>
      <button type="button" class="x" onclick={close} disabled={busy} aria-label="Close">✕</button>
    </header>

    {#if sent}
      <p role="status">We'll {sent.how} in less than {HELP_REPLY_HOURS} hours.</p>
      {#if sent.website === "came"}<p>Your website came with it. You still have your copy, and nothing is online until you publish it.</p>
      {:else if sent.website === "missed"}<p>Your website did not come with it. That's fine: we'll sort it out with you.</p>{/if}
      <p class="small">WoCo never asks for your passkey, a code or your card number.</p>
      <div class="does"><button type="button" class="btn btn--primary" onclick={close}>Done</button></div>
    {:else}
      <p>Tell us how to reach you and we'll help you build your website, free. We reply in less than {HELP_REPLY_HOURS} hours.</p>

      <form onsubmit={ask} oninput={() => { problem = ""; }} novalidate>
        <label>Your name <input type="text" autocomplete="name" maxlength={HELP_MAX.name} bind:value={name} disabled={busy} /></label>
        <label>Phone number <input type="tel" autocomplete="tel" maxlength={HELP_MAX.phone} aria-describedby="hand-either" bind:value={phone} disabled={busy} /></label>
        <label>Email address <input type="email" autocomplete="email" maxlength={HELP_MAX.email} aria-describedby="hand-either" bind:value={email} disabled={busy} /></label>
        <p class="small" id="hand-either">One of the two is enough.</p>
        {#if phone.trim()}
          <label>A good time to ring (optional) <input type="text" maxlength={HELP_MAX.when} bind:value={when} disabled={busy} /></label>
        {/if}
        <label>What would you like help with? (optional) <textarea rows="3" maxlength={HELP_MAX.words} bind:value={words} disabled={busy}></textarea></label>
        {#if site}
          <label class="tick"><input type="checkbox" bind:checked={along} disabled={busy} /> <span>Send the website I've made so far, with its photos, so you can work on it</span></label>
        {/if}

        <p class="small">WoCo never asks for your passkey, a code or your card number. <a href={routeHref("/legal/privacy")} target="_blank" rel="noopener">How we use what you tell us</a></p>
        {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
        {#if progress}
          <p role="status">{progress.of > 0 && progress.done < progress.of ? `Sending photo ${progress.done + 1} of ${progress.of}…` : "Sending your website…"}</p>
        {/if}
        <div class="does">
          {#if progress}
            <button type="button" class="btn btn--ghost" onclick={() => goWithout()}>Send my message without it</button>
          {:else}
            <button type="submit" class="btn btn--primary" disabled={busy}>{busy ? "Sending…" : "Ask for help"}</button>
          {/if}
        </div>
      </form>
    {/if}
  </div>
</dialog>

<style>
  .sheet {
    width: min(32rem, calc(100vw - 2rem)); max-height: calc(100dvh - 2rem); padding: 0; overflow: auto;
    color: var(--text); background: var(--bg-surface); border: 1px solid var(--border); border-radius: var(--radius-md);
  }
  .sheet::backdrop { background: rgb(0 0 0 / 0.55); }
  .inner, form { display: flex; flex-direction: column; gap: 0.875rem; }
  .inner { padding: 1.25rem; font-size: 0.9375rem; line-height: 1.5; }
  header { display: flex; align-items: flex-start; gap: 1rem; }
  h2 { flex: 1; min-width: 0; margin: 0; font-size: 1.125rem; font-weight: 700; }
  p { margin: 0; color: var(--text-secondary); overflow-wrap: anywhere; }
  .small { font-size: 0.8125rem; color: var(--text-muted); }
  .small a { color: var(--accent-text); }
  #hand-either { margin-top: -0.5rem; }
  .x { width: 2.75rem; height: 2.75rem; margin: -0.625rem -0.75rem 0 0; color: var(--text-muted); }
  label { display: flex; flex-direction: column; gap: 0.25rem; font-weight: 600; color: var(--text); }
  label input, textarea {
    width: 100%; box-sizing: border-box; padding: 0.625rem 0.75rem; font: inherit; font-weight: 400; font-size: 1rem; color: var(--text);
    background: var(--bg-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm);
  }
  textarea { resize: vertical; }
  .tick { flex-direction: row; align-items: flex-start; gap: 0.75rem; font-weight: 400; cursor: pointer; }
  .tick input { flex: none; width: 1.25rem; height: 1.25rem; margin: 0.125rem 0 0; accent-color: var(--accent); }
  .does { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }
  .problem { color: var(--error); }
</style>
