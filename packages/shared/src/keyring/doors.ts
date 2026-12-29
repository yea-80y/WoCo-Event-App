/**
 * Is every way into this account a door that holds the account's keys (5b4b-3, Fable design consult 12-08 Q3)?
 *
 * A DOOR is an owner key on the account plus a box key the key ring seals the current account secret to. A passkey
 * is one. An email key is an owner with no box key: it opens generation 0 only, through the identity seed its own
 * signature derives, and it can never hold a later generation. So an account is SEALED when the owners the chain
 * lists and the entries of the ring the chain names are the SAME set - or, with no ring at all, when the one owner is
 * the login itself and the seed it uses is that login's own (a passkey on the account it created).
 *
 * What it protects: attendee details an organiser receives, and receipts an account saves, are sealed to keys
 * derived from the current account secret. While an owner without a box key is listed, that secret is reachable
 * through that owner, so nothing confidential may be sealed under it. And while the ring holds an entry for a key
 * that is no longer an owner (a passkey taken off by a plain removal, its keys not moved yet: "owed", 5b4b-3 PR 3
 * Q3), that key still opens the secret, so nothing may be sealed under it either - until another passkey finishes
 * the removal. The check reads the account (public data on the chain and in the ring); it never asks how the person
 * signed in (owner rule (a), 12-07), and it treats owners as plain addresses, whatever their key type (rule (b)).
 *
 * It fails closed by itself: an owner added without a ring entry, or an owner removed without a rotation, turns it
 * off at the next read. It rests on one honest-client rule (Fable Q1 rule 3): an owner with no box key never leaves
 * without a rotation. A hand-built client that removes an email key at generation 0 without one would read as sealed
 * - harm only to its own account.
 *
 * Whether THIS device's keys are the current generation is a separate check (the key verdict), which every seal
 * already waits for.
 *
 * Pure; no imports, so the eager shell and the server can both run it.
 */

export interface DoorsRead {
  /**
   * The owners the chain lists, any case. For an account with no code yet, the key that created it (the only key
   * its counterfactual address admits) - the caller's to supply; an empty list is never sealed.
   */
  owners: readonly string[];
  /** The co-owners with an entry in the ring the chain names (its `statement.coOwner`s); null when it names none. */
  ringEntries: readonly string[] | null;
}

export interface DoorsSelf {
  /** This login's owner key. */
  key: string;
  /**
   * The seed this login uses is its own: a door with a box key, on the account its key created. Needed only with no
   * ring, where nothing else says the secret was never another owner's.
   */
  ownSeed: boolean;
}

const lower = (a: string) => a.toLowerCase();

export function doorsSealed(read: DoorsRead, self: DoorsSelf): boolean {
  const owners = read.owners.map(lower);
  const key = lower(self.key);
  if (owners.length === 0 || !owners.includes(key)) return false;
  if (read.ringEntries === null) return owners.length === 1 && self.ownSeed;
  const entries = new Set(read.ringEntries.map(lower));
  const listed = new Set(owners);
  return owners.every((o) => entries.has(o)) && [...entries].every((e) => listed.has(e));
}

/**
 * Why the doors are not sealed, for WORDS only (Fable PR 3 consult rule 3.2): never read by a gate, which asks
 * {@link doorsSealed}. `missing`: owners with no entry (a passkey that never took the keys, an email sign-in still
 * on). `owed`: entries for keys that are no longer owners - a removal another passkey must finish ("Finish
 * removing"). Words pick `owed` first: it has an action.
 */
export function doorsReason(read: DoorsRead, self: DoorsSelf): { missing: string[]; owed: string[] } {
  const owners = [...new Set(read.owners.map(lower))];
  if (read.ringEntries === null) {
    if (doorsSealed(read, self)) return { missing: [], owed: [] };
    const key = lower(self.key);
    return { missing: owners.filter((o) => !(o === key && self.ownSeed)), owed: [] };
  }
  const entries = [...new Set(read.ringEntries.map(lower))];
  const listed = new Set(owners);
  const held = new Set(entries);
  return { missing: owners.filter((o) => !held.has(o)), owed: entries.filter((e) => !listed.has(e)) };
}

/** What a removal is checked against: one fresh read of the account. */
export interface RemovalRead extends DoorsRead {
  /** The generation of the ring the chain names; 0 when it names none. */
  ringGen: number;
  /** The listed key the account was made from (its counterfactual address is the account), any case; null if none. */
  creator: string | null;
}

/** What each listed owner's door-kind record says (`door-kind.ts`). */
export interface DoorKinds {
  /**
   * Per listed owner, any case: "code" when its door-kind record reads code for this account; "not-code" when a
   * THOROUGH read found none or another; "unread" when the read could not finish. A lenient "absent" is "unread":
   * our gateway's "absent" is not proof. An owner missing from the map counts as "unread".
   */
  kinds: Readonly<Record<string, "code" | "not-code" | "unread">>;
}

/**
 * What a removal may leave (Fable PR 3 consult, Guard G; the two-doors rule since the recovery code, two doors PR 3).
 * An OPENER is a listed key that can open the account's current secret: one with an entry in the ring the chain names,
 * or - at generation 0 - the key that created the account, whose own seed IS that generation's secret.
 * - "refused": this sign-in removes ITSELF and nothing it could sign in with would open the data: no other opener, or
 *   only recovery codes. A code is no sign-in, so the person would be left with a recovery to run, not an account.
 *   Never bypassed, and refused before any op.
 * - "unread": this sign-in removes itself and whether another PASSKEY opener stays could not be read. Asked again.
 * - "last-code": the removal takes the account's last recovery code that opens it, whoever asks: a code goes by being
 *   replaced (add the new one, then remove this one - "ok", as another code stays). The one other way out is a code
 *   the person says they never added ("No - remove it"): a thief's code must go, and a caller says so.
 * - "last-opener": the removal takes the last opener, and it is not this sign-in (a stolen phone, removed from an
 *   email sign-in): allowed, with a plain warning - getting a thief out comes before the data.
 * - "ok": an opener stays.
 *
 * An unread kind never stops the removal of ANOTHER key: a stolen passkey must go even while Swarm cannot say what
 * every key is. No login kind is asked (rule (a)): a code is known by its record, and the key that created the account
 * and this sign-in's own key are never codes (a code never makes an account and is never a sign-in).
 */
export type RemovalVerdict = "ok" | "last-opener" | "last-code" | "refused" | "unread";

export function removalLeaves(read: RemovalRead & DoorKinds, going: readonly string[], self: string): RemovalVerdict {
  const owners = read.owners.map(lower);
  const entries = new Set((read.ringEntries ?? []).map(lower));
  const creator = read.creator ? lower(read.creator) : null;
  const me = lower(self);
  const goingSet = new Set(going.map(lower));
  const kinds = kindsOf(read);
  const kindOf = (o: string) => (o === me || o === creator ? "not-code" : (kinds.get(o) ?? "unread"));
  const opens = (o: string) => entries.has(o) || (read.ringGen === 0 && o === creator);
  // A sign-in that never took the keys leaves only codes behind just as badly (Fable two doors PR 3, recommended 3).
  if (goingSet.has(me) && !opens(me)) {
    const left = owners.filter((o) => !goingSet.has(o)).map(kindOf);
    if (!left.includes("not-code")) return left.includes("unread") ? "unread" : "refused";
  }
  // A removal that takes no opener loses nothing, even where none is listed (Fable PR 3a sign-off S4).
  if (!owners.some((o) => opens(o) && goingSet.has(o))) return "ok";
  const openersLeft = owners.filter((o) => opens(o) && !goingSet.has(o));
  if (goingSet.has(me)) {
    const left = openersLeft.map(kindOf);
    if (!left.includes("not-code")) return left.includes("unread") ? "unread" : "refused";
  }
  const isCode = (o: string) => kindOf(o) === "code";
  if (owners.some((o) => opens(o) && goingSet.has(o) && isCode(o)) && !openersLeft.some(isCode)) return "last-code";
  return openersLeft.length > 0 ? "ok" : "last-opener";
}

function kindsOf(read: DoorKinds): Map<string, "code" | "not-code" | "unread"> {
  return new Map(Object.entries(read.kinds).map(([k, v]) => [lower(k), v] as const));
}

/** What {@link doorsDurable} reads: one FRESH read of the account (a lagging read can show a ring from before a code
 *  was replaced), plus what each listed owner's door-kind record says. */
export type DurableRead = RemovalRead & DoorKinds;

/** Whose rule: an organiser's account holds other people's data and needs the code; an attendee's may also count
 *  an email sign-in that still opens the account. */
export type DurableRole = "organiser" | "attendee";

/** "unread" is never yes and never a refusal on screen: it says "couldn't check". */
export type DurableVerdict = "yes" | "no" | "unread";

/**
 * Does this account have a second way in that does not fail with its passkey (two doors, Fable 12-12 Q4, 12-28 Q3,
 * plan check 12-29 Q2 + Q6)? Pure, like the rest of this file: it reads the account, never the login kind.
 *
 * - A recovery code counts when its owner is listed AND has an entry in the ring the chain names now AND its record
 *   reads "code". A record without a ring entry is "no"; an entry without a record is "no" (typing the code heals it).
 * - Organiser: only that.
 * - Attendee: that, OR an email sign-in that still opens the account beside a passkey: the key the account was made
 *   from is listed with no ring entry, the ring is at generation 0 (so the email key's own seed IS the current secret)
 *   and another listed owner has an entry. Past generation 0 the email key opens nothing, so it is not a way in.
 *   (A passkey pair from different managers on different kinds of device joins here with the sealed source record.)
 * - "unread" when no read could be made, or no code was found while some candidate's record could not be read.
 * - An email-only account reads "no", but it is not asked for a code (plan check Q6): a caller never turns that
 *   "no" into "make a code".
 *
 * What it cannot see, by design: whether the code's sealed box actually opens (only the code opens it - the same is
 * true of every added passkey), or whether Swarm keeps the ring for good. The yearly "enter your code" check is a
 * dry-run recovery for that reason.
 */
export function doorsDurable(read: DurableRead | null, role: DurableRole): DurableVerdict {
  if (read === null) return "unread";
  const owners = [...new Set(read.owners.map(lower))];
  const entries = new Set((read.ringEntries ?? []).map(lower));
  const kinds = kindsOf(read);
  const withEntry = owners.filter((o) => entries.has(o));
  if (withEntry.some((o) => kinds.get(o) === "code")) return "yes";
  if (role === "attendee" && read.ringGen === 0 && read.creator !== null) {
    const creator = lower(read.creator);
    if (owners.includes(creator) && !entries.has(creator) && withEntry.length > 0) return "yes";
  }
  if (withEntry.some((o) => (kinds.get(o) ?? "unread") === "unread")) return "unread";
  return "no";
}
