/**
 * Is every way into this account a door that holds the account's keys (5b4b-3, Fable design consult 12-08 Q3)?
 *
 * A DOOR is an owner key on the account plus a box key the key ring seals the current account secret to. A passkey
 * is one. An email key is an owner with no box key: it opens generation 0 only, through the identity seed its own
 * signature derives, and it can never hold a later generation. So an account is SEALED when every owner the chain
 * lists has an entry in the ring the chain names - or, with no ring at all, when the one owner is the login itself
 * and the seed it uses is that login's own (a passkey on the account it created).
 *
 * What it protects: attendee details an organiser receives, and receipts an account saves, are sealed to keys
 * derived from the current account secret. While an owner without a box key is listed, that secret is reachable
 * through that owner, so nothing confidential may be sealed under it. The check reads the account (public data on
 * the chain and in the ring); it never asks how the person signed in (owner rule (a), 12-07), and it treats owners
 * as plain addresses, whatever their key type (rule (b)).
 *
 * It fails closed by itself: an owner added without a ring entry turns it off at the next read. It rests on one
 * honest-client rule (Fable Q1 rule 3): an owner with no box key never leaves without a rotation. A hand-built
 * client that removes an email key at generation 0 without one would read as sealed - harm only to its own account.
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
  return owners.every((o) => entries.has(o));
}
