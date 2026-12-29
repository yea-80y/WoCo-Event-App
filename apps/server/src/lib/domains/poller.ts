import { getAllActiveDomains, runDomainCheck } from "./service.js";

const POLL_INTERVAL_MS = 15 * 60_000; // 15 minutes
/** A few at a time: each check is a DNS round and, when the records are right, one TLS handshake with our own front. */
const CONCURRENCY = 4;

/**
 * Every active domain, live ones too: an organiser who points a live domain away should see it stop reading live,
 * and one still waiting hears by email the first time it works (service.ts `runDomainCheck`).
 */
export async function pollDomainsOnce(): Promise<void> {
  let domains: Awaited<ReturnType<typeof getAllActiveDomains>>;
  try {
    domains = await getAllActiveDomains();
  } catch (err) {
    console.warn("[domains/poller] failed to load domains:", err);
    return;
  }
  const queue = domains.map((d) => d.hostname);
  const worker = async () => {
    for (let h = queue.shift(); h !== undefined; h = queue.shift()) {
      try {
        const r = await runDomainCheck(h, { force: true });
        if (r?.live) console.log(`[domains/poller] live: ${h}`);
      } catch (err) {
        console.warn(`[domains/poller] check failed for ${h}:`, err instanceof Error ? err.message : err);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startDomainPoller(): void {
  if (timer) return;
  // First run after a short delay to let the server finish booting
  setTimeout(() => pollDomainsOnce().catch((e) => console.warn("[domains/poller] tick error:", e)), 30_000);
  timer = setInterval(
    () => pollDomainsOnce().catch((e) => console.warn("[domains/poller] tick error:", e)),
    POLL_INTERVAL_MS,
  );
}

export function stopDomainPoller(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
