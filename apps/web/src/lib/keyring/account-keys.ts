/**
 * The account's later secrets on this device (#186): loading them after an unlock,
 * checking them against the chain, taking a newer ring, putting passkeys into the ring,
 * and the removal that moves the account to new keys.
 *
 * Loaded lazily: the auth store (in every page load) keeps only the state and the
 * gates that read it, and lends both here through `AccountKeysHost` - the same
 * "the store lends state, not flows" shape as `co-owner-flows.ts`.
 */
import { deriveFeedSignerKey, type PasskeyAccountKeys } from "@woco/shared";
import type { KeyRingMember } from "@woco/shared/keyring/ring";
import {
  allSecretsOf,
  currentSecretOf,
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
import type { RotationProgress, RotationResult } from "./rotate.js";

export type KeysVerdict = "pending" | "ok" | "behind" | "keyless" | "foreign" | "unknown";

/** A removal that finished, for its done screen. */
export interface RemovalDone {
  /** Steps after the flip still to do; retried at the next unlock. */
  unfinished: string[];
  /** Passkeys left without the new keys. */
  keyless: string[];
  /** The account had events moved - so any door pass made before now stopped working. */
  hadEvents: boolean;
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
  isPasskey(): boolean;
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
  setNotice(n: "keyless" | "changed" | null): void;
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
  removeRecordAfterList(parent: string, key: string): Promise<void>;
  signTypedDataAsHolder(typed: unknown): Promise<string>;
  setRemovalProgress(p: RotationProgress | null): void;
  setPendingRemoval(p: { going: string[] } | null): void;
  setRemovalDone(d: RemovalDone): void;
  /** The account (Kernel) signed in, whether or not its keys are open. */
  parent(): string | null;
  seedLockedMessage(): string;
  /**
   * The account's ring anchor, on the account's own chain (5b3, Fable C9): the Kernel's reader on
   * Arbitrum, the Safe state read on Base. "error" = nobody answered usably - nothing signs then.
   */
  readRingAnchor(account: string): Promise<string | null | "error">;
  /** Whether this stack's owner changes are wired (false under Safe until 5b4): the unlock's own writes wait on it. */
  ownerChanges(): boolean;
}

export function keysVerdictMessage(v: KeysVerdict): string {
  switch (v) {
    case "behind":
      return "Your account's keys changed on another of your passkeys. Confirm it's you to update this device.";
    case "keyless":
      return "This passkey doesn't have your account's latest keys. Open WoCo on another of your passkeys to set it up.";
    case "foreign":
      return "This device's keys don't match your account. Sign in again.";
    default:
      return "Couldn't check your account's keys right now - try again in a moment.";
  }
}

/** The anchor, cached briefly for the silent paths that ask it often (fresh at every unlock). */
export async function readAnchor(h: AccountKeysHost, account: string, opts: { fresh?: boolean } = {}): Promise<string | null | "error"> {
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
      // Both write to the account: not before this stack's owner changes are wired (5b4).
      if (keys && h.ownerChanges()) {
        // A co-owned account's passkey with no ring entry yet adds itself, once.
        if (h.unlocked()?.chain?.ringRef !== enrolledAt(seedAddr)) void enrolSelfOnce(h, seedAddr);
        void removalLeftHere(h, seedAddr).then(() => organiserKeysLeftBehind(h, seedAddr));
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
  if (!h.isPasskey()) return "ok";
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
  if (!h.isPasskey() || !u || !coOwner) return "unknown";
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
  if (!h.isPasskey()) return null;
  await h.requireCurrentKeys({ prompt: true });
  const u = h.unlocked();
  const self = h.self();
  const ownerKey = h.ownerKey();
  const keys = h.passkeyKeys();
  if (!u || !self || !ownerKey || !keys) throw new Error(h.seedLockedMessage());
  const [members, { fetchKeyRing }, kernel] = await Promise.all([
    import("./members.js"),
    import("./ring-read.js"),
    import("../auth/kernel-account.js"),
  ]);
  const ref = await readAnchor(h, u.parent, { fresh: true });
  const held = u.chain?.ringRef ?? null;
  if (ref === "error" || (ref === null && held !== null)) throw new Error(keysVerdictMessage("unknown"));
  if (ref !== held) throw new Error(keysVerdictMessage("behind"));
  const current = ref ? { ref, ring: await fetchKeyRing(ref) } : null;
  const root = await kernel.readKernelRoot(u.parent);
  if (root === "error") throw new Error(keysVerdictMessage("unknown"));
  const listed = root === "weighted" ? await kernel.readCoOwners(u.parent) : [self];
  if (listed === "error" || listed === null) throw new Error(keysVerdictMessage("unknown"));
  // One passkey and nothing added: no ring is needed until the account has a second.
  if (add.length === 0 && root !== "weighted" && !opts.coOwnerAdded) return null;
  const inRing = new Set(current?.ring.entries.map((e) => e.statement.coOwner) ?? []);
  const selfMember = inRing.has(self) ? [] : [await members.memberOf(u.parent, { address: self, privateKey: ownerKey, boxSeed: keys.boxSeed, seedKek: keys.seedKek })];
  if (add.length === 0 && selfMember.length === 0) return null;
  const ring = await members.ringWithMembers({
    parent: u.parent,
    seed: u.seed,
    chain: u.chain,
    current,
    onChain: [...listed, ...add.map((m) => m.statement.coOwner)],
    add: [...selfMember, ...add],
  });
  const next = await members.storeKeyRing(ring);
  return { prev: ref, next, chain: { ringRef: next, gen: ring.gen, secrets: u.chain?.secrets ?? [] } };
}

/** The ring this device just named onchain is the account's now: hold it as current. */
export async function adoptOwnRing(h: AccountKeysHost, chain: AccountChain): Promise<void> {
  const u = h.unlocked();
  const keys = h.passkeyKeys();
  if (!u || !keys) return;
  await storeLockedChain(u.seedAddress, u.parent, chain, keys.seedKek);
  applyChain(h, chain, { persistWindow: true });
  h.setAnchorMemo({ account: u.parent, ref: chain.ringRef, at: Date.now() });
  h.setVerdict("ok");
  h.commitSigner();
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
    if (!h.isPasskey() || h.deviceRole() || !(await h.currentKeysConfirmed())) return;
    const ring = await ringForChange(h, []);
    if (!ring) return;
    await h.ensureKernel();
    const kernel = h.kernel();
    if (!kernel || !parent || gen !== h.lockGen() || h.unlocked()?.parent !== parent) return;
    const { setKeyRingAlone } = await import("../auth/kernel-account.js");
    const res = await setKeyRingAlone(kernel, { prev: ring.prev, next: ring.next });
    if (res.confirmed) await adoptOwnRing(h, ring.chain);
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
    if (!h.isPasskey() || h.deviceRole() || !(await h.currentKeysConfirmed())) return;
    // A removal still finishing here moves them itself.
    const { hasPendingRotation } = await import("./pending-rotation.js");
    if (await hasPendingRotation(seedAddr)) return;
    const [{ ownLedger2Deployment, organiserKeysDue }, { deriveOrganiserKey }, { MAX_ORGANISER_KEY_IDS }, flows] =
      await Promise.all([
        import("./organiser-event-scan.js"),
        import("@woco/shared/crypto/organiser-key"),
        import("@woco/shared/ticket/ledger2"),
        import("../auth/co-owner-flows.js"),
      ]);
    // No ledger in this build: nothing to move, and no mark - a build that has one checks.
    const deployment = await ownLedger2Deployment();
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
  if (!h.isPasskey() || !parent || !self) throw new Error(h.seedLockedMessage());
  const [{ memberFromWire }, { readCoOwners, setKeyRingAlone }] = await Promise.all([
    import("./members.js"),
    import("../auth/kernel-account.js"),
  ]);
  const member = await memberFromWire(wire, parent);
  if (!member) throw new Error("That code isn't from one of your passkeys.");
  const who = member.statement.coOwner;
  if (who === self) throw new Error("That code is from this device. Scan the one on the other device.");
  const list = await readCoOwners(parent);
  if (list === "error" || list === null) throw new Error(keysVerdictMessage("unknown"));
  if (!list.map((a) => a.toLowerCase()).includes(who)) {
    throw new Error("That passkey isn't on your account. To add a device, use Add a device in Account & security.");
  }
  const ring = await ringForChange(h, [member]);
  if (!ring) throw new Error(keysVerdictMessage("unknown"));
  await h.ensureKernel();
  const kernel = h.kernel();
  if (!kernel) throw new Error(h.seedLockedMessage());
  const res = await setKeyRingAlone(kernel, { prev: ring.prev, next: ring.next });
  if (!res.confirmed) throw new Error("Couldn't save the keys - nothing changed. Try again.");
  await adoptOwnRing(h, ring.chain);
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
  if (!h.isPasskey() || !u || !keys || !ownerKey || !self) throw new Error(h.seedLockedMessage());
  const [{ memberOf, memberToWire }, { runGetKeys }, { apiBase }] = await Promise.all([
    import("./members.js"),
    import("../auth/device-link.js"),
    import("../api/http.js"),
  ]);
  const member = await memberOf(u.parent, { address: self, privateKey: ownerKey, boxSeed: keys.boxSeed, seedKek: keys.seedKek });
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
    const flipped = p.phase === "flipped" || (!!p.nextRing && (await readAnchor(h, u.parent, { fresh: true })) === p.nextRing);
    if (flipped) await rotateOnRemovalFor(h, [], { resume: true });
    else h.setPendingRemoval({ going: p.going });
  } catch (e) {
    console.warn("[auth] an unfinished removal was not resumed (tried again at the next unlock):", e);
  }
}

/**
 * Remove passkeys and move the account to new keys, or finish a removal this device
 * started (`resume`). Needs the CURRENT generation confirmed and this passkey's keys in
 * hand - the caller has asked for a fresh confirm.
 */
export async function rotateOnRemovalFor(h: AccountKeysHost, going: string[], opts: { resume?: boolean } = {}): Promise<RotationResult> {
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
  if (!h.isPasskey() || !u || !keys || !ownerKey || !self) throw new Error(h.seedLockedMessage());
  const [{ rotateOnRemoval, RotationRefusedError }, { liveRotationSteps }, flows] = await Promise.all([
    import("./rotate.js"),
    import("./rotate-live.js"),
    import("../auth/co-owner-flows.js"),
  ]);
  let events = 0;
  const steps = liveRotationSteps({
    parent: u.parent,
    self: { address: self, privateKey: ownerKey, boxSeed: keys.boxSeed, seedKek: keys.seedKek },
    seed: u.seed,
    chain: u.chain,
    oldSigner: deriveFeedSignerKey(currentSecretOf(u.seed, u.chain)),
    oldSecrets: allSecretsOf(u.seed, u.chain),
    flip: async (g, ring, move) => {
      await flows.removeCoOwnersWithRing(h.coOwnerHost(), g, ring, move ?? undefined);
      return { confirmed: true };
    },
    moveOrganiserKey: (move) => flows.moveOrganiserKey(h.coOwnerHost(), move),
    adopt: (chain) => adoptOwnRing(h, chain),
    signTypedDataAsHolder: (typed) => h.signTypedDataAsHolder(typed),
    removeRecord: (key) => h.removeRecordAfterList(u.parent, key),
    progress: (p) => {
      if (p.step === "events") events = Math.max(events, p.total);
      h.setRemovalProgress(p);
    },
  });
  try {
    const res = await rotateOnRemoval(steps, going, opts);
    h.setPendingRemoval(null);
    h.setRemovalDone({ ...res, hadEvents: events > 0 });
    return res;
  } catch (e) {
    // Refused = nothing began. Anything else may have left a removal half-done here:
    // say so, so the person can finish it (the passkey works until then).
    if (!(e instanceof RotationRefusedError)) await notePendingRemoval(h, u.seedAddress, u.parent, keys);
    throw e;
  } finally {
    h.setRemovalProgress(null);
  }
}

async function notePendingRemoval(h: AccountKeysHost, seedAddr: string, parent: string, keys: PasskeyAccountKeys): Promise<void> {
  try {
    const { openPendingRotation } = await import("./pending-rotation.js");
    const p = (await openPendingRotation(seedAddr, parent, keys.seedKek)) as import("./rotate.js").PendingRotation | null;
    if (p && p.parent === parent && p.phase === "copying") h.setPendingRemoval({ going: p.going });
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
    if (!h.isPasskey() || !parent || !self) return [];
    const ref = await readAnchor(h, parent);
    if (ref === "error" || (ref === null && opts.withRing)) return [];
    const [{ fetchKeyRing }, { readCoOwners }] = await Promise.all([import("./ring-read.js"), import("../auth/kernel-account.js")]);
    const list = await readCoOwners(parent);
    if (list === "error" || list === null) return [];
    const ring = ref ? await fetchKeyRing(ref) : null;
    const have = new Set(ring?.entries.map((e) => e.statement.coOwner) ?? []);
    return list.map((a) => a.toLowerCase()).filter((a) => a !== self && !have.has(a));
  } catch {
    return [];
  }
}
