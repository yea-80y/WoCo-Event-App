<script lang="ts">
  /**
   * Hands the website on screen to somebody else as a link. It is sealed here and the link holds
   * the only key, so whoever has the link has the design, and WoCo cannot read what it keeps.
   */
  import { untrack } from "svelte";
  import type { Site } from "@woco/shared";
  import { SENT_SITE_DAYS } from "@woco/shared/site/sent-site";
  import { turnOffSent } from "../../api/sent-sites.js";
  import { forgetSent, rememberSent, sentLinks, type SentLink } from "./sent-links.js";

  interface Props {
    /** The website as it is now. */
    take: () => Site;
    account: string;
    onclose: () => void;
  }
  let { take, account, onclose }: Props = $props();

  // For as long as it is open it is about the one website it was opened on.
  const site = untrack(() => take());
  const owner = untrack(() => account);
  const name = site.theme.brandName.trim() || "your website";
  let links = $state<SentLink[]>(sentLinks(owner, site.siteId));
  let progress = $state<{ done: number; of: number } | null>(null);
  let problem = $state("");
  let note = $state("");
  let copied = $state("");
  let turningOff = $state("");

  const until = (ts: number) => new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });

  async function make() {
    if (progress) return;
    problem = note = "";
    progress = { done: 0, of: 0 };
    try {
      const { sendNow } = await import("./sent-live.js");
      const sent = await sendNow(site, (done, of) => { progress = { done, of }; });
      const made = { ...sent, at: Date.now() };
      if (!rememberSent(owner, site.siteId, made)) note = "Copy the link now: this browser is out of space and will not remember it.";
      links = [made, ...links];
    } catch (err) {
      problem = err instanceof Error && err.message ? err.message : "This website could not be sent. Please try again.";
    } finally {
      progress = null;
    }
  }

  async function copy(link: string) {
    try {
      await navigator.clipboard.writeText(link);
      copied = link;
    } catch {
      problem = "The link could not be copied. Press and hold it to copy it yourself.";
    }
  }

  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  async function share(link: string) {
    try { await navigator.share({ title: name, url: link }); } catch { /* put away again, or not allowed: the link is on screen */ }
  }

  async function turnOff(l: SentLink) {
    turningOff = l.id;
    problem = "";
    try {
      const res = await turnOffSent(l.id);
      if (!res.ok) throw new Error(res.error);
      forgetSent(owner, site.siteId, l.id);
      links = links.filter((x) => x.id !== l.id);
      note = "That link is off. Nobody can open it any more.";
    } catch (err) {
      problem = err instanceof Error && err.message ? err.message : "The link could not be turned off. Please try again.";
    } finally {
      turningOff = "";
    }
  }

  function modal(node: HTMLDialogElement) {
    node.showModal();
    return { destroy: () => node.close() };
  }
  /** Closing half way would leave a link nobody has. */
  const close = () => { if (!progress) onclose(); };
</script>

<dialog class="sheet" use:modal aria-labelledby="send-heading" oncancel={(e) => { e.preventDefault(); close(); }} onclick={(e) => { if (e.target === e.currentTarget) close(); }}>
  <div class="inner">
    <header>
      <h2 id="send-heading">Send {name} to someone</h2>
      <button type="button" class="x" onclick={close} disabled={!!progress} aria-label="Close">✕</button>
    </header>

    <p>They get a link that opens this design with the photos already in. They can change anything, and publish it from their own account. You keep your copy.</p>
    <p class="small">Your WoCo events, your domain and your contact email don't go with it. Anyone who has the link can open the design, so send it only to them.</p>

    {#each links as l (l.id)}
      <div class="link">
        <input readonly value={l.link} aria-label="Link to {name}" onfocus={(e) => e.currentTarget.select()} />
        <div class="does">
          <button type="button" class="btn btn--primary" onclick={() => copy(l.link)}>{copied === l.link ? "Copied" : "Copy link"}</button>
          {#if canShare}<button type="button" class="btn btn--ghost" onclick={() => share(l.link)}>Share</button>{/if}
          <button type="button" class="off" disabled={turningOff === l.id} onclick={() => turnOff(l)}>{turningOff === l.id ? "Turning off…" : "Turn this link off"}</button>
        </div>
        <p class="small">Works until {until(l.until)}. It shows the website as it was when you made the link.</p>
      </div>
    {/each}

    {#if note}<p role="status">{note}</p>{/if}
    {#if problem}<p class="problem" role="alert">{problem}</p>{/if}

    {#if progress}
      <p role="status">{progress.of > 0 && progress.done < progress.of ? `Sending photo ${progress.done + 1} of ${progress.of}…` : "Making the link…"} Keep this open.</p>
    {:else}
      <div class="does">
        <button type="button" class="btn {links.length > 0 ? 'btn--ghost' : 'btn--primary'}" onclick={make}>{links.length > 0 ? "Make a new link" : "Make the link"}</button>
        {#if links.length === 0}<span class="small">It works for {SENT_SITE_DAYS} days.</span>{/if}
      </div>
    {/if}
  </div>
</dialog>

<style>
  .sheet {
    width: min(32rem, calc(100vw - 2rem)); max-height: calc(100dvh - 2rem); padding: 0; overflow: auto;
    color: var(--text); background: var(--bg-surface); border: 1px solid var(--border); border-radius: var(--radius-md);
  }
  .sheet::backdrop { background: rgb(0 0 0 / 0.55); }
  .inner { display: flex; flex-direction: column; gap: 0.875rem; padding: 1.25rem; font-size: 0.9375rem; line-height: 1.5; }
  header { display: flex; align-items: flex-start; gap: 1rem; }
  h2 { flex: 1; min-width: 0; margin: 0; font-size: 1.125rem; font-weight: 700; overflow-wrap: anywhere; }
  p { margin: 0; color: var(--text-secondary); }
  .small { font-size: 0.8125rem; color: var(--text-muted); }
  .x { width: 2.75rem; height: 2.75rem; margin: -0.625rem -0.75rem 0 0; color: var(--text-muted); }
  .link { display: flex; flex-direction: column; gap: 0.625rem; padding: 0.875rem; border: 1px solid var(--border); border-radius: var(--radius-sm); }
  input {
    width: 100%; box-sizing: border-box; padding: 0.625rem 0.75rem; font: inherit; font-size: 0.8125rem; color: var(--text);
    text-overflow: ellipsis; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm);
  }
  .does { display: flex; flex-wrap: wrap; align-items: center; gap: 0.625rem; }
  .off { min-height: 2.75rem; padding: 0 0.25rem; font-size: 0.875rem; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }
  .off:disabled { opacity: 0.6; }
  .problem { color: var(--warning); }
</style>
