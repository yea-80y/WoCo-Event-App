/**
 * What kind of door an owner key is (two doors, Fable 12-12 Q2 step 5 + plan check 12-29 Q1): one small record per
 * recovery-code door, so any device can tell a code from a passkey by reading the account, never by asking how
 * someone signed in.
 *
 *   owner      = the door's own owner key (only the code's holder can have written it)
 *   topic      = DOOR_KIND_TOPIC, VERSION 0 ONLY
 *   payload    = the UTF-8 bytes of {"parent":"0x<account, lowercase>","kind":"code"} - compact, this key order
 *
 * It carries nothing that changes: no time, no chain id, no format field. Anyone who types the code later can write
 * it again byte for byte (a missing record is healed by typing the code), and a chunk at the same address with other
 * bytes would be a second, different record. No chain id because the record says what a KEY is, and the same account
 * address exists on every chain.
 *
 * READ RULE (frozen): version 0 only; the chunk's owner must be the door's owner address (the caller reads it at that
 * owner); exactly the two fields; `kind` "code"; `parent` equal to the account being read. Anything else - other
 * fields, another kind, another account, unparseable - is "not a code". A read that could not finish is the caller's
 * "unread", never "not a code": our gateway's "absent" is not proof (`doorsDurable`).
 *
 * The record grants nothing. The code's owner key signs nothing else on Swarm: a second chunk type under an owner key
 * needs the plan check's signatures pass again (a chunk signature and a Safe operation hash would have to collide).
 *
 * EVERY CONSTANT HERE IS FROZEN.
 */

import { contentFeedSocIdentifier, versionedSocIdentifier } from "../swarm/soc.js";

/** Content-feed topic of a door's kind record. FROZEN. */
export const DOOR_KIND_TOPIC = "woco/door-kind/v1";

/** The one kind a record names in this version. */
export const DOOR_KIND_CODE = "code" as const;

export interface DoorKindRecord {
  parent: string;
  kind: typeof DOOR_KIND_CODE;
}

/** What one door's record says, from the caller's read: "unread" when the read could not finish. */
export type DoorKindRead = "code" | "not-code" | "unread";

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

function account(parent: string): string {
  const p = parent.toLowerCase();
  if (!ADDRESS_RE.test(p)) throw new Error("door kind: parent must be a 20-byte address");
  return p;
}

/** The record a code's door writes for `parent`. Keys in the frozen order. */
export function doorKindRecord(parent: string): DoorKindRecord {
  return { parent: account(parent), kind: DOOR_KIND_CODE };
}

/** The record's exact payload bytes - what `JSON.stringify` of {@link doorKindRecord} gives. */
export function doorKindRecordBytes(parent: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(doorKindRecord(parent)));
}

/** The chunk identifier of version 0 of the record (the same for every door; the owner makes the address). */
export function doorKindSocIdentifier(): Uint8Array {
  return versionedSocIdentifier(contentFeedSocIdentifier(DOOR_KIND_TOPIC), 0);
}

/**
 * What a record read at a door's owner says about the door, for the account `parent`. Untrusted input: exact fields,
 * exact values, else "not-code".
 */
export function doorKindOf(x: unknown, parent: string): "code" | "not-code" {
  // An array fails the exact-fields check below (its keys are indices).
  if (typeof x !== "object" || x === null) return "not-code";
  const o = x as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "kind,parent") return "not-code";
  if (o.kind !== DOOR_KIND_CODE) return "not-code";
  // Exact equality with the lowercase account: a record in any other case is not canonical, so not a code.
  return o.parent === account(parent) ? "code" : "not-code";
}
