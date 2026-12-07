/**
 * A link's answer, checked before the new device keeps any of it.
 *
 * The pairing mailbox takes the FIRST answer from anyone holding the code (`PairingAnsweredError` on the approving
 * device is that case), and the sealed box binds the answer to this pairing, not to its writer. The sign-in that
 * follows believes the answer's ACCOUNT only through the server's verdict or the chain's owner list. Its SECRETS are
 * believed here: only when the account's key ring, read from the chain, names exactly those keys. Without this, a
 * device could join the right account holding secrets someone else chose, and its own enrolment would then anchor
 * a ring whose feed signer and order key that party holds.
 *
 * Pure: the anchor read, the ring fetch and the clock are passed in.
 */
import { hexToBytes, bytesToHex } from "@noble/hashes/utils.js";
import type { KeyRing } from "@woco/shared/keyring/ring";
import type { AccountChain } from "./account-chain.js";
import type { LinkSecret } from "./pairing-channel.js";
import { ShownError } from "../shown-error.js";

export const LINK_NOT_YOURS_MESSAGE = "This code wasn't answered by your account. Start again with a new code.";
export const LINK_KEYS_MOVED_MESSAGE = "Your account's keys changed while this was linking. Start again with a new code.";
export const LINK_UNCHECKED_MESSAGE = "Couldn't check your account just now. Start again with a new code.";

/** One budget for the whole check: the link's secret is gone once the sign-in fails, so a retry is a new code. */
export const LINK_CHECK_BUDGET_MS = 30_000;
export const LINK_CHECK_POLL_MS = 1_000;
/** One read or ring fetch: the budget is looked at only between attempts, and a sign-in is held meanwhile. */
export const LINK_CHECK_ATTEMPT_MS = 8_000;

function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`link check: no answer in ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export type LinkAnswerRefusal = "not-yours" | "moved" | "unchecked";

const MESSAGES: Record<LinkAnswerRefusal, string> = {
  "not-yours": LINK_NOT_YOURS_MESSAGE,
  moved: LINK_KEYS_MOVED_MESSAGE,
  unchecked: LINK_UNCHECKED_MESSAGE,
};

export class LinkAnswerRefusedError extends ShownError {
  constructor(readonly reason: LinkAnswerRefusal) {
    super(MESSAGES[reason]);
    this.name = "LinkAnswerRefusedError";
  }
}

export interface LinkAnswerCheckIo {
  /** The account's ring anchor: its ref (bare hex), null for none, "error" when unread. */
  readAnchor(): Promise<string | null | "error">;
  /** A ring by ref, checked against its own bytes. */
  fetchRing(ref: string): Promise<KeyRing>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

function secretBytes(hex: string): Uint8Array {
  return hexToBytes(hex.replace(/^0x/i, "").toLowerCase());
}

/**
 * The chain this device may keep for the answer's account: the anchored ring's ref and generation, the ring's own
 * earlier secrets, the answer's current one. Waits for the ring the answer names (a read behind the approver's
 * change shows an older ring of the same generation, or none), within the budget; a same-generation ring that
 * checks out but is never the named one is kept at the end (another passkey wrote one since). Throws
 * {@link LinkAnswerRefusedError}; nothing is stored by this function.
 */
export async function checkLinkAnswer(
  secret: LinkSecret,
  io: LinkAnswerCheckIo,
  opts: { budgetMs?: number; pollMs?: number; attemptMs?: number } = {},
): Promise<AccountChain> {
  const attemptMs = opts.attemptMs ?? LINK_CHECK_ATTEMPT_MS;
  const { verifyCarriedSecrets, KeyRingOpenError } = await import("@woco/shared/keyring/ring");
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + (opts.budgetMs ?? LINK_CHECK_BUDGET_MS);
  const named = secret.chain?.ringRef ?? null;
  const told = secret.chain?.gen ?? 0;
  const current = told > 0 ? secret.chain!.secrets[told - 1]! : secret.seed;

  /** The chain to keep for `ring` at `ref`, or the refusal. */
  async function checked(ref: string, ring: KeyRing): Promise<AccountChain> {
    const s = secretBytes(current);
    const seed = secretBytes(secret.seed);
    let opened;
    try {
      opened = await verifyCarriedSecrets(ring, { expectedParent: secret.parent, secret: s, seed });
    } catch (e) {
      if (e instanceof KeyRingOpenError) throw new LinkAnswerRefusedError("not-yours");
      throw e;
    } finally {
      s.fill(0);
      seed.fill(0);
    }
    try {
      const secrets: string[] = [];
      for (let g = 1; g < ring.gen; g++) {
        const p = opened.prior[g];
        secrets.push(p ? `0x${bytesToHex(p)}` : "");
      }
      if (ring.gen > 0) secrets.push(`0x${bytesToHex(opened.secret)}`);
      return { ringRef: ref, gen: ring.gen, secrets };
    } finally {
      opened.secret.fill(0);
      for (const p of opened.prior) p?.fill(0);
    }
  }

  let fallback: AccountChain | null = null;
  for (;;) {
    try {
      const anchor = await within(attemptMs, io.readAnchor());
      if (anchor !== "error" && anchor !== null) {
        const ring = await within(attemptMs, io.fetchRing(anchor));
        // A newer generation: a removal landed after the answer was sealed.
        if (ring.gen > told) throw new LinkAnswerRefusedError("moved");
        // An older one is a read behind the approver's: asked again.
        if (ring.gen === told) {
          const chain = await checked(anchor, ring);
          if (named === null || anchor === named) return chain;
          fallback = chain;
        }
      }
    } catch (e) {
      if (e instanceof LinkAnswerRefusedError) throw e;
      // A read or fetch that failed is asked again, never an answer.
    }
    if (now() >= deadline) {
      if (fallback) return fallback;
      throw new LinkAnswerRefusedError("unchecked");
    }
    await sleep(opts.pollMs ?? LINK_CHECK_POLL_MS);
  }
}
