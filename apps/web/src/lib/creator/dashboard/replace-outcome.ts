export interface ReplaceResult {
  sentTo: string;
  tickets: number;
  /** Not finished yet: the server keeps going. */
  pending: number;
  /** Replaced, but the email failed: listed at the top of the dashboard. */
  notSent: number;
  /** Could not be started: these still work on their old code. */
  notStarted: number;
}

/** What the organiser is told once a replacement was accepted. */
export function replaceOutcome(r: ReplaceResult): string {
  const n = (k: number) => (k === 1 ? "1 ticket" : `${k} tickets`);
  const done = r.tickets - r.pending - r.notSent;
  return [
    done > 0 ? `${n(done)} sent to ${r.sentTo}. The old ${done === 1 ? "ticket no longer works" : "tickets no longer work"}.` : "",
    r.notSent > 0
      ? `${n(r.notSent)} replaced, but the email to ${r.sentTo} failed. The old ${r.notSent === 1 ? "ticket no longer works" : "tickets no longer work"}. Send ${r.notSent === 1 ? "it" : "them"} again from the top of this page.`
      : "",
    r.pending > 0 ? `${n(r.pending)} still being replaced - ${r.pending === 1 ? "it" : "they"} will be sent to ${r.sentTo} shortly.` : "",
    r.notStarted > 0 ? `${n(r.notStarted)} couldn't be replaced and still ${r.notStarted === 1 ? "works" : "work"} as before. Try again shortly.` : "",
  ].filter(Boolean).join(" ");
}
