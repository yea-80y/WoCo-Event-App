/**
 * Which of an account's keys are recovery codes (two doors PR 3): the client's reads and the one write of the
 * door-kind record. The format and its frozen read rule are in `@woco/shared/keyring/door-kind`.
 *
 * EVERY READ IS THOROUGH: our gateway's "no such chunk" is not proof for a chunk stamped on Etherna, so a lenient
 * absent would call a code "not a code". A read that fails or takes too long is "unread", which no rule treats as
 * either answer (`removalLeaves`, `doorsDurable`).
 *
 * Loads no auth: the store and the screens pass in what posts.
 */
import {
  doorKindOf,
  doorKindRecordBytes,
  doorKindSocIdentifier,
} from "@woco/shared/keyring/door-kind";
import type { RemovalRead } from "@woco/shared/keyring/doors";
import type { SocReadOutcome } from "@woco/shared";
import { probeSoc } from "../swarm/probe-soc.js";
import { signSoc, type SignedSocBody } from "../swarm/soc-sign.js";
import { FEED_ROUTES } from "../swarm/gateways.js";

export type DoorKind = "code" | "not-code" | "unread";

/** The longest one key's read may take: a removal waits for it, and a stolen passkey must go even while Swarm is slow. */
export const DOOR_KIND_READ_MS = 8_000;
/** How long a "not a code" is kept for the screens. Never for a removal: a record can be written later. */
export const NOT_CODE_KEPT_MS = 10 * 60_000;

export interface DoorKindIo {
  probe(owner: string): Promise<SocReadOutcome>;
  now(): number;
  timeoutMs: number;
}

const liveIo: DoorKindIo = {
  // The recovery family's store: the record goes where the code's own envelope goes, and the passkey record already does.
  probe: (owner) => probeSoc(owner, doorKindSocIdentifier(), { thorough: true, gatewayUrl: FEED_ROUTES.recoveryPortability.gatewayUrl }),
  now: () => Date.now(),
  timeoutMs: DOOR_KIND_READ_MS,
};

const lower = (a: string) => a.toLowerCase();

// Per account and key, for this tab. "code" is for good: version 0 is the only version, and it is never rewritten.
const kept = new Map<string, { kind: "code" | "not-code"; at: number }>();
const idOf = (account: string, key: string) => `${lower(account)}:${lower(key)}`;

/** What this tab already knows about a key, without a read. */
export function knownDoorKind(account: string, key: string): DoorKind {
  return kept.get(idOf(account, key))?.kind ?? "unread";
}

/** One key's kind. `fresh`: a kept "not a code" is read again. Never throws for a failed read. */
export async function readDoorKind(account: string, key: string, opts: { fresh?: boolean } = {}, io: DoorKindIo = liveIo): Promise<DoorKind> {
  const id = idOf(account, key);
  const held = kept.get(id);
  if (held?.kind === "code") return "code";
  if (held && !opts.fresh && io.now() - held.at < NOT_CODE_KEPT_MS) return held.kind;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let read: SocReadOutcome;
  try {
    read = await Promise.race([
      io.probe(lower(key)),
      new Promise<SocReadOutcome>((r) => (timer = setTimeout(() => r({ status: "unavailable", reason: "timed out" }), io.timeoutMs))),
    ]);
  } catch (e) {
    read = { status: "unavailable", reason: String(e) };
  } finally {
    clearTimeout(timer);
  }
  if (read.status === "unavailable") {
    console.warn(`[auth] could not read what kind of way in ${key} is: ${read.reason ?? "no answer"}`);
    return "unread";
  }
  const kind = read.status === "found" ? doorKindOf(read.bytes, account) : "not-code";
  kept.set(id, { kind, at: io.now() });
  return kind;
}

/** Several keys at once, by lowercase address. */
export async function readDoorKinds(
  account: string,
  keys: readonly string[],
  opts: { fresh?: boolean } = {},
  io: DoorKindIo = liveIo,
): Promise<Record<string, DoorKind>> {
  const all = [...new Set(keys.map(lower))];
  return Object.fromEntries(await Promise.all(all.map(async (k) => [k, await readDoorKind(account, k, opts, io)] as const)));
}

/**
 * The kinds `removalLeaves` needs for this removal, and no more: a thorough read of a key that has no record takes a
 * second or two, and a stolen passkey's removal should wait for one, not for every passkey on the account. A key left
 * out is "unread" there, which changes no answer this function leaves out (`door-kinds.test.ts` checks both ways of
 * reading against each other).
 */
export async function kindsForRemoval(
  read: RemovalRead,
  going: readonly string[],
  self: string,
  kindsOf: (keys: readonly string[]) => Promise<Record<string, DoorKind>>,
): Promise<Record<string, DoorKind>> {
  const me = lower(self);
  const creator = read.creator ? lower(read.creator) : null;
  const entries = new Set((read.ringEntries ?? []).map(lower));
  const goingSet = new Set(going.map(lower));
  // These two are never codes.
  const others = read.owners.map(lower).filter((o) => o !== me && o !== creator);
  // Only a key that opens the account counts - except where this sign-in, going, opens nothing itself: then any passkey
  // that stays will do.
  const asked = others.filter((o) => entries.has(o));
  const opensMe = entries.has(me) || (read.ringGen === 0 && me === creator);
  if (goingSet.has(me)) return kindsOf(opensMe ? asked : others);
  const leaving = await kindsOf(asked.filter((o) => goingSet.has(o)));
  if (!Object.values(leaving).includes("code")) return leaving;
  return { ...leaving, ...(await kindsOf(asked.filter((o) => !goingSet.has(o)))) };
}

/**
 * Write the record that says `ownerKey`'s door is a recovery code of `account`. Only once the chain lists the key: the
 * record is the one thing that names a code before anyone types it. The exact bytes, signed here: this is the only
 * thing a code's owner key ever signs on Swarm.
 */
export async function writeDoorKind(args: {
  ownerKey: Uint8Array;
  account: string;
  post: (body: SignedSocBody & { gatewayUrl?: string }) => Promise<unknown>;
}): Promise<void> {
  let hex = "0x";
  for (const b of args.ownerKey) hex += b.toString(16).padStart(2, "0");
  const signed = signSoc({ signerPrivKey: hex, identifier: doorKindSocIdentifier(), payload: doorKindRecordBytes(args.account) });
  await args.post({ ...signed, gatewayUrl: FEED_ROUTES.recoveryPortability.gatewayUrl });
}
