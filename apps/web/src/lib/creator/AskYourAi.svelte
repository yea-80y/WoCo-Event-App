<script lang="ts">
  /** What to say to one's own AI so that it answers with a link WoCo can open. */
  interface Props { about: "event" | "website" }
  let { about }: Props = $props();

  const ask = $derived(`Read woco.eth.limo/ai.txt, then ${about === "event" ? "prepare my event" : "make my website"}. Ask me what you need first.`);
  let copied = $state(false);
</script>

<p>
  To have Claude, ChatGPT or another AI {about === "event" ? "prepare" : "design"} it, tell it: “{ask}”
  <button type="button" onclick={() => void navigator.clipboard.writeText(ask).then(() => { copied = true; }, () => {})}>{copied ? "Copied" : "Copy"}</button>
</p>

<style>
  p { margin: 0; font-size: 0.8125rem; line-height: 1.5; color: var(--text-secondary); }
  button { padding: 0 0.25rem; font-size: inherit; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }
</style>
