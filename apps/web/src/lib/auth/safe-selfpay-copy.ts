/**
 * The words a person sees when their account pays for its own change (Phase 4c; copy from the Fable
 * consult 12-03, `phase4c-safe-selfpay-fable-20261203.md`). Spaced " - ", never an em dash.
 *
 * Amounts: a cost or a need is rounded UP and a balance DOWN, to 2 significant figures, never in
 * scientific notation, so the screen never understates what can be taken or overstates what is there.
 */

const WEI_PER_ETH = 10n ** 18n;

/** `wei` as ETH, 2 significant figures, rounded `up` or `down`. */
export function formatEth(wei: bigint, round: "up" | "down"): string {
  if (wei < 0n) throw new RangeError("formatEth: negative");
  if (wei === 0n) return "0";
  const digits = wei.toString().length;
  const scale = digits > 2 ? 10n ** BigInt(digits - 2) : 1n;
  let kept = wei / scale;
  if (round === "up" && wei % scale !== 0n) kept += 1n;
  const v = kept * scale;
  const whole = v / WEI_PER_ETH;
  const frac = (v % WEI_PER_ETH).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export interface SelfPayAsk {
  /** The op's prefund: the most it can take. */
  maxCostWei: bigint;
  /** What the account's own balance pays now (the prefund less its EntryPoint deposit). */
  fromBalanceWei: bigint;
  balanceWei: bigint;
  /** Set aside at the EntryPoint by an earlier self-paid change. */
  depositWei: bigint;
}

/** The ask, as lines: title, body, balance, then the deposit line when there is one. */
export function selfPayAskLines(a: SelfPayAsk): { title: string; body: string; balance: string; deposit: string | null; more: string } {
  return {
    title: `This change costs up to ${formatEth(a.maxCostWei, "up")} ETH`,
    body: "Your account pays the network fee from its own ETH on Base. It usually costs much less - the rest is kept to pay for your account's next change.",
    balance: `Your account has ${formatEth(a.balanceWei, "down")} ETH on Base.`,
    deposit: a.depositWei > 0n ? `${formatEth(a.depositWei, "down")} ETH is already set aside from an earlier change.` : null,
    more: "What is kept can only pay for changes to this account. It can't be sent anywhere else.",
  };
}

export const SELF_PAY_BUTTONS = Object.freeze({ pay: "Pay and continue", cancel: "Cancel" });

export const selfPayShortMessage = (shortWei: bigint): string =>
  `Your account needs ${formatEth(shortWei, "up")} more ETH on Base to pay for this change. Send at least ${formatEth(shortWei, "up")} ETH to your account, then try again. Nothing was changed.`;

/** Always next to the account's address wherever it is shown for funding. */
export const SELF_PAY_BASE_ONLY = "Send on Base only. ETH sent to this address on another network will not arrive and may be lost.";

export const SELF_PAY_OFFER = "WoCo can't pay for this change right now. You can pay for it yourself from your account's ETH on Base.";
export const SELF_PAY_UNREACHABLE = "Couldn't reach a service to send this change - nothing was changed. Try again, or choose another service in settings.";
export const SELF_PAY_FEES_HIGH = "Fees on Base are unusually high right now, so this change wasn't sent - nothing was changed. Try again later.";
export const SELF_PAY_SLOW = "That took a little long and the cost may have changed - nothing was changed. Try again.";
export const SELF_PAY_CANCELLED = "Nothing was changed.";
export const SELF_PAY_WAITING = "Sending your change - this can take a minute.";
export const SELF_PAY_DEAD = "The change didn't go through and nothing was paid. Try again.";
export const selfPayRevertedMessage = (feeWei: bigint): string =>
  `The change didn't go through, but the network fee (${formatEth(feeWei, "up")} ETH) was paid. Nothing else changed.`;
export const selfPayDoneMessage = (feeWei: bigint): string => `Done. This change cost ${formatEth(feeWei, "up")} ETH.`;

export const SELF_PAY_SETTINGS = Object.freeze({
  title: "Services that send your changes",
  note: "WoCo doesn't run these. The one you use sees your account's address and the change before it is onchain.",
});
