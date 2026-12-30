/**
 * "A new passkey was added to your account" (#746, Fable consult 9 Q5): each device
 * remembers the account's passkey list as it last saw it and, on the next open,
 * names any passkey added since. It is the main defence when someone else adds a
 * device of their own. The CHAIN's list is diffed, so nothing a re-grant does can
 * look new; a list never seen before is remembered silently; this device's own
 * additions are remembered as they land. Per-device memory only (localStorage).
 */

import { ACCOUNT_STACK } from "@woco/shared/account/stack";

const key = (parent: string) => `woco:passkeys:seen:${parent.toLowerCase()}`;

/** When this device last remembered a list it had read, ms. Its own key: the list's format is on live devices. */
const lookedKey = (parent: string) => `woco:passkeys:looked:${parent.toLowerCase()}`;

function readSeen(parent: string): string[] | null {
  try {
    const raw = globalThis.localStorage?.getItem(key(parent));
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
  } catch {
    return null;
  }
}

function writeSeen(parent: string, keys: readonly string[]): void {
  try {
    globalThis.localStorage?.setItem(key(parent), JSON.stringify([...new Set(keys.map((k) => k.toLowerCase()))]));
  } catch {
    /* private window or blocked storage: the alert simply stays quiet */
  }
}

function writeLooked(parent: string): void {
  try {
    globalThis.localStorage?.setItem(lookedKey(parent), String(Date.now()));
  } catch {
    /* as writeSeen */
  }
}

/** The last time this device saw nothing new, or null (never, or before it kept the time). */
export function lastLooked(parent: string): number | null {
  try {
    const at = Number(globalThis.localStorage?.getItem(lookedKey(parent)));
    return Number.isSafeInteger(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
}

/**
 * The alert's title. A Safe account's list holds more than passkeys, and only the key's own record can say which, so
 * there it is "a new way in" unless every one of them says it is a recovery code (two doors PR 4, must-do 7). The chain
 * gives no date of its own: "since" is when this device last looked.
 */
export function addedTitle(n: number, o: { safe: boolean; codes: boolean; since: string | null }): string {
  const one = o.codes ? "recovery code" : o.safe ? "way in" : "passkey";
  const many = o.codes ? "recovery codes" : o.safe ? "ways in" : "passkeys";
  const since = o.since ? ` since ${o.since}` : "";
  return n === 1 ? `A new ${one} was added to your account${since}` : `${n} new ${many} were added to your account${since}`;
}

/** This device just put `added` on the list itself: never alert for it. */
export function rememberOwnPasskey(parent: string, added: string): void {
  const seen = readSeen(parent);
  if (seen) writeSeen(parent, [...seen, added]);
}

/** The diff, pure: what is on the list now that was not when this device last looked. */
export function newSince(seen: readonly string[], now: readonly string[], self: string): string[] {
  const before = new Set(seen.map((k) => k.toLowerCase()));
  return now.map((k) => k.toLowerCase()).filter((k) => !before.has(k) && k !== self.toLowerCase());
}

/** The account's passkeys as the chain lists them, by stack; "error" when unread. */
export type PasskeyListReader = (parent: string, self: string) => Promise<readonly string[] | "error">;

/** Under Safe the account's owners on Base (5b4b), never the Kernel's chain; on the Kernel its co-owners. */
const chainPasskeys: PasskeyListReader = async (parent, self) => {
  if (ACCOUNT_STACK === "safe") {
    const m = await import("./safe-store.js");
    return m.readSafePasskeyList(m.safeSignInReader(), parent, self);
  }
  const { readCoOwners } = await import("./kernel-account.js");
  const list = await readCoOwners(parent);
  if (list === "error") return "error";
  return list ?? [self.toLowerCase()];
};

/**
 * Passkeys added since this device last looked; [] when none, when this is the first
 * look (remembered silently) or when the list could not be read.
 */
export async function passkeysAddedSinceLastLook(parent: string, self: string, readList: PasskeyListReader = chainPasskeys): Promise<string[]> {
  const now = await readList(parent, self);
  if (now === "error") return [];
  const seen = readSeen(parent);
  if (seen === null) {
    writeSeen(parent, now);
    writeLooked(parent);
    return [];
  }
  const added = newSince(seen, now, self);
  // Removals and nothing-new are remembered at once; additions only once answered.
  if (added.length === 0) {
    writeSeen(parent, now);
    writeLooked(parent);
  }
  return added;
}

/**
 * "Yes, it was me" (or after removing them): remember exactly the passkeys the alert
 * SHOWED - never a fresh read, which could quietly accept one added after the alert
 * appeared (background commit review: a check-then-act gap).
 */
export function acknowledgePasskeys(parent: string, shown: readonly string[]): void {
  writeSeen(parent, [...(readSeen(parent) ?? []), ...shown]);
}
