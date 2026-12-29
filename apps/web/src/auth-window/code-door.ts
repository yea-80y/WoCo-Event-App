/**
 * The recovery code inside the sign-in window (two doors PR 2; plan check 12-29 Q3-Q5). Pure, so the rules are tested
 * without a page: the window (window.ts) only shows, copies and reads.
 *
 * What the window guarantees for a code: it is made here (`code-make` only ever GENERATES - the window never makes a
 * door from a code someone typed), it is shown and saved here, and only the four door keys it gives leave, to the
 * opener. No WebAuthn: neither action touches `navigator.credentials` for a passkey or names the RP ID, so a code-only
 * build for another address is a build setting (Q5).
 */
import {
  PASSKEY_WINDOW_ACCOUNT_RE,
  type PasskeyWindowCodeResult,
} from "@woco/shared/auth/passkey-window-protocol";
import {
  RecoveryCodeError,
  newRecoveryCode,
  parseRecoveryCode,
  recoveryCodeDoorKeys,
  type RecoveryCodeProblem,
} from "@woco/shared/crypto/recovery-code";

/** FROZEN with the window release: the kit file's first line. A later kit format is a new line, `v2`. */
export const RECOVERY_KIT_FORMAT = "WoCo recovery kit v1";
/** The kit's file name as the browser saves it. */
export const RECOVERY_KIT_FILE = "woco-recovery-kit.txt";
/** The name a password manager shows for the saved entry, where the browser takes one (Chrome, Edge). */
export const RECOVERY_CODE_ENTRY_NAME = "WoCo recovery code";
/**
 * FROZEN with the kit: the words every kit tells its holder to look for in WoCo, for as long as kits exist. The
 * window's recovery title, the app's sheet and the app's recovery button (PR 4) must all say exactly this.
 */
export const RECOVERY_CODE_USE_LABEL = "Use your recovery code";

/**
 * The kit: self-describing and free of any host name, because a kit lives for years and none of it can be changed
 * later (Q5 item 3). Plain text, CRLF-free, one fact a line.
 */
export function recoveryKitText(code: string, account: string, date: string): string {
  return [
    RECOVERY_KIT_FORMAT,
    "",
    `Recovery code: ${code}`,
    `Account: ${account}`,
    "Network: Base",
    `Made: ${date}`,
    "",
    `Use it in WoCo under '${RECOVERY_CODE_USE_LABEL}' if your passkey ever stops working.`,
    "Keep it somewhere safe and private. Anyone who has this code can get into your account.",
    "",
  ].join("\n");
}

/** A code just made: shown and kept by the person, the bytes checked against what they enter back. */
export interface MadeCode {
  code: string;
  bytes: Uint8Array;
}

export function makeCode(): MadeCode {
  return newRecoveryCode();
}

/** What an entry is: the code (its bytes), or why not, in the person's terms. */
export type CodeEntry = { ok: true; bytes: Uint8Array } | { ok: false; problem: RecoveryCodeProblem | "other-code" };

/** Read what the person entered. With `expected`, a valid code that is not this one is "other-code". */
export function readEntry(input: string, expected?: Uint8Array): CodeEntry {
  let bytes: Uint8Array;
  try {
    bytes = parseRecoveryCode(input);
  } catch (e) {
    if (e instanceof RecoveryCodeError) return { ok: false, problem: e.problem };
    throw e;
  }
  if (expected && !sameBytes(bytes, expected)) {
    bytes.fill(0);
    return { ok: false, problem: "other-code" };
  }
  return { ok: true, bytes };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

/** The one line the window shows for an entry that is not the code. Never "saved", never a guess at which character. */
export function entryProblemLine(problem: RecoveryCodeProblem | "other-code"): string {
  switch (problem) {
    case "other-code":
      return "That's not the code shown above. Check each character and try again.";
    case "prefix":
      return "A WoCo recovery code starts with WOCO1. Check what you entered and try again.";
    case "length":
      return "That code is too short or too long. Check each character and try again.";
    case "character":
    case "check":
      return "That code isn't right. Check each character and try again.";
  }
}

/** The username that came with an entry, as the account hint: an address in lowercase, else null (never trusted). */
export function accountHint(username: string): string | null {
  const u = username.trim().toLowerCase();
  return PASSKEY_WINDOW_ACCOUNT_RE.test(u) ? u : null;
}

/** The door's four keys from the code's bytes; the bytes are zeroed here, whatever happens. */
export function codeResult(bytes: Uint8Array, account?: string | null): PasskeyWindowCodeResult {
  try {
    const keys = recoveryCodeDoorKeys(bytes);
    return account === undefined ? { keys } : { keys, account };
  } finally {
    bytes.fill(0);
  }
}
