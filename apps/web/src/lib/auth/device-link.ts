/**
 * Linking another device (#746 step 4, Fable consult 7): the new device shows a
 * code, the main device scans it. Loaded lazily - only these two flows need it.
 *
 * The messages, inside the pairing channel's sealed boxes (`pairing-channel.ts`):
 *   offer   (device being linked)  its passkey's address, the hash of its
 *                                  credential id, and a key that lives for this
 *                                  one pairing. Nothing about the device itself:
 *                                  the main shows only what it knows.
 *   answer  (main)                 the account and its seed, sealed to that key,
 *                                  sent after the main registered the grant.
 * Since every passkey became a co-owner (#746) the answering device also puts the new
 * passkey on the account's list before it answers; making one "the main" is gone.
 * What a message may change is decided by the grant's signature and the server's
 * grant list, never by the message.
 *
 * The parts that need the auth store's state (signing in, the owner's key, the
 * grant) are passed in by `auth-store.svelte.ts`; so are the transport and the
 * passkey, which is what lets the tests run both halves against each other.
 */

import {
  MAX_DEVICE_GRANTS,
  credentialTagOf,
  parseDeviceGrant,
  type DeviceGrantMessage,
  type PasskeyProviderId,
} from "@woco/shared";
import {
  asCeremonyCancel,
  createAddedPasskey,
  passkeyHandleOnThisOrigin,
  pinPasskeyCredential,
  restorePasskeyAccount,
  type PasskeyLogin,
} from "./passkey-account.js";
import { credentialIdBytes } from "./passkey-record.js";
import { linkedEnvelopePendingKey } from "./make-main-key.js";
import type { LinkSecret, PairingTransport } from "./pairing-channel.js";

const ADDRESS = /^0x[0-9a-f]{40}$/;
const BYTES32 = /^0x[0-9a-f]{64}$/;
const XWING_PK_HEX = /^[0-9a-f]{2432}$/;
const SIG = /^0x[0-9a-fA-F]{130}$/;

export interface LinkOffer {
  v: 1;
  kind: "link";
  grantee: string;
  credentialTag: string;
  recipientPk: string;
}

export interface LinkAnswer {
  v: 1;
  kind: "link";
  sealed: unknown;
}

/**
 * A passkey already on the account asking for its keys (#186): left out of the key ring
 * by a removal, it sends its member - public and self-authenticating - for the other
 * device to add. Nothing secret travels: the ring is the answer.
 */
export interface KeysOffer {
  v: 1;
  kind: "keys";
  member: { statement: unknown; boxKey: string };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function parseLinkOffer(v: unknown): LinkOffer | null {
  if (!isObject(v) || v.v !== 1 || v.kind !== "link") return null;
  const { grantee, credentialTag, recipientPk } = v;
  if (typeof grantee !== "string" || !ADDRESS.test(grantee)) return null;
  if (typeof credentialTag !== "string" || !BYTES32.test(credentialTag)) return null;
  if (typeof recipientPk !== "string" || !XWING_PK_HEX.test(recipientPk)) return null;
  return { v: 1, kind: "link", grantee, credentialTag, recipientPk };
}

export function parseKeysOffer(v: unknown): KeysOffer | null {
  if (!isObject(v) || v.v !== 1 || v.kind !== "keys" || !isObject(v.member)) return null;
  const { statement, boxKey } = v.member;
  if (!isObject(statement) || typeof boxKey !== "string") return null;
  return { v: 1, kind: "keys", member: { statement, boxKey } };
}

export type PairingOffer = LinkOffer | KeysOffer;

export function parsePairingOffer(v: unknown): PairingOffer | null {
  return parseLinkOffer(v) ?? parseKeysOffer(v);
}

export function parseLinkAnswer(v: unknown): LinkAnswer | null {
  if (!isObject(v) || v.v !== 1 || v.kind !== "link" || !isObject(v.sealed)) return null;
  return { v: 1, kind: "link", sealed: v.sealed };
}

export const LINK_CODE_UNREADABLE = "That isn't a WoCo code. Scan the code on the other device, or type it in.";
export const LINK_CODE_UNKNOWN = "The other device sent something this one doesn't understand. Update WoCo on both and start again.";
export const LINK_ANSWERED_ELSEWHERE =
  "Someone else answered this code first. Nothing was linked here - don't trust what the other device shows; start again.";

/** Approve again after a lost reply, and the answer on the code could not be read back: it may be this tab's, or someone else's. */
export const LINK_ANSWERED_UNCHECKED =
  "This code was already answered, maybe from here. If the other device doesn't show your account, don't trust it - remove it from Your passkeys and start again.";
/** The same, once the code has expired: an earlier answer from here may have linked the other device, or someone else's. */
export const LINK_EXPIRED_MAYBE_LINKED =
  "The other device's code has expired. If it shows your account, you're done. If it doesn't, don't trust what it shows - remove it from Your passkeys and start again there.";
/** The answer's POST got no reply: it may have landed. A second Approve is safe now - it reads the answer back. */
export const LINK_MAYBE_DELIVERED =
  "Couldn't reach the other device. Try again - if it still doesn't finish linking, remove it from Your passkeys.";

// ---------------------------------------------------------------------------
// The new device
// ---------------------------------------------------------------------------

/** This tab's passkey for a link still in progress, so a reload asks for the same
 *  one again instead of making a second. Its id only - never key material. */
const PAIRING_CREDENTIAL_KEY = "woco:pairing-credential";

type PairingCredential = { credentialId: string; provider?: PasskeyProviderId };

function readPairingCredential(): PairingCredential | null {
  try {
    const raw = globalThis.sessionStorage?.getItem(PAIRING_CREDENTIAL_KEY);
    const v = raw ? (JSON.parse(raw) as { credentialId?: unknown; provider?: unknown }) : null;
    return v && typeof v.credentialId === "string"
      ? { credentialId: v.credentialId, ...(typeof v.provider === "string" ? { provider: v.provider as PasskeyProviderId } : {}) }
      : null;
  } catch {
    return null;
  }
}

function writePairingCredential(v: PairingCredential | null): void {
  try {
    if (v) globalThis.sessionStorage?.setItem(PAIRING_CREDENTIAL_KEY, JSON.stringify(v));
    else globalThis.sessionStorage?.removeItem(PAIRING_CREDENTIAL_KEY);
  } catch {
    /* without storage a reload makes a new passkey - the old one stays unused */
  }
}

export type LinkingPasskey = PasskeyLogin & { provider?: PasskeyProviderId };

/** The passkey this device links with: the one this tab already made, else a new one. */
export async function pairingPasskey(): Promise<LinkingPasskey> {
  const pending = readPairingCredential();
  if (pending) {
    try {
      const material = await restorePasskeyAccount({
        retryDiscoverable: false,
        credential: passkeyHandleOnThisOrigin(pending.credentialId, pending.provider),
      });
      return { ...material, credentialId: pending.credentialId, provider: pending.provider, handleKind: "added", attachment: "platform" };
    } catch (e) {
      // Declined, or gone from the manager: either way the next try makes a new one,
      // and this one never opens a second sheet.
      writePairingCredential(null);
      throw asCeremonyCancel(e);
    }
  }
  const added = await createAddedPasskey({
    exclude: [],
    createdOn: new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }),
  });
  writePairingCredential({ credentialId: added.credentialId, provider: added.provider });
  return { ...added, handleKind: "added", attachment: "platform" };
}

export interface LinkThisDeviceOptions {
  onCode: (code: { typed: string; qr: string }) => void;
  onStep?: (step: "creating" | "waiting" | "linking") => void;
  signal?: AbortSignal;
}

export interface LinkThisDeviceDeps {
  apiBase: string;
  /** Sign in as a device of `secret.parent` - the server's verdict decides. */
  signIn: (account: LinkingPasskey, secret: LinkSecret) => Promise<void>;
  transport?: PairingTransport;
  passkey?: () => Promise<LinkingPasskey>;
  /** After the sign-in: pin the passkey here, write its envelope, record and label. */
  settle?: (account: LinkingPasskey, secret: LinkSecret, credentialTag: string) => Promise<LinkSettled | void>;
}

/**
 * How a link ended once signed in. `finished` false (Safe, Fable 5b4b-2 Q2): the passkey works on this device, but
 * its envelope is not written yet, so it signs in nowhere else - never shown as "linked" then.
 */
export interface LinkSettled {
  finished: boolean;
}

export async function runLinkThisDevice(opts: LinkThisDeviceOptions, deps: LinkThisDeviceDeps): Promise<LinkSettled> {
  opts.onStep?.("creating");
  const account = await (deps.passkey ?? pairingPasskey)();
  const ch = await import("./pairing-channel.js");
  const code = ch.newPairingCode();
  const channel = ch.pairingChannel(code);
  const transport = deps.transport ?? ch.httpPairingTransport(deps.apiBase);
  const recipient = ch.newPairingRecipient();
  const grantee = account.address.toLowerCase();
  const credentialTag = credentialTagOf(credentialIdBytes(account.credentialId));
  try {
    // Posted before the code is shown: the slot is write-once, so nobody who sees
    // the code can file an offer under it first.
    await transport.post(
      channel.id,
      "offer",
      await channel.seal("offer", { v: 1, kind: "link", grantee, credentialTag, recipientPk: recipient.publicKeyHex }),
    );
    opts.onCode({ typed: ch.formatPairingCode(code), qr: ch.pairingQrPayload(code) });
    opts.onStep?.("waiting");
    const box = await ch.waitForSlot(transport, channel.id, "answer", { signal: opts.signal });
    opts.onStep?.("linking");
    // Anything that does not open is not from the main device - one message for all of it.
    const answer = parseLinkAnswer(await channel.open("answer", box).catch(() => null));
    const secret = answer
      ? await ch.openLinkSecret(recipient, answer.sealed, { id: channel.id, grantee }).catch(() => null)
      : null;
    if (!secret) throw new Error(LINK_CODE_UNKNOWN);
    recipient.forget();
    await deps.signIn(account, secret);
    // Straight after the commit (Q2/Q3): a failed sign-in keeps it for the same passkey's next try, a committed one
    // never leaves it behind a record.
    writePairingCredential(null);
    return (await (deps.settle ?? settleLinkedPasskey)(account, secret, credentialTag)) ?? { finished: true };
  } finally {
    recipient.forget();
  }
}

/** Best-effort past the sign-in: the device already works without any of these. */
async function settleLinkedPasskey(account: LinkingPasskey, secret: LinkSecret, credentialTag: string): Promise<void> {
  await pinPasskeyCredential(passkeyHandleOnThisOrigin(account.credentialId, account.provider, account.address));
  // Its own envelope, so it signs in wherever its manager syncs. Awaited (Fable
  // consult 7); if it fails, the back-fill retries it with the next session.
  try {
    const { writePortabilityEnvelope } = await import("./recovery-portability.js");
    await writePortabilityEnvelope({ portability: account.keys, preservedKernelAddress: secret.parent, identitySeed: secret.seed });
  } catch (e) {
    // Retried at the next sign-in (`_retryLinkedEnvelope`); until then this passkey
    // signs in on this device only.
    console.warn("[auth] linked passkey's envelope not written yet (retried at next sign-in):", e);
    try {
      globalThis.localStorage?.setItem(linkedEnvelopePendingKey(account.address), "1");
    } catch {
      /* without storage it waits for a session mint, where the back-fill also runs */
    }
  }
  try {
    const { makePasskeyRecord, writePasskeyRecord } = await import("./passkey-record.js");
    const id = credentialIdBytes(account.credentialId);
    await writePasskeyRecord(id, makePasskeyRecord("added", secret.parent, id));
  } catch (e) {
    console.warn("[auth] linked passkey's record not written (non-fatal):", e);
  }
  const { writePasskeyMeta } = await import("./passkey-meta.js");
  await writePasskeyMeta(secret.parent, credentialTag, {
    provider: account.provider ?? "unknown",
    addedAt: Date.now(),
    credentialId: account.credentialId,
  }).catch((e) => console.warn("[auth] linked passkey's label not kept (non-fatal):", e));
}

/**
 * A keyless passkey asks for the account's keys (#186): shows a code carrying its
 * member, and returns once another passkey has put it in the key ring. The caller then
 * takes the ring as at any unlock.
 */
export async function runGetKeys(
  opts: { onCode: (code: { typed: string; qr: string }) => void; signal?: AbortSignal },
  deps: { apiBase: string; member: KeysOffer["member"]; transport?: PairingTransport },
): Promise<void> {
  const ch = await import("./pairing-channel.js");
  const code = ch.newPairingCode();
  const channel = ch.pairingChannel(code);
  const transport = deps.transport ?? ch.httpPairingTransport(deps.apiBase);
  await transport.post(channel.id, "offer", await channel.seal("offer", { v: 1, kind: "keys", member: deps.member }));
  opts.onCode({ typed: ch.formatPairingCode(code), qr: ch.pairingQrPayload(code) });
  const box = await ch.waitForSlot(transport, channel.id, "answer", { signal: opts.signal });
  const answer = await channel.open("answer", box).catch(() => null);
  if (!isObject(answer) || answer.v !== 1 || answer.kind !== "keys") throw new Error(LINK_CODE_UNKNOWN);
}

/** The other side: `give` puts the member in the ring; then the answer says so. */
export async function runGiveKeys(
  code: Uint8Array,
  offer: KeysOffer,
  ctx: { apiBase: string; give: (member: KeysOffer["member"]) => Promise<void>; transport?: PairingTransport },
): Promise<void> {
  await ctx.give(offer.member);
  const ch = await import("./pairing-channel.js");
  const channel = ch.pairingChannel(code);
  try {
    await (ctx.transport ?? ch.httpPairingTransport(ctx.apiBase)).post(channel.id, "answer", await channel.seal("answer", { v: 1, kind: "keys" }));
  } catch {
    // The keys are in the ring either way: the other device takes them at its next sign-in.
    throw new Error("The keys are saved, but the other device didn't hear back. Close and reopen WoCo there.");
  }
}

// ---------------------------------------------------------------------------
// The main device
// ---------------------------------------------------------------------------

/** The offer behind a scanned or typed code, for the person to confirm. Reads only. */
export async function readPairingOffer(
  input: string,
  deps: { apiBase: string; transport?: PairingTransport },
): Promise<{ code: Uint8Array; offer: PairingOffer }> {
  const ch = await import("./pairing-channel.js");
  const code = ch.parsePairingCode(input);
  if (!code) throw new Error(LINK_CODE_UNREADABLE);
  const channel = ch.pairingChannel(code);
  const box = await (deps.transport ?? ch.httpPairingTransport(deps.apiBase)).read(channel.id, "offer");
  if (box === null || box === "gone") throw new ch.PairingExpiredError();
  const offer = parsePairingOffer(await channel.open("offer", box).catch(() => null));
  if (!offer) throw new Error(LINK_CODE_UNKNOWN);
  return { code, offer };
}

export interface ApproveDeviceLinkContext {
  apiBase: string;
  parent: string;
  /** This passkey's own address: a code from this device is refused. */
  self: string;
  seed: string;
  /** The account's later secrets (#186), read as the answer is sealed - after the grant. */
  chain?: () => import("./account-chain.js").AccountChain | null;
  /**
   * Owner-signed grant for the new passkey, registered with the server, and the passkey on the account. Under Safe
   * it says the block the key is listed at, which the answer carries (Fable 5b4b-2 Q1 rule 1).
   */
  grant: (grantee: string, credentialTag: string) => Promise<{ listedAt?: number } | void>;
  /**
   * Take that grant back when the answer certainly never reached the other device. The warning waits for it to
   * settle; a cleanup that must not hold the warning starts its work and returns (Safe, Fable X1).
   */
  revoke: (grantee: string) => Promise<unknown>;
  transport?: PairingTransport;
}

/**
 * Answers this tab posted, per account and code (channel id): each one that landed, or may have (its reply was lost).
 * A later "already answered" on that code is not "someone else" by itself: the answer there may be this tab's own,
 * opened by the other device, which is then linked and holds the account's secrets. A revoke would then be wrong: on
 * the Kernel a needless rotation that signs that device out; under Safe a passkey that held the secrets taken off with
 * no new keys (Fable 5b4b-2 PR 3a sign-off, section 7). The mailbox keeps the first answer readable for the pairing's
 * life, so it is read back and compared: ours = delivered, the same as a POST that was answered; another = someone
 * else, as before; unread = no revoke, warned. Per account: an answer sealed for another account in this tab (signed
 * out and in again) is someone else's to this one - the other device is on that account. Per tab, which is where the
 * person taps Approve again.
 */
const sentAnswers = new Map<string, string[]>();

/** Grant first, so the new device's sign-in finds it; then the sealed answer. */
export async function runApproveDeviceLink(
  code: Uint8Array,
  offer: LinkOffer,
  ctx: ApproveDeviceLinkContext,
): Promise<void> {
  if (offer.grantee === ctx.self.toLowerCase() || offer.grantee === ctx.parent.toLowerCase()) {
    throw new Error("That code is from this device. Scan the one on the other device.");
  }
  const granted = await ctx.grant(offer.grantee, offer.credentialTag);
  const listedAt = granted ? granted.listedAt : undefined;
  const ch = await import("./pairing-channel.js");
  const channel = ch.pairingChannel(code);
  const sealed = await ch.sealLinkSecret(
    offer.recipientPk,
    { parent: ctx.parent, seed: ctx.seed, chain: ctx.chain?.() ?? null, ...(listedAt !== undefined ? { listedAt } : {}) },
    { id: channel.id, grantee: offer.grantee },
  );
  const transport = ctx.transport ?? ch.httpPairingTransport(ctx.apiBase);
  const box = await channel.seal("answer", { v: 1, kind: "link", sealed });
  const sent = `${ctx.parent.toLowerCase()}:${channel.id}`;
  const ours = sentAnswers.get(sent);
  try {
    await transport.post(channel.id, "answer", box);
  } catch (e) {
    const answered = e instanceof ch.PairingAnsweredError;
    const expired = e instanceof ch.PairingExpiredError;
    if (ours && expired) {
      // Gone, so nothing to read back: an earlier answer from here may have linked it. Nothing is taken back.
      throw new Error(LINK_EXPIRED_MAYBE_LINKED);
    }
    if (ours && answered) {
      // "gone" is a read's word for a pairing that is over, and a string as a box is: unread, never "another answer".
      const got = await transport.read(channel.id, "answer").catch(() => null);
      const there = got === "gone" ? null : got;
      if (there === null) throw new Error(LINK_ANSWERED_UNCHECKED);
      // Ours is the answer on the code: delivered, as after a POST that was answered.
      if (ours.includes(there)) return;
      // Another answer than any sent from here: someone else's, as below.
    }
    if (answered || expired) {
      // Certainly not delivered: a grant for a passkey that will never sign in is a
      // slot taken and a row that lies. Best effort - it can be removed by hand.
      // Answered first by someone else: the new device may be on their account now,
      // whatever it shows (Fable design consult 2026-10-20).
      await ctx.revoke(offer.grantee).catch(() => {});
      throw new Error(
        answered
          ? LINK_ANSWERED_ELSEWHERE
          : "The other device's code expired before it could finish. Nothing was linked - start again there.",
      );
    }
    // Maybe delivered: the other device may be signing in now.
    sentAnswers.set(sent, [...(ours ?? []), box]);
    throw new Error(LINK_MAYBE_DELIVERED);
  }
  // Delivered: the same code entered again reads this answer back as ours, never as someone else's.
  sentAnswers.set(sent, [...(ours ?? []), box]);
}
