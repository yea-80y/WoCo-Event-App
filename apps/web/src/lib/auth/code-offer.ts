/**
 * After which refused passkey sign-ins the sheet points at the recovery code (two doors PR 4, must-do 4): those that
 * say this passkey does not open the account any more, or never fully did. Not after a cancel, a browser's refusal or a
 * failed read, where trying again is the answer. By name: the errors live in modules the sign-in sheet must not load.
 */
const NAMES: ReadonlySet<string> = new Set([
  // Its record, or the account itself, says it answers for something else.
  "PasskeyRecordMismatchError",
  "PasskeyFromAnotherDeviceError",
  "PasskeyMovedError",
  // It is there, and gives no secret to open an account with.
  "PasskeyPrfUnsupportedError",
  "PasskeyBadPrfLengthError",
  // The account no longer lists it.
  "OrphanedCredentialError",
  "DeviceRemovedError",
]);
const SAFE_REASONS: ReadonlySet<string> = new Set(["not-set-up", "removed-or-unfinished"]);

export function refusalOffersCode(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (NAMES.has(error.name)) return true;
  return error.name === "SafeSignInRefusedError" && SAFE_REASONS.has(String((error as { reason?: unknown }).reason));
}
