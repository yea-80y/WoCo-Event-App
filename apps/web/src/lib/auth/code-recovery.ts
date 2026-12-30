/**
 * One recovery, from the code being entered to this device being signed in (two doors PR 4): what the screen holds.
 * Three taps, because each window needs one of its own (must-do 10): enter the code, make a passkey, and - only when
 * something stopped - try again.
 *
 * The code's keys live here and nowhere else. They are zeroed when the recovery ends: signed in, closed, or
 * RECOVERY_LIMIT_MS after the code was entered. A step already running is finished first, never cut in half: past its
 * send there is nothing to take back, and before it the person has asked for it.
 */
import type { PasskeyWindowCodeResult } from "@woco/shared/auth/passkey-window-protocol";
import { ShownError } from "../shown-error.js";
import type { CodeDoor } from "./code-door.js";
import {
  openWithCode,
  PasskeyMaybeAddedError,
  putPasskeyOn,
  RECOVER_CLOSED_MESSAGE,
  type OpenedAccount,
  type PutPasskeyIo,
  type RecoveredAccount,
  type RecoverStep,
} from "./code-recover.js";

/** How long an entered code stays usable on this page. */
export const RECOVERY_LIMIT_MS = 15 * 60_000;

export const RECOVER_SIGNED_IN_ELSEWHERE_MESSAGE =
  "You're signed in to a different account on this device. Sign out first, then use your recovery code.";
export const RECOVER_NOT_SIGNED_IN_MESSAGE =
  "Your new passkey is on your account, but signing in here didn't finish. Try again, or sign in with your new passkey.";

/** The passkey is a way into the account; only this device's sign-in is missing. */
export class RecoveredNotSignedInError extends ShownError {
  constructor(readonly reason: unknown) {
    super(RECOVER_NOT_SIGNED_IN_MESSAGE);
    this.name = "RecoveredNotSignedInError";
  }
}

export interface CodeRecoveryHost<P extends { address: string }> {
  /** The window: the code's keys and the address saved beside it. */
  enterCode(): Promise<PasskeyWindowCodeResult>;
  /** The address of an owner key, lowercase. */
  addressOf(ownerKey: Uint8Array): string;
  io(open: () => boolean): PutPasskeyIo<P>;
  /** Throws, in words, while this device is signed in to another account. Its answer throws once this device's sign-in
   *  is no longer what it was: a sign-out, or another sign-in, during a recovery stands. */
  mayOpen(account: string): () => void;
  /** A new passkey on this device, never pinned or signed in with here. */
  makePasskey(): Promise<P>;
  /** `still`: called again right before anything of the new sign-in is kept. */
  signIn(passkey: P, got: RecoveredAccount, still: () => void): Promise<{ finished: boolean }>;
  /** `fn` once `ms` of real time have passed, sleep included; the answer calls it off. */
  after(ms: number, fn: () => void): () => void;
}

export interface CodeRecovery {
  /** The account the code opened; null until it has. */
  readonly account: string | null;
  /** The passkey is made: another try needs no window. */
  readonly passkeyMade: boolean;
  /** What is known of a passkey made here that has not signed in: "off" = certainly not on the account; "maybe" = a
   *  change that adds it was sent and nothing has said how it ended. Null: none. Still said once the recovery is over. */
  readonly passkeyLeft: "off" | "maybe" | null;
  /** Over: the code must be entered again. */
  readonly ended: boolean;
  /** Step A. A refusal keeps the code, so the screen can ask for the kit's address and call again. */
  open(address?: string | null): Promise<string>;
  /** Step B and the sign-in. The passkey is made once: another try puts the same one on. */
  addPasskey(onStep?: (s: RecoverStep | "making" | "signing-in") => void): Promise<{ finished: boolean }>;
  close(): void;
}

export async function startRecovery<P extends { address: string }>(h: CodeRecoveryHost<P>): Promise<CodeRecovery> {
  const entered = await h.enterCode();
  const door: CodeDoor = { address: h.addressOf(entered.keys.ownerKey), keys: entered.keys };
  const hint = entered.account ?? null;
  const deadline = Date.now() + RECOVERY_LIMIT_MS;
  let ended = false;
  let closing = false;
  let running = false;
  let opened: OpenedAccount | null = null;
  let made: P | null = null;
  let left: CodeRecovery["passkeyLeft"] = null;

  const end = () => {
    ended = true;
    stopClock();
    opened = null;
    made = null;
    for (const k of Object.values(door.keys) as Uint8Array[]) k.fill(0);
  };
  const close = () => {
    closing = true;
    if (!running && !ended) end();
  };
  const stopClock = h.after(RECOVERY_LIMIT_MS, close);
  const io = h.io(() => !ended);

  /** By the clock, not the timer: a laptop that slept wakes with the timer late. */
  const live = () => {
    if (Date.now() >= deadline) close();
    if (ended || closing) throw new ShownError(RECOVER_CLOSED_MESSAGE);
  };

  /** One step at a time; a close meanwhile takes effect when it settles. */
  async function step<T>(run: () => Promise<T>): Promise<T> {
    if (running) throw new Error("recovery: a step is already running");
    live();
    running = true;
    try {
      return await run();
    } finally {
      running = false;
      if (closing && !ended) end();
    }
  }

  return {
    get account() {
      return opened?.account ?? null;
    },
    get passkeyMade() {
      return made !== null;
    },
    get passkeyLeft() {
      return left;
    },
    get ended() {
      return ended;
    },
    open: (address) =>
      step(async () => {
        const o = await openWithCode(io, door, address ?? hint);
        h.mayOpen(o.account);
        opened = o;
        return o.account;
      }),
    addPasskey: (onStep = () => {}) =>
      step(async () => {
        const o = opened;
        if (!o) throw new Error("recovery: no account opened yet");
        // Before a passkey is made: a refusal after it would leave one that opens nothing.
        const still = h.mayOpen(o.account);
        if (!made) {
          onStep("making");
          made = await h.makePasskey();
          left = "off";
          // Left, or out of time, while the passkey was being made: nothing has been changed, so nothing is.
          live();
        }
        const passkey = made;
        // A later try that stops before its own send says nothing about an earlier one: "maybe" stays until this returns.
        const got = await putPasskeyOn(io, door, o, passkey, onStep).catch((e) => {
          if (e instanceof PasskeyMaybeAddedError) left = "maybe";
          throw e;
        });
        left = null;
        onStep("signing-in");
        let settled: { finished: boolean };
        try {
          still();
          settled = await h.signIn(passkey, got, still);
        } catch (e) {
          console.warn("[auth] recovery: the passkey is on the account, the sign-in did not finish:", e);
          throw new RecoveredNotSignedInError(e);
        }
        closing = true;
        return settled;
      }),
    close,
  };
}
