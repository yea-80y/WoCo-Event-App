<script lang="ts">
  /** Starting a website or an email from one's own AI: what to tell it, and a place for its link where tapping it does not work. */
  import { preparedLinkIn } from "@woco/shared/ai/prepared-link";
  import { navigate } from "../router/router.svelte.js";
  import AskYourAi from "./AskYourAi.svelte";

  interface Props { about: "website" | "email" }
  let { about }: Props = $props();

  let pasted = $state("");
  let problem = $state("");

  function open(text: string): boolean {
    const link = preparedLinkIn(text);
    problem = !link ? "There is no WoCo link in that. Ask your AI for the whole link and paste it here." : "broken" in link ? link.broken : "";
    if (!link || "broken" in link) return false;
    pasted = "";
    navigate(link.to);
    return true;
  }

  // A whole message pasted into one line loses its line breaks, and with them where the link ends.
  function onPaste(e: ClipboardEvent) {
    if (open(e.clipboardData?.getData("text") ?? "")) e.preventDefault();
  }
</script>

<section aria-labelledby="ai-heading">
  <h2 id="ai-heading">Have your own AI {about === "email" ? "write" : "design"} it</h2>
  <AskYourAi {about} />
  <form onsubmit={(e) => { e.preventDefault(); if (pasted.trim()) open(pasted); }}>
    <input type="text" placeholder="Or paste the link it gave you" aria-label="{about === "email" ? "Email" : "Website"} link from your AI" bind:value={pasted} oninput={(e) => { if (!(e instanceof InputEvent && e.inputType === "insertFromPaste")) problem = ""; }} onpaste={onPaste} />
    <button type="submit" disabled={!pasted.trim()}>Open</button>
  </form>
  {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
</section>

<style>
  section {
    display: flex; flex-direction: column; gap: 0.625rem; padding: 1rem;
    border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-surface);
  }
  h2 { margin: 0; font-size: 0.9375rem; font-weight: 700; color: var(--text); }
  form { display: flex; gap: 0.5rem; }
  input {
    flex: 1; min-width: 0; padding: 0.5rem 0.75rem; font: inherit; font-size: 0.875rem; color: var(--text);
    background: var(--bg-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm);
  }
  input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  form button { padding: 0.5rem 1rem; font-size: 0.875rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }
  form button:disabled { opacity: 0.5; }
  .problem { margin: 0; font-size: 0.8125rem; color: var(--warning); }
</style>
