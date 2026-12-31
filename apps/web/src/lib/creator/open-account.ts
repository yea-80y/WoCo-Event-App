/**
 * The account whose private organiser pages may be open now; null = none yet.
 *
 * A sign-in sets the account before its keys arrive, and a page that opened in between read "no keys" and stayed on that
 * answer (the privacy notice's "Couldn't confirm your account keys", 2026-12-30). So an account opens once its sign-in has
 * finished. After that `busy` no longer matters: every later prompt sets it too, and must not close the page it came from.
 */
export function openAccount(
  open: string | null,
  now: { ready: boolean; parent: string | null | undefined; busy: boolean },
): string | null {
  const parent = now.ready ? (now.parent?.toLowerCase() ?? null) : null;
  return parent !== open && now.busy ? null : parent;
}
