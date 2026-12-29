/**
 * Removing a passkey moves the account to NEW keys (#186).
 *
 * The removed passkey keeps the identity seed and every generation it was ever given,
 * so whatever the account signs or seals from now on must come from a secret it never
 * sees: a fresh random S_{g+1}, sealed to the remaining passkeys in a new key ring.
 * Because the account's feeds are addressed by their signer, everything readers follow
 * moves to the new signer too.
 *
 *   1. prepare   the list and ring, read from chain; this device on the current generation
 *   2. secret    S' - kept as a pending rotation, so a closed tab resumes with the SAME one
 *   3. copy      events, site configs, profile under the new signer (nothing reads them yet),
 *                {@link COPY_POOL} at a time; this device's own writes under the old signer
 *                held until it adopts (an edit saved there after its feed was copied is lost)
 *   4. ring      S' sealed to every remaining passkey, earlier secrets under it; stored
 *   5. flip      ONE op: the passkey off the list AND the anchor onto the new ring, and the
 *                account's ledger2 events onto the organiser key S' derives (the removed
 *                passkey can derive the old one). Before it, readers follow the old keys;
 *                after it, the new - never a mix
 *   6. adopt     this device holds S' as current
 *   7. lock-out  the server told; the passkey's device record removed; any events the flip
 *                could not carry moved to the new organiser key. One at a time, in that order;
 *                once all three have, the passkey is REMOVED and the caller says so
 *   8. finish    in the background, three lanes at once (Fable 12-07 removal design): websites
 *                and named event pages ({@link SITE_POOL} at a time, each one recorded as it
 *                finishes), the contact list then ticket receipts, likes and follows. Nothing
 *                here protects: a WoCo name serves what this server built, never the old feed
 *
 * A step before the flip that fails leaves the account exactly as it was (the removed
 * passkey still works, nothing changed). After the flip the removal is done; what is
 * left is retried on the next open.
 *
 * Pure: every step is passed in (`rotate-live.ts` has the real ones).
 */
import type { KeyRing, KeyRingMember } from "@woco/shared/keyring/ring";
import type { AccountChain } from "../auth/account-chain.js";
import type { OrganiserKeyMove } from "../auth/co-owner-calls.js";
import type { SafeAccountKeyMove } from "../auth/safe-account.js";

/**
 * What the flip moves besides the ring: the Kernel's ledger2 events (by id), or under Safe ledger v3's account
 * key - every event of the account at once (5b4b).
 */
export type RotationKeyMove = OrganiserKeyMove | SafeAccountKeyMove;

export interface PendingRotation {
  v: 1;
  parent: string;
  /** The passkeys being removed. */
  going: string[];
  /**
   * Passkeys a plain removal already took off the list whose ring entries this move drops (5b4b-3 PR 3): the lock-out
   * runs over them as over `going`. "Finish removing" (Safe, Q1) is the move with `going` empty - it exists for them.
   * Set at each planning from the chain; it never decides whether a move is due (rule 1.2).
   */
  owed?: string[];
  /**
   * The key going is the account's email sign-in (5b4b-3 PR 3 rule 4.4): words only - its box and done screen say
   * "Email sign-in", never "Passkey". Carried from the row that was pressed; it decides nothing.
   */
  emailSignIn?: true;
  /** Every key going is a recovery code (two doors PR 3): words only, like `emailSignIn`. */
  code?: true;
  /** The generation S' is. */
  gen: number;
  /** S', 0x-hex. Stored locked like the account's other secrets. */
  secret: string;
  /** The ring the anchor named when this began - the flip's compare-and-swap. */
  prevRing: string | null;
  /** The new ring, once stored. */
  nextRing?: string;
  /**
   * Rings an earlier attempt of this same removal stored (same secret, same old ring) before a retry stored
   * `nextRing`: that attempt's op may still land after the retry, and its ring is then ours too.
   */
  earlierRings?: string[];
  phase: "copying" | "flipped";
  /** Post-flip steps still to do. */
  after?: AfterStep[];
  /** The block the flip landed in, when the flip said (Safe): the server must read at or past it (rule 14). */
  flipBlock?: number;
  /**
   * Under Safe: each going passkey's device record when the removal was planned - its grant's nonce, null for none.
   * Its revoke names it, so a record written since (the passkey added back) is never the one revoked.
   */
  grantNonces?: Record<string, string | null>;
  /** What the finish moves, found by the copy - so it never reads every event again. Absent: found then. */
  plan?: FinishPlan;
  /** Websites and event pages (by id) an earlier run of this removal already moved: not moved again. */
  movedSites?: string[];
  movedPages?: string[];
  /**
   * Removed passkeys the records step found on the account again (their records kept), lower case. A resume that
   * runs no records step still never says "removed" for them (Fable delta check of a1d395e7).
   */
  kept?: string[];
}

/** An event with a WoCo name, from the organiser's own signed copy: its page moves, and the name follows it. */
export interface NamedEvent {
  eventId: string;
  label: string;
  gatewayUrl?: string;
}

export interface FinishPlan {
  /** Websites whose settings the copy moved. */
  sites: string[];
  pages: NamedEvent[];
}

/** What locks the removed passkey out - one at a time, in this order, before the person is told. */
export type LockoutStep = "server" | "records" | "organiser";
/** Housekeeping after that, in the background. */
export type FinishStep = "sites" | "pages" | "list" | "receipts" | "social";
export type AfterStep = LockoutStep | FinishStep;
// The removed passkey's device record goes right after the server is told: it is what
// signs that passkey out. The organiser key next: an event left on the old key is one
// the removed passkey can still sign for.
export const LOCKOUT_STEPS: readonly LockoutStep[] = ["server", "records", "organiser"];
export const FINISH_STEPS: readonly FinishStep[] = ["sites", "pages", "list", "receipts", "social"];
export const AFTER_STEPS: readonly AfterStep[] = [...LOCKOUT_STEPS, ...FINISH_STEPS];

/**
 * Feeds copied at once. Serial left the relay's budget (60 saves a minute an account, every write paced) and the
 * bee's missing-chunk searches unreached; eight reads at once once melted the node (`soc.ts`). Lower before raising.
 */
export const COPY_POOL = 4;
/** Websites and event pages moved at once: each a browser build, a deploy and a name. */
export const SITE_POOL = 3;

export type RotationProgress =
  | { step: "keys" }
  /** One count over every event, website and profile feed copied. */
  | { step: "copy"; done: number; total: number }
  | { step: "onchain" }
  /** Under Safe: the flip landed, waiting for Base's safe head - not removed yet. */
  | { step: "confirming" }
  /** Past the flip, locking the passkey out; `failed`: the parts of it that did not finish (never shown done). */
  | { step: "lockout"; part: LockoutStep; failed: LockoutStep[] };

/** The background finish, as it goes: counts of what moved, and the steps that did not finish. */
export interface FinishProgress {
  sites: { done: number; total: number };
  pages: { done: number; total: number };
  failed: FinishStep[];
}

/** One feed the copy moves. `run` reads it under the old signer and writes it under the new one. */
export interface CopyUnit {
  label: string;
  run(): Promise<CopyFound | void>;
}

/** What a copied feed adds to the finish: a website moved, an event copied, an event page to move. */
export interface CopyFound {
  site?: string;
  event?: true;
  page?: NamedEvent;
}

/**
 * The account changed in this tab (signed out, or another signed in) while the removal ran: it stops, sends and
 * saves nothing more, and the next open of that account resumes it (Fable 12-07 F4).
 */
export class RemovalStoppedError extends Error {
  constructor() {
    super("The removal stopped because you signed out. It finishes the next time you open WoCo.");
    this.name = "RemovalStoppedError";
  }
}

export interface AfterContext {
  going: string[];
  ring: string;
  prevRing: string | null;
  gen: number;
  flipBlock: number;
  /** As {@link PendingRotation.grantNonces}: absent on the Kernel. */
  grantNonces?: Record<string, string | null>;
}

export interface NewKeys {
  secret: string;
  feedSigner: { privKey: string; address: string };
  orderKeyRef: string;
  orderPublicKey: Uint8Array;
  /** The organiser key's ADDRESS (`@woco/shared/crypto/organiser-key`); the key is not kept. */
  organiserKey: string;
}

export interface RotationSteps {
  parent: string;
  self: string;
  /** What this device holds now. */
  seed: string;
  chain: AccountChain | null;
  readAnchor(): Promise<string | null | "error">;
  readCoOwners(): Promise<string[] | "error">;
  fetchRing(ref: string): Promise<KeyRing>;
  /** This device's member, for a ring that does not have it yet. */
  selfMember(): Promise<KeyRingMember>;
  newSecret(): string;
  keysOf(secret: string): Promise<NewKeys>;
  loadPending(): Promise<PendingRotation | null>;
  savePending(p: PendingRotation): Promise<void>;
  clearPending(): Promise<void>;
  /**
   * Every feed the copy moves, read from the platform's lists; throws when a list is unread. `fresh`: S' was made
   * in THIS call, so nothing was ever written under its signer and each write skips the version probe - true for
   * nothing else (a resumed S' may have copies from an earlier attempt, and a write at a version that exists is
   * silently dropped).
   */
  copyUnits(keys: NewKeys, opts: { fresh: boolean }): Promise<CopyUnit[]>;
  /** Hold this device's writes under the signer being left, until the returned release (Fable 12-07 design). */
  holdWrites(): () => void;
  /**
   * Under Safe: the hold kept past a run while its flip may have landed and this device has not taken the new keys
   * (`carried-hold.ts`). `take` hands an earlier run's to this one, with when it was carried (null for none); `keep`
   * carries this run's on, stamped `at` (now when absent). Absent on the Kernel: the hold ends with the run, as before
   * (Fable 12-08 gap 1 consult).
   */
  carriedHold?: { take(): { release: () => void; at: number } | null; keep(release: () => void, at?: number): void };
  /** Under Safe: whether an error the flip threw leaves its op able to land still (sent, outcome not learned). */
  flipMayHaveLanded?(e: unknown): boolean;
  /**
   * Bind writes signed by the new key to this account still being the one signed in here, until the returned
   * release: every chunk it signed, a paced retry included, is refused at send time once it is not (F4).
   */
  bindWrites(signer: string): () => void;
  /** False once another account (or none) is signed in here: nothing more is sent or saved (F4). */
  alive(): boolean;
  /** Build the ring for S' and store it with the new order key; returns its reference. */
  storeRing(args: { gen: number; secret: string; prevRing: string | null; members: KeyRingMember[] }): Promise<string>;
  /**
   * The account's ledger2 events not yet on `keys.organiserKey`, as many as one op carries;
   * null when it has none. Read from chain; throws when unreadable.
   */
  organiserKeyMove(keys: NewKeys): Promise<RotationKeyMove | null>;
  /** The flip: one op taking `going` off the list, moving the anchor and, with `move`, the events' key. */
  flip(going: string[], ring: { prev: string | null; next: string }, move: RotationKeyMove | null): Promise<{ confirmed: boolean; block?: number }>;
  /**
   * Under Safe (5b4b-1b): wait until a head that cannot be reorged away holds the flip (`safeFlipHeld`). `gen` is
   * the new ring's; `block` where the flip landed, null when this device lost it. Absent on the Kernel.
   */
  confirmFlip?(flip: { prev: string | null; next: string; gen: number; block: number | null }): Promise<"held" | "reorged" | "unconfirmed">;
  /**
   * Under Safe: the account's passkeys from a read at or above `minBlock` (the flip's), lower case - for what the
   * removal says at the end. Absent on the Kernel.
   */
  listedAfterFlip?(minBlock: number): Promise<string[] | "error">;
  /** Under Safe: each going passkey's device record now ({@link PendingRotation.grantNonces}). Absent on the Kernel. */
  grantNoncesOf?(going: readonly string[]): Promise<Record<string, string | null> | "error">;
  adopt(chain: AccountChain): Promise<void>;
  /**
   * `ring`: the new ring the flip put on the anchor; `prevRing` the one it replaced and `gen` its generation (a step
   * asking whether a later anchor is built on ours); `flipBlock`: where it landed, 0 when not known. Websites and
   * event pages are not here: they move one at a time ({@link RotationSteps.moveSite}).
   */
  after: { [K in Exclude<AfterStep, "sites" | "pages">]: (keys: NewKeys, ctx: AfterContext) => Promise<K extends "records" ? string[] | void : void> };
  /** The finish's websites and named events for a removal that kept none (it began before plans were kept). */
  finishPlan(keys: NewKeys, ctx: AfterContext): Promise<FinishPlan>;
  /** One website: its pointer, a deploy, the feed update, its name. Throws when not moved. */
  moveSite(keys: NewKeys, ctx: AfterContext, siteId: string): Promise<void>;
  /** One named event's page: a deploy, the feed update, its name. Throws when not moved. */
  movePage(keys: NewKeys, ctx: AfterContext, page: NamedEvent): Promise<void>;
  progress(p: RotationProgress): void;
  finishProgress(p: FinishProgress): void;
}

export class RotationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RotationRefusedError";
  }
}

/** The flip did not land, or a reorg took it away: nothing else changed, and the removal can be finished. */
const NOT_LANDED_MESSAGE = "Your account's new keys didn't land - nothing else was changed. Try again.";

/** A removal's flip on this device whose outcome is not settled yet (a carried hold): no new removal until it is. */
export const STILL_CONFIRMING_MESSAGE = "Your last passkey removal is still being confirmed - try again in a few minutes.";

export const FLIP_UNCONFIRMED_MESSAGE =
  "The passkey you removed is off your account and WoCo is still confirming it. It finishes by itself the next time you open WoCo.";

/**
 * A passkey the removal took off is on the account at its end (Fable 5b4b-2 consult Q4): added back since, or the
 * flip dropped and the passkey anchored our ring itself. The removal finished for the others; this device can start a
 * clean removal of it now.
 */
export function relistedMessage(relisted: number, stepsLeft = false): string {
  if (relisted <= 0) return "";
  // A step of the earlier removal still failing: every press here only resumes it (Fable 3b consult Q4 change 4), so
  // "remove it" cannot work from this device until it finishes. Another passkey's removal can.
  if (stepsLeft) {
    return relisted === 1
      ? "A passkey you removed is on your account again - it was added back, or removing it didn't finish. WoCo is still finishing the earlier removal on this device: remove the passkey again once that's done, or remove it now from another of your passkeys."
      : "Passkeys you removed are on your account again - they were added back, or removing them didn't finish. WoCo is still finishing the earlier removal on this device: remove them again once that's done, or remove them now from another of your passkeys.";
  }
  if (relisted === 1) {
    return "A passkey you removed is on your account again - it was added back, or removing it didn't finish. If you didn't add it back, remove it.";
  }
  return "Passkeys you removed are on your account again - they were added back, or removing them didn't finish. If you didn't add them back, remove them.";
}

/**
 * One press for a passkey on the account again (5b4b-2 PR 3b; Fable 3b consult Q4): the keys a second rotation in the
 * same press removes. Only when the press RESUMED an earlier removal of the same keys (it sent no flip of its own, and
 * is not the automatic resume at open), every step finished, and each key was listed both when the press reached its
 * steps (`start`) and at the end (`end`) - named in the confirm, on the account when the press began, still there.
 * A key listed only at the end was added back DURING the press: said, never removed. Unread = none (the sentence).
 */
export function againAfterResume(r: {
  resumed: boolean;
  start: readonly string[] | "error" | null;
  end: readonly string[] | "error" | null;
  unfinished: number;
  going: readonly string[];
}): string[] {
  if (!r.resumed || r.unfinished > 0 || r.start === null || r.start === "error" || r.end === null || r.end === "error") return [];
  const start = new Set(r.start.map((a) => a.toLowerCase()));
  const end = new Set(r.end.map((a) => a.toLowerCase()));
  return r.going.map((g) => g.toLowerCase()).filter((g) => start.has(g) && end.has(g));
}

/**
 * The flip landed but no safe head showed it in time (5b4b-1b). Not "didn't finish": the passkey is off at the head,
 * and the next open resumes into the same wait.
 */
export class FlipUnconfirmedError extends Error {
  constructor() {
    super(FLIP_UNCONFIRMED_MESSAGE);
    this.name = "FlipUnconfirmedError";
  }
}

/**
 * Under Safe, the flip counts only once Base's `safe` head holds it (audit 1290 I-7). This device never steps back a
 * generation once it adopts the new keys, so the wait comes before "flipped" and the adopt. Reorged out: the block is
 * dropped and the removal stays "copying" with its secret - nothing else changed, so "Finish removing" plans the flip
 * again. Unconfirmed: everything is kept for the next open.
 */
async function heldAtSafe(s: RotationSteps, p: PendingRotation): Promise<void> {
  if (!s.confirmFlip) return;
  s.progress({ step: "confirming" });
  const verdict = await s.confirmFlip({ prev: p.prevRing, next: p.nextRing!, gen: p.gen, block: p.flipBlock ?? null });
  if (verdict === "held") return;
  if (verdict === "unconfirmed") throw new FlipUnconfirmedError();
  const { flipBlock: _gone, ...unlanded } = p;
  await s.savePending(unlanded);
  throw new Error(NOT_LANDED_MESSAGE);
}

export interface RotationResult {
  /** Post-flip steps that did not finish by the time this returned; retried on the next open. */
  unfinished: AfterStep[];
  /** Passkeys left without the new keys (no ring entry to seal to): they must be set up again. */
  keyless: string[];
  /** Under Safe: removed passkeys on the account again ({@link relistedMessage}) - at the lock-out, or at the end. */
  relisted: string[];
  /** Under Safe: keys this press removes in a second rotation ({@link againAfterResume}); [] for none, or not yet. */
  again: string[];
  /**
   * Under Safe: keys the new ring holds that were off the account at or after the flip (rule 1.5) - another passkey
   * was removed while this ran, and its removal is owed now. Not "removed" while any is. Read at the end's read: [] here
   * while the finish runs on, and then in {@link FinishResult.owedAfter}.
   */
  owedAfter: string[];
  /**
   * The removed passkey is locked out: the server told, its record removed, no event left on the old organiser key,
   * and none of the removed passkeys on the account as the records step read it. Only then may the person be told
   * "Passkey removed".
   */
  removed: boolean;
  /** Events this call copied (door passes made before now stopped working). */
  events: number;
  /** The background finish, once it started: never rejects on a step's failure (each is kept for the next open). */
  finishing: Promise<FinishResult> | null;
  /** False when there was nothing to do (no removal pending, or one the account has moved past): nothing to show. */
  ran: boolean;
  /** The key that went was the email sign-in ({@link PendingRotation.emailSignIn}): words only. Absent = no. */
  emailSignIn?: true;
  /** What went was a recovery code ({@link PendingRotation.code}): words only. Absent = no. */
  code?: true;
}

/** How the background finish ended: what is left for the next open, and the end's read ({@link againAfterResume}). */
export interface FinishResult {
  unfinished: AfterStep[];
  relisted: string[];
  again: string[];
  /** Ring entries for keys off the list at the end (rule 1.5, {@link RotationResult.owedAfter}); absent = none. */
  owedAfter?: string[];
  /** The account changed here before it ended: nothing more was sent or saved, and nothing is decided. */
  stopped: boolean;
}

const NOTHING: RotationResult = { unfinished: [], keyless: [], relisted: [], again: [], owedAfter: [], removed: false, events: 0, finishing: null, ran: false };

/** "Finish removing" pressed with nothing owed: the chain shows no entry for a key off the account. */
export const NOTHING_OWED_MESSAGE = "There's nothing left to finish - your account's keys are up to date.";

/** "Finish removing" from a sign-in the ring holds no entry for (rule 1.3): it cannot seal the new keys onwards. */
export const OWED_RUNNER_MESSAGE = "This passkey doesn't hold your account's keys yet - finish removing from another of your passkeys.";

/**
 * `fn` over `items`, at most `cap` at once, started in order. Never returns or throws while a call is running (a
 * write still landing must not race a retry); the first failure is thrown once all have settled. `stopOnError`:
 * after the first failure nothing more starts. `stop`: checked before each start.
 */
export async function runPool<T, R>(
  items: readonly T[],
  cap: number,
  fn: (item: T) => Promise<R>,
  opts: { stopOnError?: boolean; stop?: () => boolean } = {},
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  let failed: { error: unknown } | null = null;
  const worker = async () => {
    while (next < items.length && !(opts.stopOnError && failed) && !opts.stop?.()) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(0, Math.min(cap, items.length)) }, worker));
  if (failed) throw (failed as { error: unknown }).error;
  return out;
}

/**
 * The copy before the flip: every unit, {@link COPY_POOL} at a time, one count over all of them. A unit that fails
 * stops the rest from starting; the ones running are awaited, then it throws with nothing flipped. The account
 * changing here stops new units too, and the copy throws {@link RemovalStoppedError}.
 */
async function copyAll(s: RotationSteps, keys: NewKeys, fresh: boolean): Promise<{ plan: FinishPlan; events: number }> {
  s.progress({ step: "copy", done: 0, total: 0 });
  const units = await s.copyUnits(keys, { fresh });
  let done = 0;
  s.progress({ step: "copy", done, total: units.length });
  let ran = 0;
  let found: (CopyFound | void)[];
  try {
    found = await runPool(
      units,
      COPY_POOL,
      async (u) => {
        ran++;
        const r = await u.run();
        s.progress({ step: "copy", done: ++done, total: units.length });
        return r;
      },
      { stopOnError: true, stop: () => !s.alive() },
    );
  } catch (e) {
    // A unit refused because the account changed here (its writes are bound to it) is the change, not a failure.
    if (!s.alive()) throw new RemovalStoppedError();
    throw e;
  }
  // Stopped part way: never a plan with holes.
  if (ran < units.length || !s.alive()) throw new RemovalStoppedError();
  const plan: FinishPlan = { sites: [], pages: [] };
  let events = 0;
  for (const f of found) {
    if (!f) continue;
    if (f.site) plan.sites.push(f.site);
    if (f.page) plan.pages.push(f.page);
    if (f.event) events++;
  }
  return { plan, events };
}

/**
 * The pending removal as the steps after the flip change it. Saves go one at a time, in order, so websites
 * finishing at once never write over each other's record; a save that fails is only redone work at the next open.
 * Frozen once the account changed here: nothing is written after that.
 */
function pendingBook(s: RotationSteps, initial: PendingRotation) {
  let current = initial;
  let chain: Promise<void> = Promise.resolve();
  let frozen = false;
  return {
    get: () => current,
    freeze: () => {
      frozen = true;
    },
    update(change: (p: PendingRotation) => PendingRotation): Promise<void> {
      if (frozen) return chain;
      current = change(current);
      const snapshot = current;
      chain = chain
        .then(() => (frozen ? undefined : s.savePending(snapshot)))
        .catch((e) => console.warn("[keyring] removal progress not saved (redone at the next open):", e));
      return chain;
    },
    flush: () => chain,
  };
}

type PendingBook = ReturnType<typeof pendingBook>;

/**
 * The finish, in the background: websites and named pages ({@link SITE_POOL} at a time), the contact list then
 * receipts, and likes and follows - three lanes at once. A website or page that fails is kept for the next open
 * and stops none of the others; each one moved is recorded, so the next open does only the rest. Returns the
 * steps left; `stopped` when the account changed here (nothing sent or saved after that).
 */
async function finishLanes(
  s: RotationSteps,
  keys: NewKeys,
  ctx: AfterContext,
  book: PendingBook,
  todo: readonly FinishStep[],
): Promise<{ left: FinishStep[]; stopped: boolean }> {
  const left = new Set<FinishStep>();
  let stopped = false;
  const live = () => {
    if (!stopped && !s.alive()) {
      stopped = true;
      book.freeze();
    }
    return !stopped;
  };
  const counts = { sites: { done: 0, total: 0 }, pages: { done: 0, total: 0 } };
  const tell = () => {
    if (!stopped) s.finishProgress({ sites: { ...counts.sites }, pages: { ...counts.pages }, failed: FINISH_STEPS.filter((st) => left.has(st)) });
  };
  const finished = (st: FinishStep) => book.update((p) => ({ ...p, after: (p.after ?? AFTER_STEPS).filter((a) => a !== st) }));

  const websitesAndPages = async () => {
    const sites = todo.includes("sites");
    const pages = todo.includes("pages");
    if (!sites && !pages) return;
    let plan = book.get().plan;
    if (!plan) {
      if (!live()) return;
      try {
        const found = await s.finishPlan(keys, ctx);
        plan = found;
        await book.update((p) => ({ ...p, plan: found }));
      } catch (e) {
        console.warn("[keyring] your websites and event pages could not be listed (tried again at the next open):", e);
        if (sites) left.add("sites");
        if (pages) left.add("pages");
        tell();
        return;
      }
    }
    const movedSites = new Set(book.get().movedSites ?? []);
    const movedPages = new Set(book.get().movedPages ?? []);
    type Job = { site: string } | { page: NamedEvent };
    const jobs: Job[] = [];
    if (sites) {
      counts.sites = { done: plan.sites.filter((id) => movedSites.has(id)).length, total: plan.sites.length };
      for (const id of plan.sites) if (!movedSites.has(id)) jobs.push({ site: id });
    }
    if (pages) {
      counts.pages = { done: plan.pages.filter((e) => movedPages.has(e.eventId)).length, total: plan.pages.length };
      for (const e of plan.pages) if (!movedPages.has(e.eventId)) jobs.push({ page: e });
    }
    tell();
    await runPool(
      jobs,
      SITE_POOL,
      async (job) => {
        const step: FinishStep = "site" in job ? "sites" : "pages";
        try {
          if ("site" in job) await s.moveSite(keys, ctx, job.site);
          else await s.movePage(keys, ctx, job.page);
        } catch (e) {
          if (!live()) return;
          console.warn(`[keyring] removal: ${"site" in job ? `website ${job.site}` : `event page ${job.page.eventId}`} not moved (tried again at the next open):`, e);
          left.add(step);
          tell();
          return;
        }
        if (!live()) return;
        if ("site" in job) {
          counts.sites.done++;
          await book.update((p) => ({ ...p, movedSites: [...(p.movedSites ?? []), job.site] }));
        } else {
          counts.pages.done++;
          await book.update((p) => ({ ...p, movedPages: [...(p.movedPages ?? []), job.page.eventId] }));
        }
        tell();
      },
      { stop: () => !live() },
    );
    if (!live()) return;
    if (sites && !left.has("sites")) await finished("sites");
    if (pages && !left.has("pages")) await finished("pages");
  };

  const one = async (st: "list" | "receipts" | "social") => {
    if (!todo.includes(st) || !live()) return;
    try {
      await s.after[st](keys, ctx);
    } catch (e) {
      if (!live()) return;
      console.warn(`[keyring] removal step "${st}" not finished (tried again at the next open):`, e);
      left.add(st);
      tell();
      return;
    }
    if (live()) await finished(st);
  };

  await Promise.all([
    websitesAndPages(),
    (async () => {
      await one("list");
      await one("receipts");
    })(),
    one("social"),
  ]);
  live();
  return { left: FINISH_STEPS.filter((st) => left.has(st)), stopped };
}

/**
 * The removed passkeys' device records - for those still off the account. One on the list again (added back since,
 * or a removal some other path undid) keeps its record: a listed co-owner whose record is revoked is signed out
 * (DEVICE_REMOVED) and forgets the account. An unread list is not done: retried at the next open. Returns the ones
 * kept (on the account again): the removal is then not "removed" (Fable 12-07 sign-off, finding 6).
 */
export async function removeRecordsOffList(
  going: readonly string[],
  readCoOwners: () => Promise<string[] | "error">,
  removeRecord: (key: string) => Promise<void>,
): Promise<string[]> {
  const list = await readCoOwners();
  if (list === "error") throw new Error("the account's passkeys could not be read");
  const listed = new Set(list.map((a) => a.toLowerCase()));
  const kept: string[] = [];
  for (const key of going) {
    if (listed.has(key.toLowerCase())) kept.push(key);
    else await removeRecord(key);
  }
  return kept;
}

/** Every ring an attempt of this removal stored, the latest first. */
export function attemptRings(p: Pick<PendingRotation, "nextRing" | "earlierRings">): string[] {
  return [...(p.nextRing ? [p.nextRing] : []), ...[...(p.earlierRings ?? [])].reverse()];
}

/** Rings kept from earlier attempts: one per retry that stored a ring, the oldest dropped past this. */
export const MAX_EARLIER_RINGS = 8;

/**
 * The attempt ring the anchor is, or is built on - null when none. An unreadable stored ring refuses (nothing
 * changed).
 */
async function landedRing(s: RotationSteps, anchor: string | null, p: PendingRotation): Promise<string | null> {
  if (anchor === null) return null;
  const rings = attemptRings(p);
  const exact = rings.find((r) => r === anchor);
  if (exact) return exact;
  const { builtOnFlip, ringLinkReader } = await import("./ring-lineage.js");
  const read = ringLinkReader(s.fetchRing);
  try {
    for (const next of rings) {
      if (await builtOnFlip(read, anchor, { prev: p.prevRing, next, gen: p.gen })) return next;
    }
    return null;
  } catch (e) {
    console.warn("[keyring] the account's key ring history could not be read:", e);
    throw new RotationRefusedError("Couldn't read your account's keys - try again in a moment.");
  }
}

/**
 * This device's keys against the ring the rotation replaces: its current secret must give the ring's keys, the
 * ring's generation 0 must be its seed, and every earlier secret it holds must be the ring's - the new ring seals
 * them for the passkeys that stay. Refused before anything is written.
 */
async function heldKeysAreTheRings(s: RotationSteps, parent: string, ring: KeyRing): Promise<void> {
  const [{ verifyCarriedSecrets, KeyRingOpenError }, { hexToBytes }] = await Promise.all([
    import("@woco/shared/keyring/ring"),
    import("@noble/hashes/utils.js"),
  ]);
  const bytesOf = (h: string) => hexToBytes(h.replace(/^0x/i, "").toLowerCase());
  const gen = s.chain?.gen ?? 0;
  const current = bytesOf(gen > 0 ? s.chain!.secrets[gen - 1]! : s.seed);
  const seed = bytesOf(s.seed);
  let opened;
  try {
    opened = await verifyCarriedSecrets(ring, { expectedParent: parent, secret: current, seed });
  } catch (e) {
    if (e instanceof KeyRingOpenError) throw new RotationRefusedError(KEYS_NOT_THE_RINGS_MESSAGE);
    throw e;
  } finally {
    current.fill(0);
    seed.fill(0);
  }
  try {
    if (opened.gen !== gen) throw new RotationRefusedError(KEYS_NOT_THE_RINGS_MESSAGE);
    for (let g = 1; g < gen; g++) {
      const held = s.chain!.secrets[g - 1];
      const theirs = opened.prior[g];
      if (held && theirs && held.toLowerCase() !== `0x${bytesToHexLower(theirs)}`) throw new RotationRefusedError(KEYS_NOT_THE_RINGS_MESSAGE);
    }
  } finally {
    opened.secret.fill(0);
    for (const p of opened.prior) p?.fill(0);
  }
}

function bytesToHexLower(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export const KEYS_NOT_THE_RINGS_MESSAGE =
  "This device's keys don't match your account's - nothing was changed. Remove the passkey from another of your devices.";

/** The chain this device holds once S' is current. */
function chainAfter(held: AccountChain | null, gen: number, ring: string, secret: string): AccountChain {
  const secrets = [...(held?.secrets ?? [])];
  while (secrets.length < gen - 1) secrets.push("");
  return { ringRef: ring, gen, secrets: [...secrets.slice(0, gen - 1), secret] };
}

/**
 * Remove `going` from the account and move it to new keys - or, with `resume`, finish a
 * removal that was interrupted. Throws before the flip with the account unchanged.
 *
 * A pending removal is continued only when it is the SAME removal: `resume`, or the same
 * passkeys against the same ring. A request to remove someone else never inherits an old
 * pending list - the confirm the person saw names who goes. And a pending removal the
 * account has since moved past (another device rotated again) is dropped, never resumed:
 * adopting its secret would roll this device back to keys a later-removed passkey holds.
 */
export function rotateOnRemoval(
  s: RotationSteps,
  going: readonly string[],
  opts: { resume?: boolean; emailSignIn?: boolean; code?: boolean } = {},
): Promise<RotationResult> {
  return rotate(s, going, { resume: opts.resume, emailSignIn: opts.emailSignIn, code: opts.code });
}

/**
 * "Finish removing" (Safe, 5b4b-3 PR 3 Q1): a passkey a plain removal took off the list still holds the account's
 * secret through its ring entry, so the account moves to new keys sealed to the passkeys that stay - the same
 * machinery as a removal, with nothing taken off the list (`O{1,2} R`). What is owed is read from the chain at
 * planning (ring entries the list no longer has), never from this device. Refused when nothing is owed, and from a
 * sign-in the ring holds no entry for. The automatic resume at open continues it through {@link rotateOnRemoval}.
 */
export function finishOwedRemoval(s: RotationSteps): Promise<RotationResult> {
  return rotate(s, [], { owed: true });
}

async function rotate(
  s: RotationSteps,
  going: readonly string[],
  opts: { resume?: boolean; owed?: boolean; emailSignIn?: boolean; code?: boolean },
): Promise<RotationResult> {
  const parent = s.parent.toLowerCase();
  const self = s.self.toLowerCase();
  const requested = [...new Set(going.map((g) => g.toLowerCase()))].sort();
  // Naming nobody is "Finish removing" or a resume, said so - never a stored owed move run by an empty call
  // (Fable PR 3a sign-off N4).
  if (requested.length === 0 && !opts.resume && !opts.owed) throw new RotationRefusedError("Pick a passkey to remove.");
  let pending = await s.loadPending();
  if (pending && pending.parent !== parent) pending = null;

  const anchor = await s.readAnchor();
  if (anchor === "error") throw new RotationRefusedError("Couldn't read your account's keys - nothing was changed. Try again.");

  // From the first copy until this device holds the new keys, its own writes under the keys being left are held: an
  // edit saved there after its feed was copied would be lost at the flip (Fable 12-07 removal design). Under Safe the
  // hold outlives this run while its flip may have landed and this device has not taken the new keys (`carry`, Fable
  // 12-08 gap 1 consult): one an earlier run carried comes in here, and goes on unless this run settles it.
  const taken = s.carriedHold?.take() ?? null;
  let releaseHold: (() => void) | null = taken?.release ?? null;
  const carriedIn = taken !== null;
  let carry = carriedIn;
  let releaseBind: (() => void) | null = null;
  const holdNow = () => void (releaseHold ??= s.holdWrites());
  let keyless: string[] = [];
  let sentFlip = false;
  let events = 0;
  try {
    // An interrupted flip that landed: only what comes after is left - once the safe head holds it. The anchor may
    // already be past our ring (a passkey given keys, a device that added itself): built on ours is landed too, and
    // is asked before the "changed on another device" refusal below, which would otherwise start a second rotation.
    // Any attempt's ring counts: the one that landed becomes the flip's (its block, if any, was another attempt's).
    const landed = pending?.phase === "copying" ? await landedRing(s, anchor, pending) : null;
    if (pending?.phase === "copying" && landed) {
      if (landed !== pending.nextRing) {
        // The other attempts stay known (oldest first), should this one be reorged out and one of them come back.
        const { flipBlock: _other, earlierRings: _all, ...rest } = pending;
        const others = attemptRings(pending).filter((r) => r !== landed).reverse();
        pending = { ...rest, nextRing: landed, ...(others.length ? { earlierRings: others } : {}) };
      }
      // Landed: held through the safe-head wait (Safe; the Kernel has none), unless this device already took the new
      // keys (a catch-up at its unlock).
      if (s.confirmFlip && (s.chain?.gen ?? 0) < pending.gen) holdNow();
      carry = true;
      await heldAtSafe(s, pending);
      pending = { ...pending, phase: "flipped", after: [...AFTER_STEPS] };
      await s.savePending(pending);
    }
    // A flipped removal is resumed only while its generation is still the account's. The
    // contract never clears an entry, so no ring at all is a lagging read: try again later,
    // never drop what is left to do.
    if (pending?.phase === "flipped" && anchor === null) {
      throw new RotationRefusedError("Couldn't read your account's keys - try again in a moment.");
    }
    if (pending?.phase === "flipped") {
      const heldGen = s.chain?.gen ?? 0;
      let anchoredGen: number | null = null;
      if (anchor === pending.nextRing) anchoredGen = pending.gen;
      else if (anchor) anchoredGen = (await s.fetchRing(anchor)).gen;
      if (anchoredGen !== pending.gen || heldGen > pending.gen) {
        console.warn("[keyring] a pending removal the account has moved past - dropped");
        await s.clearPending();
        pending = null;
        if (opts.resume) return { ...NOTHING };
      } else if (!opts.resume && requested.join() !== [...pending.going].sort().join()) {
        throw new RotationRefusedError("A removal is still finishing on this device. Let it finish, then try again.");
      }
    }
    if (opts.resume && !pending) return { ...NOTHING };

    if (!pending || pending.phase === "copying") {
      // Copying never resumes into a different removal than the one asked for.
      // "Finish removing" is the one move that names nobody (rule 1.1), so the names alone tell the two apart.
      const samePending = pending && (opts.resume || requested.join() === [...pending.going].sort().join());
      const goingNow = samePending ? pending!.going.map((g) => g.toLowerCase()) : requested;
      const owedMove = samePending ? pending!.going.length === 0 : !!opts.owed;
      if (goingNow.length === 0 && !owedMove) throw new RotationRefusedError("Pick a passkey to remove.");
      if (goingNow.includes(self)) throw new RotationRefusedError("Remove this passkey from another of your passkeys.");
      const held = s.chain?.ringRef ?? null;
      if (anchor !== held) throw new RotationRefusedError("Your account's keys changed on another device. Open this page again, then remove the passkey.");
      const list = await s.readCoOwners();
      if (list === "error") throw new RotationRefusedError("Couldn't read your passkeys - nothing was changed. Try again.");
      const remaining = list.map((a) => a.toLowerCase()).filter((a) => !goingNow.includes(a));
      if (remaining.length === 0) throw new RotationRefusedError("This is the only way into the account. Add a passkey before removing it.");
      if (!remaining.includes(self)) throw new RotationRefusedError("This device isn't one of the account's passkeys any more.");
      // The ring being replaced, and this device's keys checked against it before any of them is sealed onwards.
      let ring: KeyRing | null = null;
      if (anchor) {
        try {
          ring = await s.fetchRing(anchor);
        } catch (e) {
          console.warn("[keyring] the account's key ring could not be read:", e);
          throw new RotationRefusedError("Couldn't read your account's keys - nothing was changed. Try again.");
        }
        await heldKeysAreTheRings(s, parent, ring);
      }

      // What is owed, from THIS read of the ring and the list (rule 1.2): entries for keys the account no longer lists.
      // Every move's new ring leaves them out (members are listed keys), so every move locks them out too (rule 1.6) -
      // an ordinary removal as well as "Finish removing", which exists for them. Its runner must have an entry: it
      // seals the new keys onwards (rule 1.3).
      const { keyRingMembers } = await import("@woco/shared/keyring/ring");
      const entries = ring ? keyRingMembers(ring).map((m) => m.statement.coOwner.toLowerCase()) : [];
      const listedNow = new Set(list.map((a) => a.toLowerCase()));
      const owedNow = entries.filter((k) => !listedNow.has(k));
      if (owedMove) {
        if (owedNow.length === 0) {
          // Finished elsewhere, or the key added back: nothing to do, and no pending move to keep (never another
          // removal's: only this same move is cleared).
          if (samePending) await s.clearPending();
          pending = null;
          if (opts.resume) return { ...NOTHING };
          throw new RotationRefusedError(NOTHING_OWED_MESSAGE);
        }
        if (!entries.includes(self)) throw new RotationRefusedError(OWED_RUNNER_MESSAGE);
      }

      const gen = (s.chain?.gen ?? 0) + 1;
      // The SAME S' only for the same removal against the same ring: a ring sealed with an
      // earlier attempt's secret may already be stored, and its flip may even land.
      // `fresh` ONLY for an S' made here: nothing can be under its signer yet (Fable 12-07 risk 2).
      let fresh = false;
      if (!samePending || pending!.prevRing !== anchor || pending!.gen !== gen) {
        // Never a new removal while an earlier attempt's flip may still land: a new pending would forget its rings, so
        // the quiet resume would read "no" for it and release the hold with this device behind (Fable 12-08 sign-off
        // F1). The quiet resume settles it within minutes.
        if (carriedIn) throw new RotationRefusedError(STILL_CONFIRMING_MESSAGE);
        // Under Safe each going passkey's record now, so its revoke can never hit one written since (Q4). An owed move's
        // lock-out runs over the owed keys (rule 1.6): their records are read the same way.
        const grantNonces = s.grantNoncesOf ? await s.grantNoncesOf([...goingNow, ...owedNow]) : undefined;
        if (grantNonces === "error") throw new RotationRefusedError("Couldn't read your passkeys - nothing was changed. Try again.");
        pending = {
          v: 1,
          parent,
          going: goingNow,
          ...(owedNow.length > 0 ? { owed: owedNow } : {}),
          // Kept when the same removal is planned again (the ring moved since): a resume carries no flag of its own
          // (Fable PR 3a sign-off S3).
          ...((opts.emailSignIn || (samePending && pending!.emailSignIn)) && goingNow.length > 0 ? { emailSignIn: true as const } : {}),
          ...((opts.code || (samePending && pending!.code)) && goingNow.length > 0 ? { code: true as const } : {}),
          gen,
          secret: s.newSecret(),
          prevRing: anchor,
          phase: "copying",
          ...(grantNonces ? { grantNonces } : {}),
        };
        fresh = true;
        await s.savePending(pending);
      } else if ([...(pending!.owed ?? [])].sort().join() !== [...owedNow].sort().join()) {
        // The same move planned again, and the chain owes other keys now (a plain removal since, or one added back):
        // the lock-out follows this read, each new key's record read as above.
        const unread = owedNow.filter((k) => !(k in (pending!.grantNonces ?? {})));
        const more = s.grantNoncesOf && unread.length > 0 ? await s.grantNoncesOf(unread) : undefined;
        if (more === "error") throw new RotationRefusedError("Couldn't read your passkeys - nothing was changed. Try again.");
        const grantNonces = more || pending!.grantNonces ? { ...(pending!.grantNonces ?? {}), ...(more ?? {}) } : undefined;
        const { owed: _before, ...rest } = pending!;
        pending = { ...rest, ...(owedNow.length > 0 ? { owed: owedNow } : {}), ...(grantNonces ? { grantNonces } : {}) };
        await s.savePending(pending);
      }
      s.progress({ step: "keys" });
      const keys = await s.keysOf(pending!.secret);

      releaseBind = s.bindWrites(keys.feedSigner.address);
      holdNow();
      const copied = await copyAll(s, keys, fresh);
      events = copied.events;

      // Members: everyone remaining who has an entry in the current ring, and this device.
      const members: KeyRingMember[] = ring ? keyRingMembers(ring).filter((m) => remaining.includes(m.statement.coOwner)) : [];
      if (!members.some((m) => m.statement.coOwner === self)) members.push(await s.selfMember());
      keyless = remaining.filter((a) => !members.some((m) => m.statement.coOwner === a));

      if (!s.alive()) throw new RemovalStoppedError();
      s.progress({ step: "onchain" });
      const nextRing = await s.storeRing({ gen, secret: pending!.secret, prevRing: anchor, members });
      // An earlier flip's block (one never confirmed) is not this flip's. Its ring stays known: its op may still land.
      const { flipBlock: _earlier, ...unflipped } = pending!;
      const earlierRings =
        unflipped.nextRing && unflipped.nextRing !== nextRing
          ? [...(unflipped.earlierRings ?? []), unflipped.nextRing].slice(-MAX_EARLIER_RINGS)
          : unflipped.earlierRings;
      // The plan rides with the ring: whichever attempt's flip lands, its finish moves what this copy found.
      pending = { ...unflipped, nextRing, ...(earlierRings?.length ? { earlierRings } : {}), plan: copied.plan };
      await s.savePending(pending);
      // Read last, so the fewest events can be registered between this read and the flip;
      // the "organiser" step after it catches any that were.
      const move = await s.organiserKeyMove(keys);
      if (!s.alive()) throw new RemovalStoppedError();
      sentFlip = true;
      let flipped: { confirmed: boolean; block?: number };
      try {
        flipped = await s.flip(pending.going, { prev: anchor, next: nextRing }, move);
      } catch (e) {
        // A cancelled confirm or a refusal sent nothing: only an op whose outcome was never learned may still land.
        // A hold carried in stays carried either way: only the quiet resume's read settles an earlier attempt.
        carry ||= !!s.flipMayHaveLanded?.(e);
        throw e;
      }
      if (!flipped.confirmed) throw new Error(NOT_LANDED_MESSAGE);
      carry = true;
      if (flipped.block) pending = { ...pending, flipBlock: flipped.block };
      if (s.confirmFlip) {
        // Still "copying": a reload inside the wait resumes into it (the landed-flip branch above).
        await s.savePending(pending);
        await heldAtSafe(s, pending);
      }
      pending = { ...pending, phase: "flipped", after: [...AFTER_STEPS] };
      await s.savePending(pending);
    }

    // Flipped, and still the account's generation: hold it (never backwards), then move
    // what readers follow.
    const flippedHere = pending!;
    // Never into another account's keys here: the next open of this one adopts (its removal is saved "flipped").
    if (!s.alive()) throw new RemovalStoppedError();
    if ((s.chain?.gen ?? 0) < flippedHere.gen || (s.chain?.gen === flippedHere.gen && s.chain.secrets.at(-1) !== flippedHere.secret)) {
      await s.adopt(chainAfter(s.chain, flippedHere.gen, flippedHere.nextRing!, flippedHere.secret));
    }
    carry = false;
  } finally {
    // A flip reorged out stays carried too: its op can be included again while still valid. The quiet resume's fresh
    // "no", past the op's life on chain, releases it (Fable 12-08 sign-off F3).
    const release = releaseHold as (() => void) | null;
    // Its stamp starts the quiet resume's 4 minutes, which must run from the last send: a run that sent no flip (a
    // refused press, a wait) keeps the earlier one, so pressing again never pushes the release out (Fable delta check).
    if (release && carry && s.carriedHold) s.carriedHold.keep(release, sentFlip ? undefined : taken?.at);
    else release?.();
    releaseBind?.();
  }

  const p = pending!;
  // Who the lock-out runs over: the passkeys this op took off, or - "Finish removing" - the ones a plain removal took
  // off earlier (rule 1.6: none of the steps is skipped, only their input differs).
  const lockedOut = [...new Set([...p.going, ...(p.owed ?? [])].map((g) => g.toLowerCase()))];
  const keys = await s.keysOf(p.secret);
  // Until the finish ends: every chunk signed by the new key goes out only while this account is signed in here.
  const unbind = s.bindWrites(keys.feedSigner.address);
  let handedOff = false;
  try {
    // A press that resumed an earlier removal of these keys: which of them are on the account as it reaches the steps,
    // through the same floored read as the end's (Fable 3b consult Q4). Safe only; never the automatic resume at open.
    const resumed = !opts.resume && !sentFlip;
    const start = resumed && s.listedAfterFlip ? await s.listedAfterFlip(p.flipBlock ?? 0).catch(() => "error" as const) : null;
    const ctx: AfterContext = {
      going: lockedOut,
      ring: p.nextRing!,
      flipBlock: p.flipBlock ?? 0,
      prevRing: p.prevRing,
      gen: p.gen,
      ...(p.grantNonces ? { grantNonces: p.grantNonces } : {}),
    };
    const todo = p.after ?? AFTER_STEPS;

    // The lock-out: one at a time, each failure kept for the next open, none stopping the next.
    const failed: LockoutStep[] = [];
    // Removed passkeys the records step found on the account again: their records kept, so not removed. An earlier
    // run's finding stands until a records step reads the list again.
    let kept: string[] = [...(p.kept ?? [])];
    for (const step of LOCKOUT_STEPS) {
      if (!todo.includes(step)) continue;
      if (!s.alive()) throw new RemovalStoppedError();
      s.progress({ step: "lockout", part: step, failed: [...failed] });
      try {
        const out = await s.after[step](keys, ctx);
        if (step === "records" && Array.isArray(out)) kept = out;
      } catch (e) {
        console.warn(`[keyring] removal step "${step}" not finished (retried on the next open):`, e);
        failed.push(step);
      }
    }
    // On the account again, as far as this run read it: the records step's list, and a resumed press's start read.
    // Either keeps the screen from saying "Passkey removed" (the end's read may say so later, after the finish).
    if (Array.isArray(start)) {
      const on = new Set(start.map((a) => a.toLowerCase()));
      kept = [...kept, ...lockedOut.filter((g) => on.has(g))];
    }
    kept = [...new Set(kept.map((a) => a.toLowerCase()))];
    // Kept with what is left, so a resume (the tab closed during the finish) still knows; a newer read replaces it.
    const withKept = (q: PendingRotation): PendingRotation => {
      const { kept: _earlier, ...rest } = q;
      return kept.length > 0 ? { ...rest, kept } : rest;
    };
    // Nothing of the finish starts until the lock-out is whole: the server refuses a save under the new keys until it
    // reads them, and a lock-out left over is retried first ("Try again", or the next open) - then the finish runs.
    const finish = failed.length > 0 ? [] : FINISH_STEPS.filter((st) => todo.includes(st));
    const leftNow = AFTER_STEPS.filter((st) => failed.includes(st as LockoutStep) || (FINISH_STEPS.includes(st as FinishStep) && todo.includes(st)));
    const book = pendingBook(s, p);

    /** The pending removal saved with what is left (cleared when nothing is), then the end's read under Safe. */
    const conclude = async (left: AfterStep[]): Promise<Omit<FinishResult, "stopped">> => {
      await book.flush();
      if (left.length === 0) await s.clearPending();
      else await s.savePending({ ...withKept(book.get()), after: left });
      // Under Safe: say so when a removed passkey is on the account at the end. Unread = said nothing (a hint, never a gate).
      let relisted: string[] = [];
      let end: string[] | "error" | null = null;
      let owedAfter: string[] = [];
      if (s.listedAfterFlip) {
        end = await s.listedAfterFlip(p.flipBlock ?? 0).catch(() => "error" as const);
        if (end !== "error") {
          const on = new Set(end.map((a) => a.toLowerCase()));
          relisted = lockedOut.filter((g) => on.has(g));
          if (failed.length === 0) owedAfter = await owedAgainst(on);
        }
      }
      const again = againAfterResume({ resumed, start, end, unfinished: left.length, going: p.going });
      return { unfinished: left, relisted, again, ...(owedAfter.length > 0 ? { owedAfter } : {}) };
    };
    /**
     * Rule 1.5: the ring's compare-and-swap does not stop a plain removal landing between the planning read and the
     * flip - the new ring then holds the NEW secret for a key just taken off. So the ring that landed is checked against
     * the end's read (floored at the flip's block): an entry not on the list is owed again, and this is not "removed".
     * Safe only (the Kernel has no such read); unread = said nothing (the doors' read shows "Finish removing" anyway).
     */
    const owedAgainst = async (on: ReadonlySet<string>): Promise<string[]> => {
      try {
        const [ring, { keyRingMembers }] = await Promise.all([s.fetchRing(p.nextRing!), import("@woco/shared/keyring/ring")]);
        return keyRingMembers(ring)
          .map((m) => m.statement.coOwner.toLowerCase())
          .filter((k) => !on.has(k));
      } catch (e) {
        console.warn("[keyring] the account's keys could not be checked after the removal (shown again if owed):", e);
        return [];
      }
    };

    if (finish.length === 0) {
      const end = await conclude(leftNow);
      const relisted = [...new Set([...kept, ...end.relisted.map((a) => a.toLowerCase())])];
      const owedAfter = end.owedAfter ?? [];
      return {
        ...end,
        relisted,
        keyless,
        owedAfter,
        removed: failed.length === 0 && relisted.length === 0 && owedAfter.length === 0,
        events,
        finishing: null,
        ran: true,
        ...(p.emailSignIn ? { emailSignIn: true as const } : {}),
        ...(p.code ? { code: true as const } : {}),
      };
    }

    // Rule 1.5 before anything says "removed" (Fable PR 3a sign-off S2), so the first result never says it and the
    // end then un-says it: a resumed press's start read (this run, floored at the flip) or one read like the end's.
    // The end's read stays the final word.
    let owedNow: string[] = [];
    if (s.listedAfterFlip) {
      const listed = Array.isArray(start) ? start : await s.listedAfterFlip(p.flipBlock ?? 0).catch(() => "error" as const);
      if (listed !== "error") owedNow = await owedAgainst(new Set(listed.map((a) => a.toLowerCase())));
    }
    // What is left as the finish starts, so a tab closed during it resumes only that.
    await book.update((q) => ({ ...withKept(q), after: leftNow }));
    const finishing = finishLanes(s, keys, ctx, book, finish)
      .then(async (r): Promise<FinishResult> => {
        if (r.stopped) return { unfinished: leftNow, relisted: [], again: [], stopped: true };
        const end = await conclude(AFTER_STEPS.filter((st) => r.left.includes(st as FinishStep)));
        return { ...end, stopped: false };
      })
      .finally(unbind);
    handedOff = true;
    // Handled here too: it may settle before the caller takes it.
    finishing.catch(() => {});
    // Owed again as of now; the finish's end read says it again (`FinishResult.owedAfter`), the final word.
    return {
      unfinished: [],
      keyless,
      relisted: kept,
      again: [],
      owedAfter: owedNow,
      removed: kept.length === 0 && owedNow.length === 0,
      events,
      finishing,
      ran: true,
      ...(p.emailSignIn ? { emailSignIn: true as const } : {}),
      ...(p.code ? { code: true as const } : {}),
    };
  } finally {
    if (!handedOff) unbind();
  }
}
