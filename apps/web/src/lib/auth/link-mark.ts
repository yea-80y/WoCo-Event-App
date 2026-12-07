/**
 * 5b4b-2 PR 3a (Fable 5b4b-2 consult Q2): the mark of a Safe link whose envelope is not written yet. Its own module,
 * not `safe-*`: the store reads it at restore, synchronously, and keeps every `safe-*` module out of its first load.
 */
import { linkedEnvelopePendingKey } from "./make-main-key.js";

type MarkStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Per passkey, naming the ACCOUNT it joined (rule 3) - a mark naming another account is no mark (rule 4). The
 * Kernel's link writes "1" under the same key: the two never meet (one stack per build), and "1" names no account.
 */
export const linkMark = {
  is(store: MarkStore | undefined, seedAddr: string, account: string): boolean {
    try {
      return store?.getItem(linkedEnvelopePendingKey(seedAddr)) === account.toLowerCase();
    } catch {
      return false;
    }
  },
  set(store: MarkStore | undefined, seedAddr: string, account: string): void {
    try {
      store?.setItem(linkedEnvelopePendingKey(seedAddr), account.toLowerCase());
    } catch {
      /* without storage the next session mint's back-fill is the retry */
    }
  },
  clear(store: MarkStore | undefined, seedAddr: string): void {
    try {
      store?.removeItem(linkedEnvelopePendingKey(seedAddr));
    } catch {
      /* nothing to clear */
    }
  },
};
