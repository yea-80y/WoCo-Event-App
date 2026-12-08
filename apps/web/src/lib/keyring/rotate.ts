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
 *   3. copy      events, site configs, profile under the new signer (nothing reads them yet)
 *   4. ring      S' sealed to every remaining passkey, earlier secrets under it; stored
 *   5. flip      ONE op: the passkey off the list AND the anchor onto the new ring, and the
 *                account's ledger2 events onto the organiser key S' derives (the removed
 *                passkey can derive the old one). Before it, readers follow the old keys;
 *                after it, the new - never a mix
 *   6. adopt     this device holds S' as current
 *   7. after     the server told; the passkey's device record removed; any events the flip
 *                could not carry moved to the new organiser key; site pointers, live sites,
 *                event pages and names moved; the contact list re-sealed; ticket receipts
 *                re-sealed at the new generation's topics; likes and follows re-made under
 *                the new signer
 *
 * A step before the flip that fails leaves the account exactly as it was (the removed
 * passkey still works, nothing changed). After the flip the removal is done; what is
 * left is retried on the next open, and the person is told which addresses to update
 * themselves.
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
}

export type AfterStep = "server" | "sites" | "pages" | "list" | "receipts" | "records" | "organiser" | "social";
// The removed passkey's device record goes right after the server is told: it is what
// signs that passkey out, and the redeploys after it can take minutes. The organiser key
// next: an event left on the old key is one the removed passkey can still sign for.
export const AFTER_STEPS: readonly AfterStep[] = ["server", "records", "organiser", "sites", "pages", "list", "receipts", "social"];

export type RotationProgress =
  | { step: "keys" }
  | { step: "events"; done: number; total: number }
  | { step: "sites" }
  | { step: "profile" }
  | { step: "onchain" }
  /** Past the flip: which step, and how far through it (0 of 0 until the step knows its count). */
  | { step: "after"; part: AfterStep; done: number; total: number };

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
  copyEvents(keys: NewKeys, progress: (done: number, total: number) => void): Promise<void>;
  copySiteConfigs(keys: NewKeys): Promise<void>;
  copyProfile(keys: NewKeys): Promise<void>;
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
   * asking whether a later anchor is built on ours); `flipBlock`: where it landed, 0 when not known.
   */
  after: Record<AfterStep, (keys: NewKeys, ctx: AfterContext, progress: (done: number, total: number) => void) => Promise<void>>;
  progress(p: RotationProgress): void;
}

export class RotationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RotationRefusedError";
  }
}

/** The flip did not land, or a reorg took it away: nothing else changed, and the removal can be finished. */
const NOT_LANDED_MESSAGE = "Your account's new keys didn't land - nothing else was changed. Try again.";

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
  s.progress({ step: "onchain" });
  const verdict = await s.confirmFlip({ prev: p.prevRing, next: p.nextRing!, gen: p.gen, block: p.flipBlock ?? null });
  if (verdict === "held") return;
  if (verdict === "unconfirmed") throw new FlipUnconfirmedError();
  const { flipBlock: _gone, ...unlanded } = p;
  await s.savePending(unlanded);
  throw new Error(NOT_LANDED_MESSAGE);
}

export interface RotationResult {
  /** Post-flip steps that did not finish; retried on the next open. */
  unfinished: AfterStep[];
  /** Passkeys left without the new keys (no ring entry to seal to): they must be set up again. */
  keyless: string[];
  /** Under Safe: removed passkeys on the account again at the end ({@link relistedMessage}). */
  relisted: string[];
  /** Under Safe: keys this press removes in a second rotation ({@link againAfterResume}); [] for none. */
  again: string[];
}

const NOTHING: RotationResult = { unfinished: [], keyless: [], relisted: [], again: [] };

/**
 * The removed passkeys' device records - for those still off the account. One on the list again (added back since,
 * or a removal some other path undid) keeps its record: a listed co-owner whose record is revoked is signed out
 * (DEVICE_REMOVED) and forgets the account. An unread list is not done: retried at the next open.
 */
export async function removeRecordsOffList(
  going: readonly string[],
  readCoOwners: () => Promise<string[] | "error">,
  removeRecord: (key: string) => Promise<void>,
): Promise<void> {
  const list = await readCoOwners();
  if (list === "error") throw new Error("the account's passkeys could not be read");
  const listed = new Set(list.map((a) => a.toLowerCase()));
  for (const key of going) if (!listed.has(key.toLowerCase())) await removeRecord(key);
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
export async function rotateOnRemoval(
  s: RotationSteps,
  going: readonly string[],
  opts: { resume?: boolean } = {},
): Promise<RotationResult> {
  const parent = s.parent.toLowerCase();
  const self = s.self.toLowerCase();
  const requested = [...new Set(going.map((g) => g.toLowerCase()))].sort();
  let pending = await s.loadPending();
  if (pending && pending.parent !== parent) pending = null;

  const anchor = await s.readAnchor();
  if (anchor === "error") throw new RotationRefusedError("Couldn't read your account's keys - nothing was changed. Try again.");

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

  let keyless: string[] = [];
  let sentFlip = false;
  if (!pending || pending.phase === "copying") {
    // Copying never resumes into a different removal than the one asked for.
    const samePending = pending && (opts.resume || requested.join() === [...pending.going].sort().join());
    const goingNow = samePending ? pending!.going.map((g) => g.toLowerCase()) : requested;
    if (goingNow.length === 0) throw new RotationRefusedError("Pick a passkey to remove.");
    if (goingNow.includes(self)) throw new RotationRefusedError("Remove this passkey from another of your passkeys.");
    const held = s.chain?.ringRef ?? null;
    if (anchor !== held) throw new RotationRefusedError("Your account's keys changed on another device. Open this page again, then remove the passkey.");
    const list = await s.readCoOwners();
    if (list === "error") throw new RotationRefusedError("Couldn't read your passkeys - nothing was changed. Try again.");
    const remaining = list.map((a) => a.toLowerCase()).filter((a) => !goingNow.includes(a));
    if (remaining.length === 0) throw new RotationRefusedError("This is the only passkey on the account. Add another before removing it.");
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

    const gen = (s.chain?.gen ?? 0) + 1;
    // The SAME S' only for the same removal against the same ring: a ring sealed with an
    // earlier attempt's secret may already be stored, and its flip may even land.
    if (!samePending || pending!.prevRing !== anchor || pending!.gen !== gen) {
      // Under Safe each going passkey's record now, so its revoke can never hit one written since (Q4).
      const grantNonces = s.grantNoncesOf ? await s.grantNoncesOf(goingNow) : undefined;
      if (grantNonces === "error") throw new RotationRefusedError("Couldn't read your passkeys - nothing was changed. Try again.");
      pending = { v: 1, parent, going: goingNow, gen, secret: s.newSecret(), prevRing: anchor, phase: "copying", ...(grantNonces ? { grantNonces } : {}) };
      await s.savePending(pending);
    }
    s.progress({ step: "keys" });
    const keys = await s.keysOf(pending!.secret);

    s.progress({ step: "events", done: 0, total: 0 });
    await s.copyEvents(keys, (done, total) => s.progress({ step: "events", done, total }));
    s.progress({ step: "sites" });
    await s.copySiteConfigs(keys);
    s.progress({ step: "profile" });
    await s.copyProfile(keys);

    // Members: everyone remaining who has an entry in the current ring, and this device.
    const { keyRingMembers } = await import("@woco/shared/keyring/ring");
    const members: KeyRingMember[] = ring ? keyRingMembers(ring).filter((m) => remaining.includes(m.statement.coOwner)) : [];
    if (!members.some((m) => m.statement.coOwner === self)) members.push(await s.selfMember());
    keyless = remaining.filter((a) => !members.some((m) => m.statement.coOwner === a));

    s.progress({ step: "onchain" });
    const nextRing = await s.storeRing({ gen, secret: pending!.secret, prevRing: anchor, members });
    // An earlier flip's block (one never confirmed) is not this flip's. Its ring stays known: its op may still land.
    const { flipBlock: _earlier, ...unflipped } = pending!;
    const earlierRings =
      unflipped.nextRing && unflipped.nextRing !== nextRing
        ? [...(unflipped.earlierRings ?? []), unflipped.nextRing].slice(-MAX_EARLIER_RINGS)
        : unflipped.earlierRings;
    pending = { ...unflipped, nextRing, ...(earlierRings?.length ? { earlierRings } : {}) };
    await s.savePending(pending);
    // Read last, so the fewest events can be registered between this read and the flip;
    // the "organiser" step after it catches any that were.
    const move = await s.organiserKeyMove(keys);
    sentFlip = true;
    const flipped = await s.flip(pending.going, { prev: anchor, next: nextRing }, move);
    if (!flipped.confirmed) throw new Error(NOT_LANDED_MESSAGE);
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
  const p = pending!;
  if ((s.chain?.gen ?? 0) < p.gen || (s.chain?.gen === p.gen && s.chain.secrets.at(-1) !== p.secret)) {
    await s.adopt(chainAfter(s.chain, p.gen, p.nextRing!, p.secret));
  }
  const keys = await s.keysOf(p.secret);
  // A press that resumed an earlier removal of these keys: which of them are on the account as it reaches the steps,
  // through the same floored read as the end's (Fable 3b consult Q4). Safe only; never the automatic resume at open.
  const resumed = !opts.resume && !sentFlip;
  const start = resumed && s.listedAfterFlip ? await s.listedAfterFlip(p.flipBlock ?? 0).catch(() => "error" as const) : null;
  const left: AfterStep[] = [];
  for (const step of p.after ?? AFTER_STEPS) {
    s.progress({ step: "after", part: step, done: 0, total: 0 });
    const progress = (done: number, total: number) => s.progress({ step: "after", part: step, done, total });
    try {
      await s.after[step](keys, {
        going: p.going,
        ring: p.nextRing!,
        flipBlock: p.flipBlock ?? 0,
        prevRing: p.prevRing,
        gen: p.gen,
        ...(p.grantNonces ? { grantNonces: p.grantNonces } : {}),
      }, progress);
    } catch (e) {
      console.warn(`[keyring] removal step "${step}" not finished (retried on the next open):`, e);
      left.push(step);
    }
  }
  if (left.length === 0) await s.clearPending();
  else await s.savePending({ ...p, after: left });
  // Under Safe: say so when a removed passkey is on the account at the end. Unread = said nothing (a hint, never a gate).
  let relisted: string[] = [];
  let end: string[] | "error" | null = null;
  if (s.listedAfterFlip) {
    end = await s.listedAfterFlip(p.flipBlock ?? 0).catch(() => "error" as const);
    if (end !== "error") {
      const on = new Set(end.map((a) => a.toLowerCase()));
      relisted = p.going.filter((g) => on.has(g.toLowerCase()));
    }
  }
  const again = againAfterResume({ resumed, start, end, unfinished: left.length, going: p.going });
  return { unfinished: left, keyless, relisted, again };
}
