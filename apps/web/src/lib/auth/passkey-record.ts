/**
 * Passkey records (#746) - the format and the reasons live in `@woco/shared`
 * auth/passkey-record.ts. This module reads them on a cold sign-in and writes one
 * when an account is created.
 *
 * WHEN A RECORD IS WRITTEN: once, at account creation - the one moment the account
 * is known for certain, because whatever the creation ceremony answered IS the
 * account, even by QR code. A sign-in never writes one: a passkey answering by QR
 * code may carry a different PRF output than the account was made with, and a
 * record written then would pin the passkey to the wrong account.
 *
 * WHAT A READ DECIDES depends on how the passkey answered:
 * - on this device ("platform", or the browser did not say): only to REFUSE. Absent,
 *   unreadable, or a read that throws proceeds exactly as before this guard existed,
 *   so an outage never locks anyone out;
 * - from another device ("cross-platform": a phone by QR code, or a security key):
 *   the sign-in commits only on a POSITIVE match. A QR-code answer can carry the
 *   wrong PRF output, which is a different, empty account, and the record is the
 *   one thing that can tell. Absent or unreadable refuses - unless this device made
 *   the account and still holds its unwritten record (the pending slot), which says
 *   the same thing as the record would.
 */

import {
  parsePasskeyRecord,
  passkeyRecordCommit,
  passkeyRecordFormat,
  passkeyRecordOwnerKey,
  type PasskeyRecord,
  type PasskeyRecordFormat,
  type PasskeyRecordKind,
} from "@woco/shared/auth/passkey-record";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";
import type { ContentFeedResult } from "../swarm/content-feed.js";
import type { PasskeyAttachment } from "./passkey-account.js";

/**
 * The format this build reads and writes: its account stack's (5b3). A Kernel build reads v1 only and
 * a Safe build v2 only - never both, so a Kernel account's record can never confirm a Safe sign-in.
 * Every function below takes the format as a parameter (default: this one) so both are testable.
 */
export const PASSKEY_RECORD_FORMAT: PasskeyRecordFormat = passkeyRecordFormat(ACCOUNT_STACK);

/** Where a credential's record of `format` lives: the chunk owner and topic. */
export function passkeyRecordAddress(
  credentialId: Uint8Array,
  format: PasskeyRecordFormat = PASSKEY_RECORD_FORMAT,
): { owner: string; topic: string } {
  return { owner: passkeyRecordOwnerKey(credentialId, format).address, topic: format.topic };
}

/** One record of `format`: `kind` is "main" for a passkey made with its account, "added" for one carried to it. */
export function makePasskeyRecord(
  kind: Exclude<PasskeyRecordKind, "backup">,
  parent: string,
  credentialId: Uint8Array,
  format: PasskeyRecordFormat = PASSKEY_RECORD_FORMAT,
): PasskeyRecord {
  return { v: format.version, kind, commit: passkeyRecordCommit(parent, credentialId, format) };
}

export type PasskeyRecordVerdict = "proceed" | "mismatch" | "backup";

/** What a record read says about one (credential, account) pair. */
export type PasskeyRecordReading = "match" | "mismatch" | "backup" | "absent" | "unreadable" | "unknown-format";

/** What a sign-in does next: commit, or which refusal to show. */
export type SignInRecordOutcome = "proceed" | "mismatch" | "backup" | "other-device" | "unreadable";

/** A just-created account's record, still waiting on this device to be written. */
export interface PendingPasskeyRecord {
  credentialId: string;
  parent: string;
}

/** The passkey's record names a different account than this sign-in derived. */
export class PasskeyRecordMismatchError extends Error {
  constructor() {
    super("This passkey didn't open your account on this device. Sign in on the device where you usually use it.");
    this.name = "PasskeyRecordMismatchError";
  }
}

/** We could not read the record of a passkey that answered from another device. */
export class PasskeyRecordUnreadableError extends Error {
  constructor() {
    super("Couldn't check that passkey just now - try again in a moment.");
    this.name = "PasskeyRecordUnreadableError";
  }
}

/** Decode a base64url credential id. */
export function credentialIdBytes(credentialId: string): Uint8Array {
  const padded = credentialId.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Classify a record read for one (credential, account) pair. Pure. */
export function classifyPasskeyRecord(
  read: ContentFeedResult<unknown>,
  credentialId: Uint8Array,
  parent: string,
  format: PasskeyRecordFormat = PASSKEY_RECORD_FORMAT,
): PasskeyRecordReading {
  if (read.status === "absent") return "absent";
  if (read.status !== "found") return "unreadable";
  const record = parsePasskeyRecord(read.value, format);
  if (!record) return "unknown-format";
  if (record.kind === "backup") return "backup";
  return record.commit === passkeyRecordCommit(parent, credentialId, format) ? "match" : "mismatch";
}

/**
 * The lenient rule. Pure. Refuses on a record that names a different account or
 * marks a backup; everything else - no record, an unreadable one, a format this
 * build does not know - proceeds as before.
 */
export function passkeyRecordVerdict(
  read: ContentFeedResult<unknown>,
  credentialId: Uint8Array,
  parent: string,
  format: PasskeyRecordFormat = PASSKEY_RECORD_FORMAT,
): PasskeyRecordVerdict {
  const reading = classifyPasskeyRecord(read, credentialId, parent, format);
  return reading === "backup" || reading === "mismatch" ? reading : "proceed";
}

/** The pending slot's text as a record to write, or null when it is not one. */
export function parsePendingPasskeyRecord(raw: string | null | undefined): PendingPasskeyRecord | null {
  if (!raw) return null;
  try {
    const pending = JSON.parse(raw) as { credentialId?: unknown; parent?: unknown } | null;
    return pending && typeof pending.credentialId === "string" && typeof pending.parent === "string"
      ? { credentialId: pending.credentialId, parent: pending.parent }
      : null;
  } catch {
    return null;
  }
}

/** Whether this device's pending slot names exactly this credential and account. */
export function pendingRecordMatches(
  pending: PendingPasskeyRecord | null | undefined,
  credentialId: string,
  parent: string,
): boolean {
  return !!pending && pending.credentialId === credentialId && pending.parent.toLowerCase() === parent.toLowerCase();
}

/**
 * What a sign-in does with a reading. Pure. A backup is refused however it answered.
 * From another device, only a match - or this device's own pending record for the
 * same pair - commits; a record that exists and names another account wins over the
 * pending slot. A future record format refuses too: an older build cannot confirm it.
 */
export function signInRecordOutcome(
  reading: PasskeyRecordReading,
  attachment: PasskeyAttachment,
  pendingMatches: boolean,
): SignInRecordOutcome {
  if (reading === "backup") return "backup";
  if (reading === "match") return "proceed";
  if (attachment !== "cross-platform") return reading === "mismatch" ? "mismatch" : "proceed";
  if (reading === "mismatch") return "other-device";
  if (pendingMatches) return "proceed";
  return reading === "unreadable" ? "unreadable" : "other-device";
}

export interface PasskeyRecordReadOptions {
  thorough?: boolean;
  format?: PasskeyRecordFormat;
}

export interface PasskeyRecordDeps {
  read: (credentialId: Uint8Array, opts?: PasskeyRecordReadOptions) => Promise<ContentFeedResult<unknown>>;
  write: (credentialId: Uint8Array, record: PasskeyRecord, format: PasskeyRecordFormat) => Promise<void>;
}

async function routeFor() {
  const { FEED_ROUTES } = await import("../swarm/gateways.js");
  // The recovery family's store: the record is the same kind of credential-scoped
  // account fact as the portability envelope, and reusing the route keeps the
  // server's family table unchanged.
  return FEED_ROUTES.recoveryPortability;
}

/**
 * Version 0 of a credential's record, the only version anyone reads. `thorough` only
 * where an absent REFUSES (a passkey from another device): our gateway's 404 or gate
 * 403 is not proof for a record stamped on Etherna. Elsewhere a false absent only
 * misses a refusal, and thorough would add a server round trip to every cold sign-in
 * on a passkey that has no record.
 */
export async function readPasskeyRecord(
  credentialId: Uint8Array,
  opts: PasskeyRecordReadOptions = {},
): Promise<ContentFeedResult<unknown>> {
  const format = opts.format ?? PASSKEY_RECORD_FORMAT;
  const { owner, topic } = passkeyRecordAddress(credentialId, format);
  const { readContentFeedAtVersion } = await import("../swarm/content-feed.js");
  return readContentFeedAtVersion(owner, topic, 0, {
    route: await routeFor(),
    thorough: opts.thorough === true,
  });
}

/**
 * Write version 0. If it already exists the chunk is a silent no-op: first write wins. A record is
 * written only at its own format's address: one of another format is refused, never stored there.
 */
export async function writePasskeyRecord(
  credentialId: Uint8Array,
  record: PasskeyRecord,
  format: PasskeyRecordFormat = PASSKEY_RECORD_FORMAT,
): Promise<void> {
  if (record.v !== format.version) throw new Error("passkey record: a record of another format");
  const { privKey } = passkeyRecordOwnerKey(credentialId, format);
  const { writeContentFeed } = await import("../swarm/content-feed.js");
  await writeContentFeed({
    signerPrivKey: privKey,
    topic: format.topic,
    data: record,
    route: await routeFor(),
    knownVersion: 0,
  });
}

const DEFAULT_DEPS: PasskeyRecordDeps = { read: readPasskeyRecord, write: writePasskeyRecord };

/**
 * The cold sign-in check. Throws the refusal the login modal shows; returns
 * otherwise. `attachment` is required so a call site cannot drop it into the
 * lenient rule by omission; `pending` is this device's unwritten record, if any.
 */
export async function guardPasskeyRecord(
  credentialId: string,
  parent: string,
  attachment: PasskeyAttachment,
  deps: { read?: PasskeyRecordDeps["read"]; pending?: PendingPasskeyRecord | null; format?: PasskeyRecordFormat } = {},
): Promise<void> {
  const strict = attachment === "cross-platform";
  const id = credentialIdBytes(credentialId);
  const read = deps.read ?? DEFAULT_DEPS.read;
  const format = deps.format ?? PASSKEY_RECORD_FORMAT;
  let result: ContentFeedResult<unknown>;
  try {
    result = strict ? await read(id, { thorough: true, format }) : await read(id, { format });
  } catch (e) {
    // A network exception from the reader is an unreadable record, not an absent one.
    console.warn("[auth] passkey record read failed:", e);
    result = { status: "unavailable", reason: String(e) };
  }
  const outcome = signInRecordOutcome(
    classifyPasskeyRecord(result, id, parent, format),
    attachment,
    pendingRecordMatches(deps.pending, credentialId, parent),
  );
  if (outcome === "proceed") return;
  if (outcome === "mismatch") throw new PasskeyRecordMismatchError();
  if (outcome === "unreadable") throw new PasskeyRecordUnreadableError();
  const { PasskeyIsBackupError, PasskeyFromAnotherDeviceError } = await import("./passkey-account.js");
  throw outcome === "backup" ? new PasskeyIsBackupError() : new PasskeyFromAnotherDeviceError();
}

/**
 * Before a recovery code is made (two doors PR 3; plan check T5.1, T5.2): does the passkey making it certainly carry
 * its own record for THIS account? The record is what later tells a passkey that broke from one that opens another
 * account, and a code is made for the day that is asked. So the strict rule, not the sign-in's lenient one: a thorough
 * read; a record this build cannot read is a "conflict", not a "present"; and a record just written is read back, as a
 * different one already at that address silently wins over it.
 *
 * "conflict": stop, make nothing. "unavailable": nothing is known, try again later.
 */
export async function requirePasskeyRecord(
  args: { credentialId: string; parent: string; kind: "main" | "added" },
  deps: PasskeyRecordDeps = DEFAULT_DEPS,
  format: PasskeyRecordFormat = PASSKEY_RECORD_FORMAT,
): Promise<"written" | "present" | "conflict" | "unavailable"> {
  const id = credentialIdBytes(args.credentialId);
  const reading = async (): Promise<PasskeyRecordReading> => {
    try {
      return classifyPasskeyRecord(await deps.read(id, { format, thorough: true }), id, args.parent, format);
    } catch (e) {
      console.warn("[auth] passkey record read failed:", e);
      return "unreadable";
    }
  };
  const first = await reading();
  if (first === "match") return "present";
  if (first === "unreadable") return "unavailable";
  if (first !== "absent") return "conflict";
  try {
    await deps.write(id, makePasskeyRecord(args.kind, args.parent, id, format), format);
  } catch (e) {
    console.warn("[auth] passkey record not written:", e);
    return "unavailable";
  }
  const back = await reading();
  if (back === "match") return "written";
  return back === "absent" || back === "unreadable" ? "unavailable" : "conflict";
}

/**
 * Write a passkey's record unless one is already there: "main" at account creation, "added" for a
 * passkey carried to an existing account. `unavailable` means try again later; every other outcome
 * is final.
 */
export async function ensurePasskeyRecord(
  args: { credentialId: string; parent: string; kind?: "main" | "added" },
  deps: PasskeyRecordDeps = DEFAULT_DEPS,
  format: PasskeyRecordFormat = PASSKEY_RECORD_FORMAT,
): Promise<"written" | "present" | "conflict" | "unavailable"> {
  const id = credentialIdBytes(args.credentialId);
  const read = await deps.read(id, { format });
  if (read.status === "unavailable") return "unavailable";
  if (read.status === "found") {
    return passkeyRecordVerdict(read, id, args.parent, format) === "proceed" ? "present" : "conflict";
  }
  await deps.write(id, makePasskeyRecord(args.kind ?? "main", args.parent, id, format), format);
  return "written";
}
