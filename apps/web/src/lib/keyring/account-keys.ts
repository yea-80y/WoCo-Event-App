/**
 * The account's later secrets on this device (#186): loading them after an unlock,
 * checking them against the chain, taking a newer ring, putting passkeys into the ring,
 * and the removal that moves the account to new keys.
 *
 * Loaded lazily: the auth store (in every page load) keeps only the state and the
 * gates that read it, and lends both here through `AccountKeysHost` - the same
 * "the store lends state, not flows" shape as `co-owner-flows.ts`.
 */
import { deriveFeedSignerKey, parseDeviceGrant, type PasskeyAccountKeys } from "@woco/shared";
import type { KeyRing, KeyRingMember } from "@woco/shared/keyring/ring";
import {
  currentSecretOf,
  secretsThrough,
  hasLockedChain,
  openLockedChain,
  restoreChainWindow,
  storeLockedChain,
  writeChainWindow,
  type AccountChain,
} from "../auth/account-chain.js";
import { SEED_UNLOCK_POLICY } from "../auth/seed-unlock-policy.js";
import { stackKey } from "../auth/stack-key.js";
import type { CoOwnerHost } from "../auth/co-owner-flows.js";
import type { OrganiserKeyMove } from "../auth/co-owner-calls.js";
import type { SafeAccountKeyMove } from "../auth/safe-account.js";
import type { SafeCoOwnerHost } from "../auth/safe-co-owner-flows.js";
import type { FinishProgress, FinishResult, PendingRotation, RotationProgress, RotationResult } from "./rotate.js";
import { carriedHoldAt, dropCarriedHold } from "./carried-hold.js";

/**
 * "passkeys-only" (5b4b-3, Fable design consult 12-08 Q3): a login with no box key (email) on an account whose ring
 * has moved past generation 0. It can never open the newer secret, so nothing signs or seals for it from here: final,
 * not "behind".
 */
export type KeysVerdict = "pending" | "ok" | "behind" | "keyless" | "foreign" | "unknown" | "passkeys-only";

/**
 * What the key-ring box says. "attention" (5b4b, Safe): ledger v3's account key for this account is not the one
 * this device holds - set elsewhere, or read back off after this device's own removal. Shown, never moved.
 */
export type KeyRingNotice = "keyless" | "changed" | "attention";

/** A removal past its lock-out, for its done screen. */
export interface RemovalDone {
  /** Steps after the flip still to do; retried at the next unlock. */
  unfinished: string[];
  /** Passkeys left without the new keys. */
  keyless: string[];
  /** Removed passkeys on the account again (Safe) - `relistedMessage` in rotate.ts. */
  relisted: string[];
  /** The account had events moved - so any door pass made before now stopped working. */
  hadEvents: boolean;
  /** The passkey is locked out (`RotationResult.removed`): only then does the screen say "Passkey removed". */
  removed: boolean;
  /**
   * Under Safe: another passkey was taken off while this ran, and the new keys reached it (`RotationResult.owedAfter`,
   * PR 3 rule 1.5) - its removal is owed now. Absent = no.
   */
  owedAgain?: boolean;
  /** "Finish removing" (PR 3 Q1): the passkey was already off the account; this moved the keys away from it. */
  finishedOwed?: boolean;
  /** "Turn off email sign-in" (PR 3 Q4): the key that went was the email sign-in - its words, never "Passkey removed". */
  emailSignIn?: boolean;
  /** What went was a recovery code (two doors PR 3): words only. */
  code?: boolean;
}

/** A removal this device began and did not finish, for its box. */
export interface PendingRemoval {
  going: string[];
  /** Its flip landed but no safe head showed it in time (5b4b-1b): being confirmed, not "didn't finish". */
  confirming?: boolean;
  /**
   * "Finish removing" (PR 3 Q1) - the move that names nobody: the passkey is already off the account; what is left is
   * moving the keys. Not set for an ordinary removal that also drops an owed key: its passkey still works until then.
   */
  owed?: boolean;
  /** The key going is the email sign-in ("Turn off email sign-in", PR 3 Q4): words only. */
  emailSignIn?: boolean;
  /** Every key going is a recovery code (two doors PR 3): words only. */
  code?: boolean;
}

/** The box for a removal this device began and did not finish, from what it stored. */
export function pendingRemovalOf(p: { going: string[]; emailSignIn?: true; code?: true }, confirming?: boolean): PendingRemoval {
  return {
    going: p.going,
    ...(confirming !== undefined ? { confirming } : {}),
    ...(p.going.length === 0 ? { owed: true } : {}),
    ...(p.emailSignIn ? { emailSignIn: true } : {}),
    ...(p.code ? { code: true } : {}),
  };
}

export interface UnlockedSeed {
  seedAddress: string;
  parent: string;
  seed: string;
  expiresAt: number | null;
  chain: AccountChain | null;
}

/** What the auth store lends: its state, and the steps only it can take. */
export interface AccountKeysHost {
  /**
   * This sign-in holds a box key (a passkey's PRF output gives one), so a key ring can seal to it and it can open
   * one. What the sign-in HOLDS, never which kind it is (owner rule (a), 12-07): a door without one (email) holds
   * generation 0 only and has its own path (`verifySeedOnlyKeys`, `ringForSeedOnlyAdd`).
   */
  holdsBoxSeed(): boolean;
  deviceRole(): boolean;
  unlocked(): UnlockedSeed | null;
  setChain(chain: AccountChain): void;
  lockGen(): number;
  /** The keys this tab's last passkey ceremony derived (the sign-in window hands them
   *  over); null until one has run. */
  passkeyKeys(): PasskeyAccountKeys | null;
  ownerKey(): string | null;
  /** This passkey's own address (its key on the co-owner list). */
  self(): string | null;
  relock(): void;
  setVerdict(v: KeysVerdict): void;
  setNotice(n: KeyRingNotice | null): void;
  commitSigner(): void;
  /** The store's gates: the verdict, waited for (and caught up once with `prompt`). */
  requireCurrentKeys(opts: { prompt?: boolean }): Promise<void>;
  currentKeysConfirmed(): Promise<boolean>;
  anchorMemo(): { account: string; ref: string | null; at: number } | null;
  setAnchorMemo(m: { account: string; ref: string | null; at: number }): void;
  ensurePasskeyKey(): Promise<void>;
  ensureKernel(): Promise<void>;
  kernel(): import("../auth/kernel-account.js").BuiltKernel | null;
  coOwnerHost(): CoOwnerHost;
  removeRecordAfterList(parent: string, key: string, bind?: { grantNonce: string | null }): Promise<void>;
  signTypedDataAsHolder(typed: unknown): Promise<string>;
  setRemovalProgress(p: RotationProgress | null): void;
  setPendingRemoval(p: PendingRemoval | null): void;
  setRemovalDone(d: RemovalDone): void;
  /** The done screen as shown now; null once dismissed. */
  removalDone(): RemovalDone | null;
  /** The background finish's progress, null when none runs (or it ended). */
  setRemovalFinishing(p: FinishProgress | null): void;
  /** The account (Kernel) signed in, whether or not its keys are open. */
  parent(): string | null;
  seedLockedMessage(): string;
  /**
   * The account's ring anchor, on the account's own chain (5b3, Fable C9): the Kernel's reader on
   * Arbitrum, the Safe state read on Base. "error" = nobody answered usably - nothing signs then.
   */
  readRingAnchor(account: string): Promise<string | null | "error">;
  /**
   * The signed-in Safe account's handle (5b4b), null under the Kernel: every list read and owner op below goes
   * through it on Base, never through a Kernel reader. A write nobody tapped for wraps it in `quietSafeHost`.
   */
  safe(): { coOwnerHost(): Promise<SafeCoOwnerHost> } | null;
}

/** The passkeys on the account's own chain, and whether it keeps a ring (more than one, or one already). */
async function listedOnChain(
  h: AccountKeysHost,
  parent: string,
  self: string,
  hasRing: boolean,
): Promise<{ listed: string[]; coOwned: boolean } | "error"> {
  const safe = h.safe();
  if (safe) {
    try {
      const listed = await (await import("./safe-keys.js")).safeRingListed(await safe.coOwnerHost());
      return { listed, coOwned: hasRing || listed.length > 1 };
    } catch (e) {
      console.warn("[auth] the account's passkeys could not be read:", e);
      return "error";
    }
  }
  const kernel = await import("../auth/kernel-account.js");
  const root = await kernel.readKernelRoot(parent);
  if (root === "error") return "error";
  const listed = root === "weighted" ? await kernel.readCoOwners(parent) : [self];
  if (listed === "error" || listed === null) return "error";
  return { listed, coOwned: root === "weighted" };
}

/** The passkeys on the signed-in account's own chain now, lower case, by stack; "error" when unread. */
export async function listedPasskeys(h: AccountKeysHost): Promise<string[] | "error"> {
  const parent = h.parent()?.toLowerCase();
  const self = h.self();
  // Under Safe the list is the account's owners whoever asks - an email door too (5b4b-3 PR 2); only the Kernel's
  // single-owner answer is this passkey.
  if (!parent || (!self && !h.safe())) return "error";
  const onChain = await listedOnChain(h, parent, self ?? "", true);
  return onChain === "error" ? "error" : onChain.listed.map((a) => a.toLowerCase());
}

export const PASSKEYS_ONLY_MESSAGE = "Your account's keys are with your passkeys now - sign in with one.";

export function keysVerdictMessage(v: KeysVerdict): string {
  switch (v) {
    case "behind":
      return "Your account's keys changed on another of your passkeys. Confirm it's you to update this device.";
    case "keyless":
      return "This passkey doesn't have your account's latest keys. Open WoCo on another of your passkeys to set it up.";
    case "foreign":
      return "This device's keys don't match your account. Sign in again.";
    case "passkeys-only":
      return PASSKEYS_ONLY_MESSAGE;
    default:
      return "Couldn't check your account's keys right now - try again in a moment.";
  }
}

/** The anchor, cached briefly for the silent paths that ask it often (fresh at every unlock). */
export async function readAnchor(
  h: Pick<AccountKeysHost, "readRingAnchor" | "anchorMemo" | "setAnchorMemo">,
  account: string,
  opts: { fresh?: boolean } = {},
): Promise<string | null | "error"> {
  const now = Date.now();
  const memo = h.anchorMemo();
  if (!opts.fresh && memo?.account === account && now - memo.at < 30_000) return memo.ref;
  const ref = await h.readRingAnchor(account);
  if (ref !== "error") h.setAnchorMemo({ account, ref, at: now });
  return ref;
}

/** Use `chain` as the account's later secrets from now on (the signer is committed by a verdict). */
function applyChain(h: AccountKeysHost, chain: AccountChain, opts: { persistWindow: boolean }): void {
  const u = h.unlocked();
  if (!u) return;
  h.setChain(chain);
  if (opts.persistWindow) {
    const gen = h.lockGen();
    void writeChainWindow(u.seedAddress, u.parent, chain, u.expiresAt, () => gen === h.lockGen()).catch((e) =>
      console.warn("[auth] could not keep the account keys' window (non-fatal):", e),
    );
  }
}

/**
 * The account's later secrets, right after its seed unlocked: opened with the passkey
 * when a ceremony just ran, else from the window copy, then checked against the chain.
 * A seed restored from its window while the chain's window copy is missing - but a
 * locked chain exists - is relocked rather than run on generation 0. ANY failure leaves
 * the verdict short of "ok": nothing then signs or seals (fail closed).
 */
export async function loadAccountChain(
  h: AccountKeysHost,
  seedAddr: string,
  parent: string,
  gen: number,
  mode: "window" | "unlock",
): Promise<void> {
  const current = () => gen === h.lockGen() && h.unlocked()?.seedAddress === seedAddr && h.unlocked()?.parent === parent;
  try {
    const keys = mode === "unlock" ? h.passkeyKeys() : null;
    if (!h.unlocked()?.chain) {
      const chain = keys ? await openLockedChain(seedAddr, parent, keys.seedKek) : await restoreChainWindow(seedAddr, parent, SEED_UNLOCK_POLICY);
      if (!current()) return;
      if (chain) {
        applyChain(h, chain, { persistWindow: !!keys });
      } else if (!keys && (await hasLockedChain(seedAddr))) {
        console.warn("[auth] account keys have no open window copy - locking until the next confirm");
        if (current()) h.relock();
        return;
      }
    }
    const verdict = await verifyCurrentKeys(h, keys);
    if (!current()) return;
    h.setVerdict(verdict);
    if (verdict === "ok") {
      h.commitSigner();
      // Nobody tapped for these: under Safe they never open the unlock sheet (`quietSafeHost`).
      if (keys) {
        // A co-owned account's passkey with no ring entry yet adds itself, once.
        if (h.unlocked()?.chain?.ringRef !== enrolledAt(seedAddr)) void enrolSelfOnce(h, seedAddr);
        // Under Safe nothing is moved after a removal: the flip set the account key; the unlock only reads it.
        void removalLeftHere(h, seedAddr).then(() => (h.safe() ? accountKeyAtUnlock(h) : organiserKeysLeftBehind(h, seedAddr)));
      }
    }
  } catch (e) {
    console.warn("[auth] account keys could not be checked:", e);
    if (current()) h.setVerdict("unknown");
  }
}

/**
 * Is what this device holds the account's current generation? Reads the anchor (no
 * passkey needed). A newer ring is adopted only with the PRF in hand - its entry opens
 * with this passkey's box key; without it the answer is "behind".
 */
export async function verifyCurrentKeys(h: AccountKeysHost, keys: PasskeyAccountKeys | null): Promise<KeysVerdict> {
  if (!h.holdsBoxSeed()) return "ok";
  const u = h.unlocked();
  if (!u) return "unknown";
  const ref = await readAnchor(h, u.parent, { fresh: true });
  if (ref === "error") return "unknown";
  const held = u.chain?.ringRef ?? null;
  // The contract never clears an entry: none while a ring is held is a lagging read.
  if (ref === held || ref === null) return "ok";
  if (!keys) return "behind";
  return syncKeyRing(h, keys);
}

/**
 * The same question for a login with no box key (an email login, whose only secret is the identity seed its own
 * signature derives), under Safe (5b4b-3, Fable design consult 12-08 Q3). It holds generation 0 and can never hold a
 * later one: "ok" with no ring, or with a generation-0 ring whose keys are this seed's (`verifyCarriedSecrets`); a
 * ring past generation 0 is "passkeys-only", final; a ring that is not this seed's is "foreign". Unread = "unknown":
 * nothing signs or seals then (fail closed). The Kernel keeps "ok" for these logins until 5e (it has no such rings).
 */
export async function verifySeedOnlyKeys(
  h: Pick<AccountKeysHost, "readRingAnchor" | "anchorMemo" | "setAnchorMemo">,
  parent: string,
  seed: string,
  opts: { fresh?: boolean; fetchRing?: (ref: string) => Promise<import("@woco/shared/keyring/ring").KeyRing> } = {},
): Promise<KeysVerdict> {
  const account = parent.toLowerCase();
  const ref = await readAnchor(h, account, { fresh: opts.fresh });
  if (ref === "error") return "unknown";
  if (ref === null) return "ok";
  const [{ verifyCarriedSecrets, KeyRingOpenError }, { hexToBytes }] = await Promise.all([
    import("@woco/shared/keyring/ring"),
    import("@noble/hashes/utils.js"),
  ]);
  let ring: import("@woco/shared/keyring/ring").KeyRing;
  try {
    ring = await (opts.fetchRing ?? (await import("./ring-read.js")).fetchKeyRing)(ref);
  } catch (e) {
    console.warn("[auth] the account's key ring could not be read:", e);
    return "unknown";
  }
  if (ring.gen > 0) return "passkeys-only";
  const s0 = hexToBytes(seed.replace(/^0x/, ""));
  try {
    const opened = await verifyCarriedSecrets(ring, { expectedParent: account, secret: s0, seed: s0 });
    opened.secret.fill(0);
    return "ok";
  } catch (e) {
    if (e instanceof KeyRingOpenError) {
      console.error("[auth] the account's key ring does not belong to this seed - nothing signs");
      return "foreign";
    }
    return "unknown";
  } finally {
    s0.fill(0);
  }
}

/** A device merely BEHIND asks for the passkey once and takes the newer ring. */
export async function catchUp(h: AccountKeysHost): Promise<KeysVerdict> {
  await h.ensurePasskeyKey();
  const keys = h.passkeyKeys();
  const verdict = keys ? await verifyCurrentKeys(h, keys) : "unknown";
  h.setVerdict(verdict);
  if (verdict === "ok") h.commitSigner();
  return verdict;
}

/** Take the account's current key ring, with this passkey's PRF output in hand. */
async function syncKeyRing(h: AccountKeysHost, keys: PasskeyAccountKeys): Promise<KeysVerdict> {
  const u = h.unlocked();
  const coOwner = h.self();
  if (!h.holdsBoxSeed() || !u || !coOwner) return "unknown";
  const gen = h.lockGen();
  const [{ adoptKeyRing }, { fetchKeyRing }, { passkeyBoxKeypairFromSeed }] = await Promise.all([
    import("./adopt.js"),
    import("./ring-read.js"),
    import("@woco/shared/keyring/account-secret"),
  ]);
  const box = passkeyBoxKeypairFromSeed(keys.boxSeed);
  try {
    const res = await adoptKeyRing({
      parent: u.parent,
      coOwner,
      boxSecretKey: box.secretKey,
      seed: u.seed,
      held: u.chain,
      readAnchor: (account) => h.readRingAnchor(account),
      fetchRing: fetchKeyRing,
    });
    const now = h.unlocked();
    const stillOurs = gen === h.lockGen() && now?.seedAddress === u.seedAddress && now.parent === u.parent;
    if (!stillOurs) return "unknown";
    switch (res.status) {
      case "adopted": {
        await storeLockedChain(u.seedAddress, u.parent, res.chain, keys.seedKek);
        const before = u.chain?.gen ?? 0;
        applyChain(h, res.chain, { persistWindow: true });
        if (res.chain.gen > before) h.setNotice("changed");
        return "ok";
      }
      case "none":
      case "current":
      case "older":
        return "ok";
      case "keyless":
        h.setNotice("keyless");
        return "keyless";
      case "foreign":
        console.error("[auth] the account's key ring does not belong to this seed - not used");
        return "foreign";
      default:
        console.warn(`[auth] key ring check: ${res.reason}`);
        return "unknown";
    }
  } finally {
    box.secretKey.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Putting passkeys into the ring
// ---------------------------------------------------------------------------

export type RingChange = { prev: string | null; next: string; chain: AccountChain };

/**
 * The account's key ring for a co-owner change made from this device, stored and ready
 * to ride in the same op - or null when nothing about the ring changes. The ring always
 * includes THIS passkey (a device that changes the account must be able to open its
 * keys), never re-seals to a key that is off the list, and is built only from the
 * CONFIRMED current generation: a device behind refuses rather than fork the ring.
 * `add`: members of passkeys being added whose keys are on this device. `coOwnerAdded`:
 * a passkey is joining whose member is NOT here (a linked device) - this one still goes
 * in, or the newcomer's own enrolment would make a ring without it and lock it out.
 */
export async function ringForChange(
  h: AccountKeysHost,
  add: KeyRingMember[],
  opts: { coOwnerAdded?: boolean } = {},
): Promise<RingChange | null> {
  if (!h.holdsBoxSeed()) return null;
  await h.requireCurrentKeys({ prompt: true });
  const u = h.unlocked();
  const self = h.self();
  const ownerKey = h.ownerKey();
  const keys = h.passkeyKeys();
  if (!u || !self || !ownerKey || !keys) throw new Error(h.seedLockedMessage());
  const [members, { fetchKeyRing }] = await Promise.all([import("./members.js"), import("./ring-read.js")]);
  const ref = await readAnchor(h, u.parent, { fresh: true });
  const held = u.chain?.ringRef ?? null;
  if (ref === "error" || (ref === null && held !== null)) throw new Error(keysVerdictMessage("unknown"));
  if (ref !== held) throw new Error(keysVerdictMessage("behind"));
  const current = ref ? { ref, ring: await fetchKeyRing(ref) } : null;
  const onChain = await listedOnChain(h, u.parent, self, current !== null);
  if (onChain === "error") throw new Error(keysVerdictMessage("unknown"));
  const { listed, coOwned } = onChain;
  // One passkey and nothing added: no ring is needed until the account has a second.
  if (add.length === 0 && !coOwned && !opts.coOwnerAdded) return null;
  const inRing = new Set(current?.ring.entries.map((e) => e.statement.coOwner) ?? []);
  const selfMember = inRing.has(self) ? [] : [await members.memberOf(u.parent, { address: self, privateKey: ownerKey, boxSeed: keys.boxSeed })];
  if (add.length === 0 && selfMember.length === 0) return null;
  const ring = await members.ringWithMembers({
    parent: u.parent,
    seed: u.seed,
    chain: u.chain,
    current,
    onChain: [...listed, ...add.map((m) => m.statement.coOwner)],
    add: [...selfMember, ...add],
    // Under Safe a passkey taken off by a plain removal keeps its entry until a rotation finishes it (PR 3 rule 2.1).
    carryUnlisted: h.safe() !== null,
  });
  const next = await members.storeKeyRing(ring);
  return { prev: ref, next, chain: { ringRef: next, gen: ring.gen, secrets: u.chain?.secrets ?? [] } };
}

/**
 * The key ring for a passkey added from a sign-in with no box key - an email sign-in, under Safe (Fable design consult
 * 12-08 Q1 rule 2) - stored and ready to ride in the add's op. Generation 0, its secret this sign-in's seed (S_0): the
 * entries of the account's listed passkeys kept, the new one added, and none for this sign-in, which has nothing a
 * ring can seal to. Without it the op would add the passkey alone and the next removal's new keys would leave it out.
 * Built only on a FRESH "ok" (`verifySeedOnlyKeys`: no ring, or a generation-0 ring of this seed): past generation 0
 * the seed is not the account's secret any more, and an unread or foreign ring writes nothing.
 */
export async function ringForSeedOnlyAdd(
  h: Pick<AccountKeysHost, "parent" | "safe" | "seedLockedMessage" | "readRingAnchor" | "anchorMemo" | "setAnchorMemo">,
  seed: string,
  add: KeyRingMember,
  io: Partial<SeedOnlyAddIo> = {},
): Promise<RingChange> {
  const parent = h.parent()?.toLowerCase();
  const safe = h.safe();
  if (!safe || !parent) throw new Error(h.seedLockedMessage());
  const members = await import("./members.js");
  const fetchRing = io.fetchRing ?? (await import("./ring-read.js")).fetchKeyRing;
  // One read of the ring: the verdict's own, kept for the build.
  let current: { ref: string; ring: KeyRing } | null = null;
  const verdict = await verifySeedOnlyKeys(h, parent, seed, {
    fresh: true,
    fetchRing: async (ref) => {
      const ring = await fetchRing(ref);
      current = { ref, ring };
      return ring;
    },
  });
  if (verdict !== "ok") throw new Error(keysVerdictMessage(verdict));
  let listed: string[];
  try {
    listed = await (io.listed ?? (async () => (await import("./safe-keys.js")).safeRingListed(await safe.coOwnerHost())))();
  } catch (e) {
    console.warn("[auth] the account's passkeys could not be read:", e);
    throw new Error(keysVerdictMessage("unknown"));
  }
  const held = current as { ref: string; ring: KeyRing } | null;
  const ring = await members.ringWithMembers({
    parent,
    seed,
    chain: null,
    current: held,
    onChain: [...listed, add.statement.coOwner],
    add: [add],
    // Safe only (this path is): a passkey taken off by a plain removal keeps its entry until a rotation (PR 3 rule 2.1).
    carryUnlisted: true,
  });
  const next = await (io.store ?? ((r: KeyRing) => members.storeKeyRing(r)))(ring);
  return { prev: held?.ref ?? null, next, chain: { ringRef: next, gen: ring.gen, secrets: [] } };
}

/** What {@link ringForSeedOnlyAdd} reads and writes: the gateway, the chain's owner list, the ring's storage. */
export interface SeedOnlyAddIo {
  fetchRing(ref: string): Promise<KeyRing>;
  listed(): Promise<string[]>;
  store(ring: KeyRing): Promise<string>;
}

/**
 * The ring this device just named onchain for `parent` is the account's now: hold it as current. False when it was not
 * taken: locked, or another account is signed in here since the change was sent - whose keys this ring is not.
 */
export async function adoptOwnRing(h: AccountKeysHost, parent: string, chain: AccountChain): Promise<boolean> {
  const u = h.unlocked();
  const keys = h.passkeyKeys();
  if (!u || !keys || u.parent.toLowerCase() !== parent.toLowerCase()) return false;
  await storeLockedChain(u.seedAddress, u.parent, chain, keys.seedKek);
  if (h.unlocked()?.parent !== u.parent) return false;
  applyChain(h, chain, { persistWindow: true });
  h.setAnchorMemo({ account: u.parent, ref: chain.ringRef, at: Date.now() });
  h.setVerdict("ok");
  h.commitSigner();
  return true;
}

/**
 * Put THIS passkey into the account's key ring when it holds the current keys but has no
 * entry yet - a device just linked, or one from before key rings. One sponsored op, once;
 * a failure is retried at the next unlock. Without an entry, the next removal would leave
 * this device without the account's new keys.
 */
export function enrolSelfInKeyRing(h: AccountKeysHost): Promise<void> {
  // A link's sign-in starts this twice at once (the link and the unlock): the second
  // would store another ring and spend a sponsored op only to fail the anchor's swap.
  return (enrolling ??= enrolSelf(h).finally(() => (enrolling = null)));
}

let enrolling: Promise<void> | null = null;

async function enrolSelf(h: AccountKeysHost): Promise<void> {
  // A sign-out or another account signing in meanwhile: the Kernel built below would be
  // THAT account's, and naming this account's ring on it leaves it unreadable.
  const gen = h.lockGen();
  const parent = h.unlocked()?.parent;
  try {
    if (!h.holdsBoxSeed() || h.deviceRole() || !(await h.currentKeysConfirmed())) return;
    const ring = await ringForChange(h, []);
    if (!ring) return;
    const safe = h.safe();
    if (safe) {
      const sh = await safe.coOwnerHost();
      if (!parent || gen !== h.lockGen() || h.unlocked()?.parent !== parent) return;
      const { quietSafeHost, safeSetRing } = await import("./safe-keys.js");
      const res = await safeSetRing(quietSafeHost(sh), { prev: ring.prev, next: ring.next });
      if (res.confirmed) await adoptOwnRing(h, parent, ring.chain);
      return;
    }
    await h.ensureKernel();
    const kernel = h.kernel();
    if (!kernel || !parent || gen !== h.lockGen() || h.unlocked()?.parent !== parent) return;
    const { setKeyRingAlone } = await import("../auth/kernel-account.js");
    const res = await setKeyRingAlone(kernel, { prev: ring.prev, next: ring.next });
    if (res.confirmed) await adoptOwnRing(h, parent, ring.chain);
  } catch (e) {
    console.warn("[auth] could not add this passkey to the account's keys yet (retried at the next unlock):", e);
  }
}

/**
 * Where a passkey's enrolment mark is kept: by stack (5b3), because the same passkey key is a
 * co-owner of a different account - with a different ring - on each stack.
 */
export const enrolledKey = (seedAddr: string) => stackKey(`woco:keyring:enrolled:${seedAddr}`);

/** The ring this passkey last confirmed itself in, so an unlock does not re-check it every time. */
function enrolledAt(seedAddr: string): string | null {
  try {
    return globalThis.localStorage?.getItem(enrolledKey(seedAddr)) ?? null;
  } catch {
    return null;
  }
}

async function enrolSelfOnce(h: AccountKeysHost, seedAddr: string): Promise<void> {
  await enrolSelfInKeyRing(h);
  const ref = h.unlocked()?.chain?.ringRef;
  if (!ref) return;
  try {
    const { fetchKeyRing } = await import("./ring-read.js");
    const ring = await fetchKeyRing(ref);
    if (ring.entries.some((e) => e.statement.coOwner === seedAddr)) {
      globalThis.localStorage?.setItem(enrolledKey(seedAddr), ref);
    }
  } catch {
    /* checked again at the next unlock */
  }
}

/**
 * Events still on an older generation's organiser key, moved from ANY of the account's
 * passkeys (Fable sign-off 2026-11-02). A removal's own op carries some; the rest sit in
 * the removing device's pending record, which may never open again (cleared, lost) - and
 * nothing else would ever move them. So each device, once per ring: a whole chain read,
 * the moves, then a mark. Anything short of that is tried again at the next unlock. A
 * ring checked stays checked: events registered under it already name its key.
 */
function organiserKeysLeftBehind(h: AccountKeysHost, seedAddr: string): Promise<void> {
  return (movingKeys ??= moveKeysLeftBehind(h, seedAddr).finally(() => (movingKeys = null)));
}

let movingKeys: Promise<void> | null = null;

const organiserKeysMark = (seedAddr: string) => stackKey(`woco:keyring:organiser-keys:${seedAddr}`);

async function moveKeysLeftBehind(h: AccountKeysHost, seedAddr: string): Promise<void> {
  // This passkey's own enrolment, fired at the same unlock, may be moving the anchor:
  // two ops at once and one is refused. The ring is read after it.
  if (enrolling) await enrolling.catch(() => {});
  const gen = h.lockGen();
  const u = h.unlocked();
  const ring = u?.chain?.ringRef;
  // Generation 0 never moved: every event names the key it was registered with.
  if (!u || !ring || (u.chain?.gen ?? 0) < 1) return;
  try {
    if (globalThis.localStorage?.getItem(organiserKeysMark(seedAddr)) === ring) return;
    if (!h.holdsBoxSeed() || h.deviceRole() || !(await h.currentKeysConfirmed())) return;
    // A removal still finishing here moves them itself.
    const { hasPendingRotation } = await import("./pending-rotation.js");
    if (await hasPendingRotation(seedAddr)) return;
    const [{ ledgerWithEventKeys, organiserKeysDue }, { deriveOrganiserKey }, { MAX_ORGANISER_KEY_IDS }, flows] =
      await Promise.all([
        import("./organiser-event-scan.js"),
        import("@woco/shared/crypto/organiser-key"),
        import("@woco/shared/ticket/ledger2"),
        import("../auth/co-owner-flows.js"),
      ]);
    // No ledger in this build: nothing to move, and no mark - a build that has one checks.
    const deployment = await ledgerWithEventKeys();
    if (!deployment) return;
    const derived = deriveOrganiserKey(currentSecretOf(u.seed, u.chain));
    const key = derived.address.toLowerCase();
    derived.privateKey.fill(0);
    const due = await organiserKeysDue(u.parent, key, deployment, { strict: true });
    // Before each op and the mark, from the CHAIN: another passkey may have removed one
    // and moved the account on while the scan ran. Its events then name the NEWER key, and
    // moving them "back" to this ring's key would hand them to the passkey just removed
    // (Fable re-check 2026-11-02). Signed out, or another account in: not this Kernel.
    const stillHere = async () =>
      gen === h.lockGen() && h.unlocked()?.parent === u.parent && (await readAnchor(h, u.parent, { fresh: true })) === ring;
    for (let i = 0; i < due.ids.length; i += MAX_ORGANISER_KEY_IDS) {
      if (!(await stillHere())) return;
      await flows.moveOrganiserKey(h.coOwnerHost(), { ledger: due.ledger, ids: due.ids.slice(i, i + MAX_ORGANISER_KEY_IDS), key });
    }
    if (await stillHere()) globalThis.localStorage?.setItem(organiserKeysMark(seedAddr), ring);
  } catch (e) {
    console.warn("[auth] events not yet moved to your account's current key (retried at the next unlock):", e);
  }
}

/**
 * Under Safe, what replaces the catch-up above (Fable 5b4 consult Q3 c): ledger v3's account key, read. Zero or
 * this device's current organiser key: nothing to say. Any other: "attention" - never an automatic move, since a
 * move from here is exactly how an out-of-date device would hand events back to an older key. The repair is a
 * deliberate rotation (removing a passkey). Sends nothing.
 */
async function accountKeyAtUnlock(h: AccountKeysHost): Promise<void> {
  // This passkey's enrolment, started by the same unlock, reads first.
  if (enrolling) await enrolling.catch(() => {});
  const safe = h.safe();
  const gen = h.lockGen();
  const u = h.unlocked();
  if (!safe || !u || !h.holdsBoxSeed() || h.deviceRole()) return;
  try {
    if (!(await h.currentKeysConfirmed())) return;
    // The chain as confirmed: an adoption during that check may have replaced the one read above.
    const now = h.unlocked();
    if (!now || now.parent !== u.parent || gen !== h.lockGen()) return;
    const [{ deriveOrganiserKey }, { safeAccountKeyAtUnlock }] = await Promise.all([
      import("@woco/shared/crypto/organiser-key"),
      import("./safe-keys.js"),
    ]);
    const derived = deriveOrganiserKey(currentSecretOf(now.seed, now.chain));
    const current = derived.address.toLowerCase();
    derived.privateKey.fill(0);
    const verdict = await safeAccountKeyAtUnlock(await safe.coOwnerHost(), current, now.chain?.ringRef ?? null);
    if (verdict === "attention" && gen === h.lockGen() && h.unlocked()?.parent === u.parent) h.setNotice("attention");
  } catch (e) {
    console.warn("[auth] the account's organiser key was not checked (again at the next unlock):", e);
  }
}

// ---------------------------------------------------------------------------
// A passkey left out of the keys: one asks, another gives
// ---------------------------------------------------------------------------

/**
 * Give the account's keys to a passkey ALREADY on it that a removal left without them:
 * its member (sent through a code) goes into the ring, the same generation, in one op.
 * A passkey not on the onchain list is refused - adding one is "Add a device".
 */
export async function giveKeysTo(h: AccountKeysHost, wire: unknown): Promise<void> {
  const parent = h.parent()?.toLowerCase();
  const self = h.self();
  if (!h.holdsBoxSeed() || !parent || !self) throw new Error(h.seedLockedMessage());
  const { memberFromWire } = await import("./members.js");
  const member = await memberFromWire(wire, parent);
  if (!member) throw new Error("That code isn't from one of your passkeys.");
  const who = member.statement.coOwner;
  if (who === self) throw new Error("That code is from this device. Scan the one on the other device.");
  const safe = h.safe();
  let list: string[] | null | "error";
  if (safe) {
    const onChain = await listedOnChain(h, parent, self, true);
    list = onChain === "error" ? "error" : onChain.listed;
  } else {
    list = await (await import("../auth/kernel-account.js")).readCoOwners(parent);
  }
  if (list === "error" || list === null) throw new Error(keysVerdictMessage("unknown"));
  if (!list.map((a) => a.toLowerCase()).includes(who)) {
    throw new Error("That passkey isn't on your account. To add a device, use Add a device in Account & security.");
  }
  const ring = await ringForChange(h, [member]);
  if (!ring) throw new Error(keysVerdictMessage("unknown"));
  if (safe) {
    const { safeSetRing } = await import("./safe-keys.js");
    const res = await safeSetRing(await safe.coOwnerHost(), { prev: ring.prev, next: ring.next });
    if (!res.confirmed) throw new Error("Couldn't save the keys - nothing changed. Try again.");
    await adoptOwnRing(h, parent, ring.chain);
    return;
  }
  const { setKeyRingAlone } = await import("../auth/kernel-account.js");
  await h.ensureKernel();
  const kernel = h.kernel();
  if (!kernel) throw new Error(h.seedLockedMessage());
  const res = await setKeyRingAlone(kernel, { prev: ring.prev, next: ring.next });
  if (!res.confirmed) throw new Error("Couldn't save the keys - nothing changed. Try again.");
  await adoptOwnRing(h, parent, ring.chain);
}

/**
 * This passkey, left out of the account's keys, asks another for them: shows a code
 * with its member, waits until it is in the ring, then takes the ring. The ring read
 * right after the other device saved it may lag, so it is read a few times.
 */
export async function requestKeys(
  h: AccountKeysHost,
  opts: { onCode: (code: { typed: string; qr: string }) => void; signal?: AbortSignal },
): Promise<KeysVerdict> {
  await h.ensurePasskeyKey();
  const u = h.unlocked();
  const keys = h.passkeyKeys();
  const ownerKey = h.ownerKey();
  const self = h.self();
  if (!h.holdsBoxSeed() || !u || !keys || !ownerKey || !self) throw new Error(h.seedLockedMessage());
  const [{ memberOf, memberToWire }, { runGetKeys }, { apiBase }] = await Promise.all([
    import("./members.js"),
    import("../auth/device-link.js"),
    import("../api/http.js"),
  ]);
  const member = await memberOf(u.parent, { address: self, privateKey: ownerKey, boxSeed: keys.boxSeed });
  await runGetKeys(opts, { apiBase, member: memberToWire(member) });
  let verdict: KeysVerdict = "unknown";
  for (const waitMs of [0, 2000, 5000]) {
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    verdict = await verifyCurrentKeys(h, h.passkeyKeys());
    if (verdict === "ok") break;
  }
  h.setVerdict(verdict);
  if (verdict === "ok") {
    h.commitSigner();
    h.setNotice(null);
  }
  return verdict;
}

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

/**
 * A removal this device began and did not finish, found at an unlock. Past its flip the
 * removed passkey is already off and the account on new keys: what is left (moving what
 * readers follow) finishes by itself. Before it nothing changed, so the person decides:
 * the passkey keeps working until they press "Finish removing".
 */
async function removalLeftHere(h: AccountKeysHost, seedAddr: string): Promise<void> {
  try {
    const { hasPendingRotation, openPendingRotation } = await import("./pending-rotation.js");
    if (!(await hasPendingRotation(seedAddr))) return;
    const u = h.unlocked();
    const keys = h.passkeyKeys();
    if (!u || !keys) return;
    const p = (await openPendingRotation(seedAddr, u.parent, keys.seedKek)) as import("./rotate.js").PendingRotation | null;
    if (!p || p.parent !== u.parent) return;
    const flipped = p.phase === "flipped" || (!!p.nextRing && (await flipAnchored(h, u.parent, p)));
    if (flipped) await rotateOnRemovalFor(h, [], { resume: true, quiet: true });
    else h.setPendingRemoval(pendingRemovalOf(p));
  } catch (e) {
    console.warn("[auth] an unfinished removal was not resumed (tried again at the next unlock):", e);
  } finally {
    // A hold an earlier run in this tab carried: its quiet resume may have stopped (signed out and in again, offline
    // through its tries, the seed locked), so each unlock starts it again, removal found here or not (Fable 12-08
    // sign-off F2).
    const u = h.unlocked();
    if (u) resumeCarriedIfHeld(h, u);
  }
}

/**
 * The pending removal's new ring at the anchor, or a ring built on it (a passkey given keys, a device that added
 * itself, a later removal): either way its flip landed and only the steps after it are left. Unread = not yet.
 */
async function flipAnchored(h: AccountKeysHost, parent: string, p: PendingRotation): Promise<boolean> {
  return (await flipLandedRead(h, parent, p)) === "yes";
}

/**
 * As {@link flipAnchored}, telling "no" (a fresh read with no attempt's ring at the anchor, nor one built on it) from
 * "error" (unread, or a lagging read: the contract never clears an entry, so none while a ring was held is not an
 * answer). The quiet resume releases a carried hold only on a "no".
 */
async function flipLandedRead(h: AccountKeysHost, parent: string, p: PendingRotation): Promise<"yes" | "no" | "error"> {
  const anchor = await readAnchor(h, parent, { fresh: true });
  if (anchor === "error") return "error";
  if (anchor === null) return p.prevRing === null ? "no" : "error";
  const [{ builtOnFlip, ringLinkReader }, { fetchKeyRing }, { attemptRings }] = await Promise.all([
    import("./ring-lineage.js"),
    import("./ring-read.js"),
    import("./rotate.js"),
  ]);
  // Any attempt's ring: a retry's op and an earlier one's can land in either order.
  const rings = attemptRings(p);
  if (rings.includes(anchor)) return "yes";
  const read = ringLinkReader(fetchKeyRing);
  try {
    for (const next of rings) if (await builtOnFlip(read, anchor, { prev: p.prevRing, next, gen: p.gen })) return "yes";
    return "no";
  } catch (e) {
    // Not landed for this open: the "Finish removing" box is shown, and its press asks again.
    console.warn("[auth] the account's key ring history could not be read:", e);
    return "error";
  }
}

/** The quiet resume's pace once a hold is carried (Fable 12-08 gap 1 consult): about six safe-head waits, then stop. */
export const CARRIED_RESUME = { tries: 6, everyMs: 60_000, provenDeadMs: 4 * 60_000 } as const;

/** What {@link resumeCarried} reads and does. */
export interface CarriedResumeIo {
  /** The pending removal's flip: landed (its ring, or one built on it, at the anchor), not, unread - or none here. */
  landed(): Promise<"yes" | "no" | "error" | "gone">;
  /** The quiet resume (`rotateOnRemovalFor`, resume): the safe-head wait again, then the new keys taken here. */
  resume(): Promise<void>;
  /** This device's keys checked against the chain again, asking no one; false when unread. */
  recheck(): Promise<boolean>;
  /** When the hold was carried; null once none is (released, or a run holds it now). */
  carriedAt(): number | null;
  drop(): void;
  alive(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/**
 * After a run left its write hold carried (`carried-hold.ts`), learn which way its flip went, quietly, in this tab, so
 * "try again in a few minutes" comes true without a reload (Fable 12-08 gap 1 consult):
 * - landed: resume into the safe-head wait; the run that takes the new keys releases the hold;
 * - a fresh read with no attempt landed, once past an op's life on chain (180 s + margin): it never will - release;
 * - no removal here any more (finished in another tab, or moved past): this device's keys are checked again FIRST, so
 *   nothing is signed under the keys it is leaving once the hold goes - then release.
 * A few tries, then the box and its button stay, and the hold lasts until one of those or a reload (whose unlock
 * checks the keys itself). No timed expiry: it would release exactly when a slow safe head bites.
 */
export async function resumeCarried(io: CarriedResumeIo, pace: { tries: number; everyMs: number; provenDeadMs: number } = CARRIED_RESUME): Promise<void> {
  for (let i = 0; i < pace.tries; i++) {
    if (i > 0) await io.sleep(pace.everyMs);
    if (!io.alive()) return;
    const at = io.carriedAt();
    if (at === null) return;
    const landed = await io.landed();
    if (!io.alive()) return;
    if (landed === "gone") {
      if (await io.recheck()) return io.drop();
    } else if (landed === "yes") {
      await io.resume().catch((e) => console.warn("[keyring] a removal's quiet resume did not finish (tried again shortly):", e));
    } else if (landed === "no" && io.now() - at >= pace.provenDeadMs) {
      return io.drop();
    }
  }
}

const resumingCarried = new Set<string>();

/** Start {@link resumeCarried} for this account when a hold is carried and none runs yet. */
function resumeCarriedIfHeld(h: AccountKeysHost, u: UnlockedSeed): void {
  const parent = u.parent.toLowerCase();
  if (carriedHoldAt(parent) === null || resumingCarried.has(parent)) return;
  resumingCarried.add(parent);
  void resumeCarried({
    landed: async () => {
      const keys = h.passkeyKeys();
      if (!keys) return "error";
      const { openPendingRotation } = await import("./pending-rotation.js");
      const p = (await openPendingRotation(u.seedAddress, u.parent, keys.seedKek)) as PendingRotation | null;
      if (!p || p.parent !== u.parent) return "gone";
      if (p.phase === "flipped") return "yes";
      if (!p.nextRing) return "no";
      return flipLandedRead(h, u.parent, p);
    },
    resume: async () => void (await rotateOnRemovalFor(h, [], { resume: true, quiet: true })),
    recheck: async () => {
      const v = await verifyCurrentKeys(h, null);
      if (v === "unknown") return false;
      h.setVerdict(v);
      return true;
    },
    carriedAt: () => carriedHoldAt(parent),
    drop: () => dropCarriedHold(parent),
    alive: () => h.parent()?.toLowerCase() === parent,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  })
    .catch((e) => console.warn("[keyring] a removal's quiet resume stopped:", e))
    .finally(() => resumingCarried.delete(parent));
}

/**
 * The keys a press removes in a second rotation, null for none (5b4b-2 PR 3b; Fable 3b consult Q4): a press that
 * resumed an earlier removal and still finds the passkey on the account (`againAfterResume` in rotate.ts). Never on
 * the automatic resume at open, never a third run.
 */
export function secondRun(res: Pick<RotationResult, "again">, opts: { resume?: boolean; second?: boolean }): string[] | null {
  if (opts.resume || opts.second || res.again.length === 0) return null;
  return res.again;
}

/**
 * Remove passkeys and move the account to new keys, or finish a removal this device
 * started (`resume`). Needs the CURRENT generation confirmed and this passkey's keys in
 * hand - the caller has asked for a fresh confirm.
 *
 * Under Safe a press that only finished an earlier removal, with the passkey on the account again, goes on to remove
 * it: ONE new rotation from the keys it just took (`secondRun`). Its first result stays on screen if that one is
 * refused.
 *
 * Returns once the passkey is locked out (Fable 12-07 removal design): websites, event pages, the contact list,
 * receipts, likes and follows then move in the background (`RotationResult.finishing`), which this keeps the
 * account's removal lock for and reports through the host until it ends.
 */
export async function rotateOnRemovalFor(
  h: AccountKeysHost,
  going: string[],
  opts: { resume?: boolean; quiet?: boolean; second?: boolean; owed?: boolean; emailSignIn?: boolean; code?: boolean; parent?: string } = {},
): Promise<RotationResult> {
  // "Finish removing" (5b4b-3 PR 3 Q1) is Safe's: a Kernel removal always moves the keys in the same op.
  if (opts.owed && (!h.safe() || going.length > 0 || opts.resume)) throw new Error("finish removing: Safe only, nobody named, never a resume");
  // "Turn off email sign-in" (Q4) names the one key it turns off: the email sign-in is Safe's alone.
  if (opts.emailSignIn && (!h.safe() || going.length !== 1 || opts.resume || opts.owed)) throw new Error("email sign-in off: Safe only, one key, never a resume");
  await h.requireCurrentKeys({ prompt: true });
  // The confirm before this re-unlocks, which may start this passkey's enrolment: both
  // move the anchor from the same ring, so the slower would revert. Let it land first.
  if (enrolling) await enrolling.catch(() => {});
  // Likewise a catch-up move: two ops of one account at once, and one is refused.
  if (movingKeys) await movingKeys.catch(() => {});
  const u = h.unlocked();
  const keys = h.passkeyKeys();
  const ownerKey = h.ownerKey();
  const self = h.self();
  if (!h.holdsBoxSeed() || !u || !keys || !ownerKey || !self) throw new Error(h.seedLockedMessage());
  // The account it was asked for, never one signed in here since: that one's keys would move for nothing.
  if (opts.parent && u.parent.toLowerCase() !== opts.parent.toLowerCase()) throw new Error(h.seedLockedMessage());
  const [{ rotateOnRemoval, finishOwedRemoval, RotationRefusedError, FlipUnconfirmedError, RemovalStoppedError }, { liveRotationSteps }, { takeRemovalLock, REMOVAL_BUSY_MESSAGE }] =
    await Promise.all([import("./rotate.js"), import("./rotate-live.js"), import("./removal-lock.js")]);
  const release = await takeRemovalLock(u.parent);
  if (!release) {
    // Another tab (or this one's background) is on it: the resume at open leaves it be.
    if (opts.resume && opts.quiet) return { unfinished: [], keyless: [], relisted: [], again: [], owedAfter: [], removed: false, events: 0, finishing: null, ran: false };
    throw new RotationRefusedError(REMOVAL_BUSY_MESSAGE);
  }
  let handedOff = false;
  try {
    const parent = u.parent.toLowerCase();
    // Still this account here: sign-out or another account stops the removal before its next send (Fable 12-07 F4).
    const alive = () => h.parent()?.toLowerCase() === parent;
    const safe = h.safe();
    const flip = safe ? await safeRotation(h, safe, u, !!opts.quiet) : await kernelRotation(h);
    const steps = liveRotationSteps({
      parent: u.parent,
      self: { address: self, privateKey: ownerKey, boxSeed: keys.boxSeed, seedKek: keys.seedKek },
      seed: u.seed,
      chain: u.chain,
      leaving: (nextGen) => {
        const from = secretsThrough(u.seed, u.chain, nextGen - 1);
        if (!from) throw new Error("This device doesn't hold your account's earlier keys - finish removing on the device that started it.");
        return { signer: deriveFeedSignerKey(from.current), secrets: from.all };
      },
      ...flip,
      adopt: async (chain) => void (await adoptOwnRing(h, u.parent, chain)),
      signTypedDataAsHolder: (typed) => h.signTypedDataAsHolder(typed),
      removeRecord: (key, bind) => h.removeRecordAfterList(u.parent, key, bind),
      alive,
      progress: (p) => {
        if (alive()) h.setRemovalProgress(p);
      },
      finishProgress: (p) => {
        if (alive()) h.setRemovalFinishing(p);
      },
    });
    let res: RotationResult;
    try {
      res = opts.owed ? await finishOwedRemoval(steps) : await rotateOnRemoval(steps, going, { resume: opts.resume, emailSignIn: opts.emailSignIn, code: opts.code });
      // Nothing is said to an account no longer signed in here (Fable 12-07 sign-off, finding 1); nothing is shown
      // for a run with nothing to do - a removal the account moved past, or finished in another tab (finding 2).
      if (alive()) {
        h.setPendingRemoval(null);
        if (res.ran) h.setRemovalDone(removalDoneOf(res, { owed: opts.owed }));
        if (res.finishing) h.setRemovalFinishing({ sites: { done: 0, total: 0 }, pages: { done: 0, total: 0 }, failed: [] });
        // Nothing to do here, with a hold still carried: the removal finished elsewhere or was moved past.
        if (!res.ran) resumeCarriedIfHeld(h, u);
      }
    } catch (e) {
      // Refused = nothing began; stopped = the account is no longer this one here, so nothing is said to it. Anything
      // else may have left a removal half-done here: say so, so the person can finish it (the passkey works until
      // then) - or, when the flip landed but no safe head showed it in time, that it is still being confirmed.
      if (alive() && !(e instanceof RotationRefusedError) && !(e instanceof RemovalStoppedError)) {
        await notePendingRemoval(h, u.seedAddress, u.parent, keys, e instanceof FlipUnconfirmedError);
      }
      // A flip that may have landed left its hold carried: learn its outcome quietly, here (Fable 12-08 gap 1).
      if (alive()) resumeCarriedIfHeld(h, u);
      throw e;
    } finally {
      if (alive()) h.setRemovalProgress(null);
    }
    if (res.finishing) {
      handedOff = true;
      void finishInBackground(h, res.finishing, { opts, alive, release });
      return res;
    }
    release();
    handedOff = true;
    if (!alive()) return res;
    return await secondRunAfter(h, res, opts);
  } finally {
    if (!handedOff) release();
  }
}

/** The done screen for a removal past its lock-out. */
export function removalDoneOf(
  res: Pick<RotationResult, "unfinished" | "keyless" | "relisted" | "removed" | "events"> & Partial<Pick<RotationResult, "owedAfter" | "emailSignIn" | "code">>,
  opts: { owed?: boolean } = {},
): RemovalDone {
  return {
    unfinished: [...res.unfinished],
    keyless: [...res.keyless],
    relisted: [...res.relisted],
    hadEvents: res.events > 0,
    removed: res.removed,
    ...((res.owedAfter?.length ?? 0) > 0 ? { owedAgain: true } : {}),
    ...(opts.owed ? { finishedOwed: true } : {}),
    ...(res.emailSignIn ? { emailSignIn: true } : {}),
    ...(res.code ? { code: true } : {}),
  };
}

/**
 * The done screen once the background finish ended: what is still left, and (Safe) a removed passkey on the account
 * again at the end - said even when the screen was dismissed, the one thing the person must act on.
 */
export function removalDoneAfterFinish(
  shown: RemovalDone | null,
  fin: Pick<FinishResult, "unfinished" | "relisted"> & Partial<Pick<FinishResult, "owedAfter">>,
): RemovalDone | null {
  // Another passkey taken off while this ran (rule 1.5): said like a passkey on the account again - the box acts on it.
  const owedAgain = (fin.owedAfter?.length ?? 0) > 0;
  if (!shown) {
    if (fin.relisted.length === 0 && !owedAgain) return null;
    return { unfinished: [...fin.unfinished], keyless: [], relisted: [...fin.relisted], hadEvents: false, removed: false, ...(owedAgain ? { owedAgain } : {}) };
  }
  // The end's read is the final word on what is owed in both directions (Fable PR 3a delta check D1): a key owed at the
  // hand-off and listed again by the end is no longer said. The hand-off's "not removed" was then only the owed part
  // when it found nobody on the account again.
  const { owedAgain: wasOwed, ...rest } = shown;
  const removedButOwed = !!wasOwed && shown.relisted.length === 0;
  return {
    ...rest,
    unfinished: [...fin.unfinished],
    relisted: [...fin.relisted],
    removed: (shown.removed || removedButOwed) && fin.relisted.length === 0 && !owedAgain,
    ...(owedAgain ? { owedAgain } : {}),
  };
}

/** A second rotation for a passkey on the account again ({@link secondRun}), after the first's done screen. */
async function secondRunAfter(h: AccountKeysHost, res: RotationResult, opts: { resume?: boolean; second?: boolean }): Promise<RotationResult> {
  const again = secondRun(res, opts);
  // Fresh first: the passkey's device may have linked again and put itself in a ring built on ours that this device
  // has not taken - the run would refuse "Open this page again". Not "ok": the first result stands, with its sentence.
  if (again && (await catchUp(h)) === "ok") return rotateOnRemovalFor(h, again, { second: true });
  return res;
}

/**
 * The background finish to its end, holding the removal lock: then the done screen is brought up to date, and a
 * press that resumed an earlier removal may go on to a second one. Nothing is said or started once the account
 * changed here.
 */
async function finishInBackground(
  h: AccountKeysHost,
  finishing: Promise<FinishResult>,
  run: { opts: { resume?: boolean; second?: boolean }; alive: () => boolean; release: () => void },
): Promise<void> {
  let fin: FinishResult;
  try {
    fin = await finishing;
  } catch (e) {
    console.warn("[keyring] the removal's background finish stopped (tried again at the next open):", e);
    if (run.alive()) h.setRemovalFinishing(null);
    return;
  } finally {
    run.release();
  }
  if (fin.stopped || !run.alive()) return;
  h.setRemovalFinishing(null);
  const done = removalDoneAfterFinish(h.removalDone(), fin);
  if (done) h.setRemovalDone(done);
  const again = secondRun(fin, run.opts);
  if (!again) return;
  try {
    if ((await catchUp(h)) === "ok") await rotateOnRemovalFor(h, again, { second: true });
  } catch (e) {
    console.warn("[keyring] the passkey on your account again was not removed:", e);
  }
}

type RotationStackSteps = Pick<import("./rotate-live.js").RotationHost, "flip" | "moveOrganiserKey" | "safe" | "confirmFlip" | "flipMayHaveLanded">;

/** The Kernel's flip and ledger2 per-event moves (#186). */
async function kernelRotation(h: AccountKeysHost): Promise<RotationStackSteps> {
  const flows = await import("../auth/co-owner-flows.js");
  return {
    flip: async (g, ring, move) => {
      if (move && !("ids" in move)) throw new Error("kernel rotation: not a ledger2 events move");
      await flows.removeCoOwnersWithRing(h.coOwnerHost(), g, ring, (move as OrganiserKeyMove | null) ?? undefined);
      return { confirmed: true };
    },
    moveOrganiserKey: (move) => flows.moveOrganiserKey(h.coOwnerHost(), move),
  };
}

/** A removal under Safe before a ledger is pinned (a dark build): refused before anything begins. */
export const SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE = "Passkeys can't be removed from this account yet - nothing was changed.";

/**
 * Under Safe (5b4b): the flip with ledger v3's account key, the wait for Base's safe head to hold it (5b4b-1b), the
 * anchor and owners read on Base, and the server's read of the removal before any device record goes (rule 14).
 * `quiet`: nobody tapped for this run. Exported for its runtime test only (`rotate-live.ts` cannot load in node, so
 * the whole rotation cannot run there).
 */
export async function safeRotation(
  h: AccountKeysHost,
  safe: NonNullable<ReturnType<AccountKeysHost["safe"]>>,
  u: UnlockedSeed,
  quiet: boolean,
): Promise<RotationStackSteps> {
  const [sk, { refreshUntilSeen }, { safeRefresh, liveSafeOpIo }, { deriveOrganiserKey }, { fetchKeyRing }] = await Promise.all([
    import("./safe-keys.js"),
    import("../auth/safe-co-owner-flows.js"),
    import("../api/safe-op.js"),
    import("@woco/shared/crypto/organiser-key"),
    import("./ring-read.js"),
  ]);
  const host = await safe.coOwnerHost();
  const opHost = quiet ? sk.quietSafeHost(host) : host;
  const ledger = (await host.env()).pins.ledger2;
  // Under Safe the events follow a removal only through ledger v3's account key. With no ledger pinned (Base before
  // 5c) nothing could move them, so nothing begins: 5c-before-the-flip is enforced here, not left to the runbook.
  if (!ledger) throw new Error(SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE);
  // The generation being left: its organiser key is what the first rotation records on the ledger (when it reads zero).
  const derived = deriveOrganiserKey(currentSecretOf(u.seed, u.chain));
  const outgoing = derived.address.toLowerCase();
  derived.privateKey.fill(0);
  return {
    flip: async (going, ring, move) => {
      if (move && !("outgoing" in move)) throw new Error("safe rotation: not an account key move");
      const r = await sk.safeFlip(opHost, going, ring, move as SafeAccountKeyMove | null);
      if (r.accountKeyIssue) h.setNotice("attention");
      return { confirmed: true, block: r.block };
    },
    confirmFlip: (f) => sk.safeFlipHeld(sk.safeFlipHoldIo(host, fetchKeyRing), f),
    flipMayHaveLanded: (e) => sk.safeFlipMayHaveLanded(e),
    moveOrganiserKey: async () => {
      throw new Error("safe rotation: every event follows the account key - nothing moves alone");
    },
    safe: {
      readAnchor: () => h.readRingAnchor(u.parent),
      readCoOwners: async () => {
        try {
          return await sk.safeRingListed(host);
        } catch {
          return "error";
        }
      },
      accountKeyMove: (key) => sk.safeAccountKeyMove(ledger, key, outgoing),
      serverSaw: (minBlock, gone) => refreshUntilSeen((b) => safeRefresh(liveSafeOpIo(), b), minBlock, gone),
      listedAt: async (minBlock) => {
        try {
          return await sk.safeListedAt(host, minBlock);
        } catch {
          return "error";
        }
      },
      grantNonces: (going) => activeGrantNonces(u.parent, going),
      accountKeyAt: async (minBlock) => {
        try {
          return await sk.safeAccountKeyAt(host, minBlock);
        } catch {
          return "error";
        }
      },
    },
  };
}

/**
 * Each of `going`'s device record on the server now: its grant's nonce (active only), null for none - what a Safe
 * removal's revoke names (Fable 5b4b-2 consult Q4). The server's own answer: a server lying here could revoke any
 * record anyway. "error" when unread.
 */
export async function activeGrantNonces(parent: string, going: readonly string[]): Promise<Record<string, string | null> | "error"> {
  const { listDeviceGrants } = await import("../api/device-grants.js");
  const res = await listDeviceGrants().catch(() => null);
  if (!res?.ok || !Array.isArray(res.data?.grants)) return "error";
  return grantNoncesFrom(res.data.grants, parent, going);
}

/** {@link activeGrantNonces} over the server's records: a malformed, foreign or removed record counts as none. */
export function grantNoncesFrom(
  grants: readonly { grant: unknown; revokedAt?: unknown }[],
  parent: string,
  going: readonly string[],
): Record<string, string | null> {
  const active = new Map<string, string>();
  for (const r of grants) {
    const g = parseDeviceGrant(r.grant);
    if (g && g.parent === parent.toLowerCase() && typeof r.revokedAt !== "number") active.set(g.grantee, g.nonce);
  }
  return Object.fromEntries(going.map((k) => [k.toLowerCase(), active.get(k.toLowerCase()) ?? null]));
}

async function notePendingRemoval(h: AccountKeysHost, seedAddr: string, parent: string, keys: PasskeyAccountKeys, confirming: boolean): Promise<void> {
  try {
    const { openPendingRotation } = await import("./pending-rotation.js");
    const p = (await openPendingRotation(seedAddr, parent, keys.seedKek)) as import("./rotate.js").PendingRotation | null;
    if (p && p.parent === parent && p.phase === "copying") h.setPendingRemoval(pendingRemovalOf(p, confirming));
  } catch {
    /* found again at the next unlock */
  }
}

/**
 * The account's passkeys with no entry in its key ring - the ones a removal now would
 * leave without the new keys (they would need setting up again). Best effort: a hint
 * for the confirm screen, never a gate; [] when anything is unreadable. `withRing`: only
 * once the account has a ring - before one, every passkey holds the seed and none is
 * missing anything yet.
 */
export async function passkeysWithoutKeys(h: AccountKeysHost, opts: { withRing?: boolean } = {}): Promise<string[]> {
  try {
    const parent = h.parent()?.toLowerCase();
    const self = h.self();
    if (!h.holdsBoxSeed() || !parent || !self) return [];
    const ref = await readAnchor(h, parent);
    if (ref === "error" || (ref === null && opts.withRing)) return [];
    const { fetchKeyRing } = await import("./ring-read.js");
    const safe = h.safe();
    const onChain = safe ? await listedOnChain(h, parent, self, true) : null;
    const list = safe ? (onChain === "error" ? "error" : onChain!.listed) : await (await import("../auth/kernel-account.js")).readCoOwners(parent);
    if (list === "error" || list === null) return [];
    const ring = ref ? await fetchKeyRing(ref) : null;
    const have = new Set(ring?.entries.map((e) => e.statement.coOwner) ?? []);
    return list.map((a) => a.toLowerCase()).filter((a) => a !== self && !have.has(a));
  } catch {
    return [];
  }
}
