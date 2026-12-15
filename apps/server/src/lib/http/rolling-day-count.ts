/**
 * Last-24-hour totals for `/api/health`, in per-minute buckets (bounded memory: at most 1,440
 * buckets). Moved out of `zerodev/upgrade-intents.ts` so the Safe sponsorship (Phase 4) shares it
 * with the Kernel policy it replaces.
 */

const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

class RollingDayBuckets<T extends number | bigint> {
  private readonly buckets = new Map<number, T>();

  constructor(private readonly zero: T) {}

  protected add(amount: T, now: number): void {
    const m = Math.floor(now / MINUTE_MS);
    this.buckets.set(m, ((this.buckets.get(m) ?? this.zero) as number) + (amount as number) as T);
    this.prune(now);
  }

  protected total(now: number): T {
    this.prune(now);
    let n = this.zero;
    for (const v of this.buckets.values()) n = ((n as number) + (v as number)) as T;
    return n;
  }

  private prune(now: number): void {
    const oldest = Math.floor((now - DAY_MS) / MINUTE_MS);
    for (const m of this.buckets.keys()) if (m <= oldest) this.buckets.delete(m);
  }
}

/** How many things happened in the last 24 h. */
export class RollingDayCount extends RollingDayBuckets<number> {
  constructor() {
    super(0);
  }

  record(now = Date.now()): void {
    this.add(1, now);
  }

  count(now = Date.now()): number {
    return this.total(now);
  }
}

/** A wei amount summed over the last 24 h (spend). */
export class RollingDayWei extends RollingDayBuckets<bigint> {
  constructor() {
    super(0n);
  }

  record(wei: bigint, now = Date.now()): void {
    if (wei > 0n) this.add(wei, now);
  }

  sum(now = Date.now()): bigint {
    return this.total(now);
  }
}
