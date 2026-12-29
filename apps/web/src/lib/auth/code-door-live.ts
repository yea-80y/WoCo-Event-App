/**
 * The live half of `code-door.ts` (two doors PR 3): the account read on Base, the key ring, the relay and the code
 * window. Loaded on the tap, and only under Safe. What only the auth store holds comes in through {@link CodeDoorHost}.
 *
 * NOTHING OF THE CODE IS STORED: its four keys live in the `CodeDoor` this makes, whose bytes the flow zeroes. Signing
 * and sealing make text copies nobody can zero; they last until the browser frees them, as a passkey's do. Nothing here
 * writes the keys, or anything made from them, to this device's storage (`code-door-pins.test.ts`).
 */
import { TOO_MANY_OWNERS_MESSAGE } from "@woco/shared/safe/calls";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { StorageKeys } from "@woco/shared/auth/constants";
import type { PasskeyWindowCodeFirst } from "@woco/shared";
import type { AccountKeysHost, RingChange } from "../keyring/account-keys.js";
import { RING_FULL_MESSAGE } from "../keyring/members.js";
import { SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE } from "../keyring/account-keys.js";
import { REMOVAL_BUSY_MESSAGE, takeRemovalLock } from "../keyring/removal-lock.js";
import { OLD_CODE_CONFIRMING_MESSAGE } from "../keyring/removal-steps.js";
import type { RotationResult } from "../keyring/rotate.js";
import { unlocksWhen } from "../attendee/gate/unlock-copy.js";
import { ShownError } from "../shown-error.js";
import { codeDoorRefusal, type CodeDoor, type CodeDoorIo } from "./code-door.js";
import { readDoorKind, writeDoorKind } from "./door-kinds.js";
import { addRecordCanGo, appOwnerAddress } from "./safe-account.js";
import { addCoOwnerWithRecord, type SafeCoOwnerHost } from "./safe-co-owner-flows.js";
import { readSafePortability, writeSafePortability } from "./safe-portability.js";
import type { SafeDoorsRead } from "./safe-store.js";
import type { SafeStandingReader } from "./safe-signin.js";

export const CODE_ACCOUNT_UNREAD_MESSAGE = "Couldn't read your account just now - nothing was changed. Try again.";
export const CODE_ALREADY_OFF_MESSAGE = "That recovery code isn't on your account any more.";
export const OLD_CODE_BACK_MESSAGE = "Your old code is on your account again.";
export const NOT_A_CODE_MESSAGE = "That isn't a recovery code - remove it like any other passkey.";

export interface CodeDoorHost {
  /** The signed-in account and this passkey's key, lowercase. */
  account: string;
  self: string;
  /** Still this account and passkey signed in here. */
  still(): boolean;
  /** The server's answer: may this account add a way in (it is unlocked)? Null when it gave none. */
  canAdd(): Promise<boolean | null>;
  /** One fresh read of the account's doors. */
  doors(): Promise<SafeDoorsRead | "error">;
  reader(): Promise<SafeStandingReader>;
  confirm(): Promise<void>;
  keys(): AccountKeysHost;
  coOwnerHost(): Promise<SafeCoOwnerHost>;
  /** A removal of this account is moving its keys right now, or waits to learn whether it did. */
  removalMoving(): boolean;
  /** A removal that moves the account to new keys, past its confirm. */
  remove(key: string): Promise<Pick<RotationResult, "relisted" | "keyless">>;
}

function hexOf(b: Uint8Array): string {
  let s = "0x";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

/** The ring `ref` opens with the code's own box key, to the generation's true secret (`openKeyRing` checks which). */
async function opensRing(account: string, ref: string, door: CodeDoor): Promise<boolean> {
  const [{ fetchKeyRing }, { openKeyRing }, { passkeyBoxKeypairFromSeed }] = await Promise.all([
    import("../keyring/ring-read.js"),
    import("@woco/shared/keyring/ring"),
    import("@woco/shared/keyring/account-secret"),
  ]);
  const ring = await fetchKeyRing(ref);
  const box = passkeyBoxKeypairFromSeed(door.keys.boxSeed);
  try {
    const opened = await openKeyRing(ring, { expectedParent: account, coOwner: door.address, boxSecretKey: box.secretKey });
    opened.secret.fill(0);
    for (const p of opened.prior) p?.fill(0);
    return true;
  } finally {
    box.secretKey.fill(0);
  }
}

/** Refused while a removal runs in any tab: both move the key ring from the same place, and one of them would lose. */
async function noRemovalRunning(h: CodeDoorHost): Promise<void> {
  if (h.removalMoving()) throw new ShownError(REMOVAL_BUSY_MESSAGE);
  const release = await takeRemovalLock(h.account);
  if (!release) throw new ShownError(REMOVAL_BUSY_MESSAGE);
  release();
}

export function liveCodeDoorIo(h: CodeDoorHost, opts: { first: PasskeyWindowCodeFirst; replacing: boolean }): CodeDoorIo<RingChange> {
  // The seed the envelope carries: taken once the keys are confirmed and unlocked, before the code is made.
  let seed: string | null = null;
  return {
    async room(replacing) {
      await noRemovalRunning(h);
      // What would refuse the removal a Replace ends in, asked before its new code is made.
      if (replacing !== null && !(await (await h.coOwnerHost()).env()).pins.ledger2) throw new ShownError(SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE);
      const [canAdd, read] = await Promise.all([h.canAdd().catch(() => null), h.doors()]);
      // WoCo pays for the change once the account is unlocked. Unread: the sponsor decides.
      if (canAdd === false) throw new ShownError(unlocksWhen("A recovery code"));
      if (read === "error") throw new ShownError(CODE_ACCOUNT_UNREAD_MESSAGE);
      switch (codeDoorRefusal(read.removal, h.self, replacing)) {
        case "not-listed":
          throw new ShownError(CODE_ALREADY_OFF_MESSAGE);
        case "too-many":
          throw new ShownError(TOO_MANY_OWNERS_MESSAGE);
        case "ring-full":
          throw new ShownError(RING_FULL_MESSAGE);
      }
      // Replacing ends in a removal: only ever of a key its own record says is a code.
      if (replacing !== null) {
        const kind = await readDoorKind(h.account, replacing, { fresh: true });
        if (kind === "unread") throw new ShownError(CODE_ACCOUNT_UNREAD_MESSAGE);
        if (kind !== "code") throw new ShownError(NOT_A_CODE_MESSAGE);
      }
    },
    confirm: () => h.confirm(),
    async passkeyRecord() {
      const [{ requirePasskeyRecord }, { getKV }] = await Promise.all([import("./passkey-record.js"), import("./storage/indexeddb.js")]);
      // The pinned passkey is the one the confirm just asked for, and it gave this sign-in's own key.
      const pinned = await getKV<{ credentialId?: string }>(StorageKeys.PASSKEY_CREDENTIAL);
      if (!pinned?.credentialId) return "unavailable";
      const kind = safeAccountAddress(h.self) === h.account ? "main" : "added";
      return requirePasskeyRecord({ credentialId: pinned.credentialId, parent: h.account, kind });
    },
    async settle() {
      const kh = h.keys();
      await kh.requireCurrentKeys({ prompt: true });
      // The confirm unlocked this passkey, which may have started putting it into the ring: that change and this
      // flow's would both move the ring from the same place, and the slower one is refused - after the code was made.
      await (await import("../keyring/account-keys.js")).enrolSelfInKeyRing(kh);
      const u = kh.unlocked();
      if (!u || u.parent.toLowerCase() !== h.account) throw new Error(kh.seedLockedMessage());
      seed = u.seed;
    },
    async make() {
      const keys = await (await import("./passkey-account.js")).makeRecoveryCode({ account: h.account, first: opts.first });
      return { address: appOwnerAddress(keys.ownerKey), keys };
    },
    still: () => h.still(),
    async ring(door) {
      const [{ memberOf }, { ringForChange }] = await Promise.all([import("../keyring/members.js"), import("../keyring/account-keys.js")]);
      const member = await memberOf(h.account, { address: door.address, privateKey: hexOf(door.keys.ownerKey), boxSeed: door.keys.boxSeed });
      const ring = await ringForChange(h.keys(), [member]);
      if (!ring) throw new Error("no key ring for the recovery code");
      return ring;
    },
    ringOpens: (door, ring) => opensRing(h.account, ring.next, door),
    async add(door, ring, envelope) {
      const host = await h.coOwnerHost();
      if (host.account()?.toLowerCase() !== h.account) throw new Error(host.lockedMessage());
      return addCoOwnerWithRecord(
        host,
        door.address,
        (_plannedAt, secsLeft) => envelope(secsLeft),
        { prev: ring.prev, next: ring.next },
        undefined,
        opts.replacing ? { lastSlot: true } : {},
      );
    },
    async envelope(door) {
      if (!seed) throw new Error("no seed for the recovery code's envelope");
      await writeSafePortability({ portability: door.keys, account: h.account, identitySeed: seed, firstWrite: true });
    },
    // After the envelope, only a final read that shows the key off the account is certain. A refusal is not: the
    // read-back of a change already sent can refuse too (a malformed answer from the chain).
    certainlyOff: (e, door) => addRecordCanGo(e, door.address),
    adopt: async (ring) => (await import("../keyring/account-keys.js")).adoptOwnRing(h.keys(), h.account, ring.chain),
    async label(door) {
      const { postSignedSoc } = await import("../swarm/client-soc.js");
      await writeDoorKind({ ownerKey: door.keys.ownerKey, account: h.account, post: (body) => postSignedSoc(body) });
    },
    labelled: async (door) => (await readDoorKind(h.account, door.address, { fresh: true })) === "code",
    async opensAccount(door, listedAt) {
      const s = await (await h.reader())(h.account, listedAt);
      if (!s.ring || !s.owners.some((o) => o.toLowerCase() === door.address)) return false;
      return opensRing(h.account, s.ring, door);
    },
    async envelopeOpens(door) {
      const r = await readSafePortability({ portability: door.keys });
      return r.status === "found" && r.value.account === h.account && r.value.identitySeed === seed;
    },
    async removeOld(key, door) {
      const r = await h.remove(key).catch((e) => {
        throw e instanceof Error && e.name === "FlipUnconfirmedError" ? new Error(OLD_CODE_CONFIRMING_MESSAGE) : e;
      });
      const has = (keys: readonly string[], k: string) => keys.some((a) => a.toLowerCase() === k.toLowerCase());
      if (has(r.relisted, key)) throw new Error(OLD_CODE_BACK_MESSAGE);
      return { newCodeKept: !has(r.keyless, door.address) };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
