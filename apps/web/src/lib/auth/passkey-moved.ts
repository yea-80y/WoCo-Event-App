/**
 * A passkey that answers with another secret than the one that opened the account (two doors PR 4, must-do 9). It has
 * happened to other apps: the passkey is there, the fingerprint works, and what it derives is a different, empty
 * account. Told apart from a wrong pick, because the advice is the opposite: stay signed in, keep the passkey, and use
 * another way in.
 */

const SAID = "This passkey has stopped opening your account on this device. Stay signed in here and keep the passkey.";
export const PASSKEY_MOVED_MESSAGE = `${SAID} If WoCo works on another of your devices, use that one.`;
export const PASSKEY_MOVED_CODE_MESSAGE = `${SAID} To get full use of your account back, use your recovery code, or add this device again from another device where WoCo works.`;

export class PasskeyMovedError extends Error {
  /** `codes`: this account stack has recovery codes. */
  constructor(codes: boolean) {
    super(codes ? PASSKEY_MOVED_CODE_MESSAGE : PASSKEY_MOVED_MESSAGE);
    this.name = "PasskeyMovedError";
  }
}

/**
 * Was the answer the pinned passkey's own? `pinned`: the credential this sign-in had pinned before the sheet, null when
 * there was none. An answer from the picker names its credential; the pinned passkey's own does not.
 */
export function answeredByPinned(pinned: string | null, answer: object): boolean {
  if (!pinned) return false;
  const id = (answer as { credentialId?: unknown }).credentialId;
  return id === undefined || id === pinned;
}
