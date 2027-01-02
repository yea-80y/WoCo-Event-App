<script lang="ts">
  /** What to say to one's own AI so that it answers with a link WoCo can open. */
  interface Props { about: "event" | "website" | "email" }
  let { about }: Props = $props();

  const JOBS = {
    event: { page: "ai.txt", ask: "prepare my event", does: "prepare" },
    website: { page: "ai.txt", ask: "make my website", does: "design" },
    email: { page: "email.txt", ask: "write an email to my customers", does: "write" },
  } as const;
  const job = $derived(JOBS[about]);
  const ask = $derived(`Read woco.eth.limo/${job.page}, then ${job.ask}. Ask me what you need first.`);
  let copied = $state(false);
</script>

<p>
  To have Claude, ChatGPT or another AI {job.does} it, tell it: “{ask}”
  <button type="button" onclick={() => void navigator.clipboard.writeText(ask).then(() => { copied = true; }, () => {})}>{copied ? "Copied" : "Copy"}</button>
</p>

<style>
  p { margin: 0; font-size: 0.8125rem; line-height: 1.5; color: var(--text-secondary); }
  button { padding: 0 0.25rem; font-size: inherit; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }
</style>
