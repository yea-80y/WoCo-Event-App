/**
 * A passkey that answers with another secret than the one that opened the account (two doors PR 4, must-do 9). It has
 * happened to other apps: the passkey is there, the fingerprint works, and what it derives is a different, empty
 * account. Told apart from a wrong pick, because the advice is the opposite: stay signed in, keep the passkey, and use
 * another way in.
 */

const SAID = "This passkey has stopped opening your account on this device. Stay signed in here and keep the passkey.";
export const PASSKEY_MOVED_MESSAGE = `${SAID} If WoCo works on another of your devices, use that one.`;
export const PASSKEY_MOVED_CODE_MESSAGE = `${PASSKEY_MOVED_MESSAGE} To get it working here again, use your recovery code.`;

export class PasskeyMovedError extends Error {
  /** `codes`: this account stack has recovery codes. */
  constructor(codes: boolean) {
    super(codes ? PASSKEY_MOVED_CODE_MESSAGE : PASSKEY_MOVED_MESSAGE);
    this.name = "PasskeyMovedError";
  }
}

/**
 * The credential pinned here, only when it is certainly this sign-in's own: it gave `signedInKey` when it was pinned. A
 * pin can belong to another sign-in - another tab's, one closed half-way, or one whose own pin never saved - and that
 * passkey gives another key because it opens another account, not because it stopped working.
 */
export function pinOfSignIn(pin: { credentialId: string; key?: string } | null | undefined, signedInKey: string | null): string | null {
  return pin?.key && signedInKey && pin.key === signedInKey.toLowerCase() ? pin.credentialId : null;
}

/** Was the answer the pinned passkey's own? `pinned`: {@link pinOfSignIn}, read before the sheet. */
export function answeredByPinned(pinned: string | null, answer: { credentialId: string }): boolean {
  return pinned !== null && answer.credentialId === pinned;
}
