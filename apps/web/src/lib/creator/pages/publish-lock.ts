/**
 * One publish at a time in this browser, in any tab: a website's settings are read, changed and
 * written again, and two at once would each write over the other's (the builder's Publish, and the
 * pages published again by themselves). Between devices the server's own guard refuses the second.
 *
 * `taken`: the answer when another holds it now. Left out, this one waits its turn.
 */
export async function withPublishLock<T>(
  fn: () => Promise<T>,
  { taken, locks = globalThis.navigator?.locks }: { taken?: T; locks?: Pick<LockManager, "request"> } = {},
): Promise<T> {
  if (!locks) return fn();
  let asked = false;
  try {
    return await locks.request("woco:publish", { ifAvailable: taken !== undefined }, async (lock) => {
      asked = true;
      return lock ? fn() : taken!;
    });
  } catch (e) {
    // The browser refused the lock itself (a sandboxed frame): a publish is still better than none.
    if (asked) throw e;
    return fn();
  }
}
