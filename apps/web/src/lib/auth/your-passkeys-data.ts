/**
 * What "Your passkeys" shows (#746, every passkey a co-owner): one row per passkey
 * on the account. The CHAIN says which passkeys those are (the co-owner list, or
 * this passkey alone while the account has one; under Safe the account's owners);
 * the device records the server keeps add when each was added; and only THIS device
 * knows which password manager holds a passkey it made (passkey-meta.ts - never sent
 * anywhere). Loaded with the screen, never at page load.
 */
import { StorageKeys, credentialTagOf, PASSKEY_PROVIDERS, type PasskeyProviderId } from "@woco/shared";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";
import { getKV } from "./storage/indexeddb.js";
import { credentialIdBytes } from "./passkey-record.js";
import type { VerifiedPasskey } from "./device-grant-verify.js";
import type { DoorKind } from "./door-kinds.js";
import type { CodeDoorResult } from "./code-door.js";
import { OLD_CODE_CONFIRMING_MESSAGE } from "../keyring/removal-steps.js";

export interface PasskeyRow {
  /** The passkey's signing key (its address on the account's list). */
  key: string;
  /** When its device record says it was added; null for the account's first passkey. */
  addedAt: number | null;
  /** Its password manager, when this device made it. */
  provider: PasskeyProviderId | null;
  /** The passkey is in a password manager on this device. */
  onThisDevice: boolean;
  /** The passkey this tab is signed in with. */
  signedInWith: boolean;
  /** Linked by a device record before co-owners: signs in, holds no onchain right. */
  linkedBefore: boolean;
  /** Still on the list, its device record removed: a removal that stopped part-way (5b4b). Removing it finishes it. */
  removalUnfinished: boolean;
  /** What its own record says it is (two doors PR 3). "unread": the record could not be read, so nothing is claimed. */
  kind: "passkey" | "code" | "unread";
  /**
   * The account itself knows this key as a passkey (a device record, this sign-in, the key it was made from), so its own
   * record was never asked. False for a "passkey" that is only not known to be a code: that read may be minutes old.
   */
  known: boolean;
}

export interface PasskeyRows {
  rows: PasskeyRow[];
  /** The account's passkeys are co-owners: only the list opens it. */
  coOwned: boolean;
  /** The server's answer: adding needs an unlocked account. */
  canAdd: boolean;
}

/** On a recovery code's row: what it is for, in the person's words. */
export const CODE_DOOR_LINE = "Gets you back in if your passkeys stop working.";
/** A code the account's current keys do not reach (added elsewhere, or left out by a removal): it recovers nothing. */
export const CODE_WITHOUT_KEYS_LINE = "It can't get you back in any more - replace it.";
/** More than one on the account: usually an old one a Replace could not take off. */
export const TWO_CODES_LINE = "You have more than one recovery code. Remove any you haven't kept.";
export const UNREAD_DOOR_LINE = "Couldn't check whether this is a passkey or a recovery code - open this page again in a moment.";
/** Removing a key that could not be checked: allowed (a stolen passkey must go), so it says what else it may be. */
export const UNREAD_REMOVAL_LINE = "If this is your recovery code, you won't have one until you make a new one.";

/** What a Replace says about the old code: only what was read, or what was never tried (Fable PR 3 review R3). */
export function oldCodeLines(r: Pick<CodeDoorResult, "proved" | "labelled" | "replaced" | "oldCodeProblem">): string[] {
  if (r.replaced === null) return [];
  // Its envelope opens the account's first secret for good, so deleting it is not optional.
  if (r.replaced) return ["The old code no longer works - delete it, and its kit."];
  if (r.oldCodeProblem === OLD_CODE_CONFIRMING_MESSAGE) return [r.oldCodeProblem];
  if (r.oldCodeProblem) return ["Taking your old code off didn't finish. The list above shows whether it's still on your account.", r.oldCodeProblem];
  return r.proved && r.labelled
    ? ["The old code is still on your account. Remove it from the list above."]
    : ["Your old code is still on your account and still works. Keep it for now."];
}

/** Removing one of several codes: the same move to new keys as a passkey's removal. */
export const CODE_REMOVAL_LINE =
  "It stops working right away. To keep your future orders safe, WoCo gives your account new keys and moves your events, websites and profile over to them.";

const READ_FAILED = "Couldn't read your passkeys - check your connection and try again.";

// An account with email sign-in still on (5b4b-3 PR 2). Fable design consult: until it is switched off the account is
// only as safe as the email, and the app says so in one sentence where a passkey is added.
export const EMAIL_ADD_SENTENCE = "Email sign-in keeps working too - until it's switched off, your account is only as safe as your email.";
/** On the email sign-in's row, as a passkey device lists it. */
export const EMAIL_DOOR_LINE = "Signs in with an email code - until it's switched off, your account is only as safe as your email.";
/** A passkey's removal with email sign-in still on: the new keys go to the passkeys only (Fable consult, "keyless" was untrue). */
export const EMAIL_AFTER_REMOVAL_LINE =
  "Email sign-in will still sign you in, but only your passkeys will open your account's private data afterwards.";
/** An email sign-in's changes ask for its code first (`_freshEmailConfirm`). */
export const EMAIL_CONFIRM_HINT = "You'll confirm it's you with an email code first.";
/**
 * An email sign-in's removal is the list change alone (Fable design consult Q1 rule 4): the passkey can no longer sign
 * in or act, but it keeps the account's current keys - nothing here moves them (security review 12-08). Said plainly,
 * with the removal that does both.
 */
export const EMAIL_REMOVAL_LINE =
  "It can't sign in or change your account from now on, but it can still open your account's private data. Remove it from one of your passkeys instead to stop that too.";
/**
 * "Turn off email sign-in" (5b4b-3 PR 3 rule 4.4): what goes, that only passkeys sign in afterwards, and the move to new
 * keys it makes like any removal. Never a claim about what the email sign-in already opened (Fable 12-07).
 */
export const EMAIL_OFF_CONFIRM_LINE =
  "Your email code will no longer sign you in or change your account - only your passkeys will. WoCo gives your account new keys and moves your events, websites and profile over to them.";
/**
 * The same line the passkey confirm has ("Anything that passkey already downloaded stays on it"), for the email sign-in
 * (Fable PR 3a sign-off N7). "Could already open", not "opened": the email code derives the first keys for good, so
 * what they sealed stays open to it whether or not it was ever read.
 */
export const EMAIL_OFF_KEEPS_LINE = "Anything your email sign-in could already open stays open to it.";

export function providerName(id: PasskeyProviderId | null | undefined): string | null {
  if (!id || id === "other" || id === "unknown") return null;
  return PASSKEY_PROVIDERS[id].name;
}

export function providerWorksOn(id: PasskeyProviderId | null | undefined): string | null {
  if (!id || id === "other" || id === "unknown") return null;
  return PASSKEY_PROVIDERS[id].worksOn;
}

/** The passkeys the chain lists for the account, by stack. Throws when it could not be read. */
async function readPasskeyList(parent: string, me: string): Promise<{ keys: string[]; coOwned: boolean }> {
  if (ACCOUNT_STACK === "safe") {
    // A Safe account is opened by its owner list alone (5b4b).
    const m = await import("./safe-store.js");
    const list = await m.readSafePasskeyList(m.safeSignInReader(), parent, me);
    if (list === "error") throw new Error(READ_FAILED);
    return { keys: list, coOwned: true };
  }
  const { readCoOwners, readKernelSignerFor } = await import("./kernel-account.js");
  const list = await readCoOwners(parent);
  if (list === "error") throw new Error(READ_FAILED);
  if (list !== null) return { keys: list, coOwned: true };
  // One passkey: the account's ECDSA owner (on a device linked before co-owners that is
  // NOT this key, so it is read, not assumed).
  const owner = await readKernelSignerFor(parent, me);
  if (owner === "error") throw new Error(READ_FAILED);
  return { keys: typeof owner === "string" && owner.startsWith("0x") ? [owner] : [me], coOwned: false };
}

export async function loadPasskeyRows(parent: string, self: string): Promise<PasskeyRows> {
  const me = self.toLowerCase();
  const [{ listDeviceGrants }, { verifyDeviceGrantList }, { readPasskeyMeta }] = await Promise.all([
    import("../api/device-grants.js"),
    import("./device-grant-verify.js"),
    import("./passkey-meta.js"),
  ]);
  const [list, res, meta, pinned] = await Promise.all([
    readPasskeyList(parent, me),
    listDeviceGrants(),
    readPasskeyMeta(parent),
    getKV<{ credentialId?: string; provider?: PasskeyProviderId }>(StorageKeys.PASSKEY_CREDENTIAL),
  ]);
  if (!res.ok || !res.data) throw new Error(res.error ?? "Couldn't read your passkeys - try again.");
  const records = verifyDeviceGrantList(res.data.grants, { parent, signers: list.keys });
  const codes = await readCodes(parent, me, list.keys, records);
  return buildPasskeyRows({ ...list, ...codes, records, meta, pinned, self: me, canAdd: res.data.canAddDevices === true });
}

/**
 * Which listed keys are recovery codes, and when each was added (its key ring statement says). Only a key with no
 * device record is asked: every passkey added to an account writes one first, and neither this sign-in nor the key the
 * account was made from is ever a code. So an account with no such key costs no read.
 */
async function readCodes(
  parent: string,
  me: string,
  keys: readonly string[],
  records: readonly VerifiedPasskey[],
): Promise<{ kinds: Record<string, DoorKind>; codeDates: Record<string, number> }> {
  if (ACCOUNT_STACK !== "safe") return { kinds: {}, codeDates: {} };
  const [{ readDoorKinds }, { safeAccountAddress }] = await Promise.all([import("./door-kinds.js"), import("@woco/shared/safe/account")]);
  const recorded = new Set(records.map((r) => r.grantee.toLowerCase()));
  const account = parent.toLowerCase();
  const asked = keys.map((k) => k.toLowerCase()).filter((k) => k !== me && !recorded.has(k) && safeAccountAddress(k) !== account);
  if (asked.length === 0) return { kinds: {}, codeDates: {} };
  const kinds = await readDoorKinds(parent, asked);
  return { kinds, codeDates: Object.values(kinds).includes("code") ? await ringDates(parent).catch(() => ({})) : {} };
}

/** When each key's ring statement was signed, in ms. */
async function ringDates(parent: string): Promise<Record<string, number>> {
  const [m, { fetchKeyRing }] = await Promise.all([import("./safe-store.js"), import("../keyring/ring-read.js")]);
  const { ring } = await m.safeSignInReader()(parent.toLowerCase());
  if (!ring) return {};
  return Object.fromEntries((await fetchKeyRing(ring)).entries.map((e) => [e.statement.coOwner.toLowerCase(), e.statement.issuedAt * 1000]));
}

/** The rows, from what was read: pure. `records` are the verified device records, removed ones included. */
export function buildPasskeyRows(a: {
  keys: readonly string[];
  coOwned: boolean;
  records: readonly VerifiedPasskey[];
  meta: Readonly<Record<string, { provider?: PasskeyProviderId } | undefined>>;
  pinned: { credentialId?: string; provider?: PasskeyProviderId } | null | undefined;
  self: string;
  canAdd: boolean;
  /** Of the keys with no device record, by lowercase address; a key left out is a passkey. */
  kinds?: Readonly<Record<string, DoorKind>>;
  codeDates?: Readonly<Record<string, number>>;
}): PasskeyRows {
  const me = a.self.toLowerCase();
  const keys = a.keys.map((k) => k.toLowerCase());
  const live = a.records.filter((r) => r.removedAt === null);
  const byKey = new Map(live.map((r) => [r.grantee.toLowerCase(), r]));
  const removed = new Set(a.records.filter((r) => r.removedAt !== null).map((r) => r.grantee.toLowerCase()));
  const pinnedTag = a.pinned?.credentialId ? credentialTagOf(credentialIdBytes(a.pinned.credentialId)).toLowerCase() : null;
  // Devices linked by a record before co-owners: not on the list, still sign in - shown,
  // and removable, so nothing that opens the account is invisible (Fable sign-off SHOULD-4).
  const linkedBefore = live.map((r) => r.grantee.toLowerCase()).filter((g) => !keys.includes(g));

  const rows = [...keys, ...linkedBefore].map((k): PasskeyRow => {
    const record = byKey.get(k);
    const tag = record?.credentialTag.toLowerCase() ?? null;
    const local = tag ? a.meta[tag] : undefined;
    const signedInWith = k === me;
    const read = a.kinds?.[k];
    const kind = read === "code" || read === "unread" ? read : "passkey";
    return {
      key: k,
      kind,
      known: read === undefined,
      addedAt: record ? record.issuedAt * 1000 : kind === "code" ? (a.codeDates?.[k] ?? null) : null,
      provider: local?.provider ?? (signedInWith ? (a.pinned?.provider ?? null) : null),
      onThisDevice: signedInWith || local !== undefined || (tag !== null && tag === pinnedTag),
      signedInWith,
      linkedBefore: !keys.includes(k),
      removalUnfinished: keys.includes(k) && !record && removed.has(k),
    };
  });
  // The passkey you are using first, then this device's others, then the rest, newest last; recovery codes below them.
  rows.sort((x, y) =>
    (x.kind === "code") !== (y.kind === "code")
      ? (x.kind === "code" ? 1 : -1)
      : x.signedInWith !== y.signedInWith
      ? (x.signedInWith ? -1 : 1)
      : x.onThisDevice !== y.onThisDevice
        ? (x.onThisDevice ? -1 : 1)
        : (x.addedAt ?? 0) - (y.addedAt ?? 0),
  );
  return { rows, coOwned: a.coOwned, canAdd: a.canAdd };
}

/**
 * The account's email sign-in (5b4b-3 PR 2) as a passkey device sees it: the key that CREATED the account (`creator`,
 * the one whose `safeAccountAddress` is the account), still listed, with no ring entry and no device record. A passkey
 * device cannot see another sign-in's kind (owner rule (a)), so it is named by what it can check: today an email
 * sign-in is always the key its account was made from, and every other passkey writes a record before it is listed.
 * A POSITIVE signal, never "whatever has no record" (security review 12-08): an owner added onchain without a record
 * stays a "Passkey" that can be removed, and never reads as the email sign-in. At most one row, by construction.
 * When an email sign-in can be added to an account it did not create (owner rule (c)), it needs a marker of its own.
 */
export function doorsWithoutBoxKey(rows: readonly PasskeyRow[], withoutEntry: readonly string[], creator: string | null): string[] {
  if (!creator) return [];
  const made = creator.toLowerCase();
  const missing = new Set(withoutEntry.map((k) => k.toLowerCase()));
  return rows
    .filter((r) => r.key === made && missing.has(r.key) && r.addedAt === null && !r.removalUnfinished && !r.linkedBefore)
    .map((r) => r.key);
}
