/**
 * Putting passkeys into the account's key ring (#186). Lazy: loads the lattice code.
 *
 * A member is a passkey's box key (from its PRF output) with a statement signed by
 * that passkey's own key - so only the device holding a passkey can make its member,
 * and nobody can enrol a key in another passkey's name.
 */
import type { KeyRing, KeyRingMember } from "@woco/shared/keyring/ring";
import type { ApiResponse } from "@woco/shared";
import type { AccountChain } from "../auth/account-chain.js";

/** What this passkey brings to the ring: its owner key (keccak256(prf)), its box seed,
 *  and the seed-lock key a removal under way is kept under. */
export interface PasskeyKeys {
  address: string;
  privateKey: string;
  boxSeed: Uint8Array;
  seedKek: Uint8Array;
}

/** What makes a key a member of the ring: no seed lock, which a recovery code has none of (two doors PR 3). */
export type MemberKeys = Pick<PasskeyKeys, "address" | "privateKey" | "boxSeed">;

function bytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** A member as it travels between this account's devices (a keyless passkey's code). */
export interface WireMember {
  statement: unknown;
  boxKey: string;
}

export function memberToWire(m: KeyRingMember): WireMember {
  let hex = "";
  for (const b of m.boxPublicKey) hex += b.toString(16).padStart(2, "0");
  return { statement: m.statement, boxKey: hex };
}

/**
 * A member another device sent, or null: its statement must verify (signed by the
 * passkey it names, for `parent`) and its box key must be the one the statement names.
 * Self-authenticating, so it can come any way at all - only that passkey's PRF opens
 * what is sealed to its box key.
 */
export async function memberFromWire(x: unknown, parent: string): Promise<KeyRingMember | null> {
  const w = x as Partial<WireMember> | null;
  if (!w || typeof w !== "object" || typeof w.boxKey !== "string" || !/^[0-9a-f]{2432}$/.test(w.boxKey)) return null;
  const [{ verifyBoxKeyStatement }, { boxKeyRefOf }] = await Promise.all([
    import("@woco/shared/keyring/box-key"),
    import("@woco/shared/keyring/ring"),
  ]);
  const statement = verifyBoxKeyStatement(w.statement);
  if (!statement || statement.parent !== parent.toLowerCase()) return null;
  const boxPublicKey = bytes(w.boxKey);
  if (boxKeyRefOf(boxPublicKey) !== statement.boxKeyRef) return null;
  return { statement, boxPublicKey };
}

/** This key - a passkey's, or a recovery code's - as a ring member of `parent`. */
export async function memberOf(parent: string, key: MemberKeys): Promise<KeyRingMember> {
  const [{ passkeyBoxKeypairFromSeed }, { signBoxKeyStatement }, { boxKeyRefOf }] = await Promise.all([
    import("@woco/shared/keyring/account-secret"),
    import("@woco/shared/keyring/box-key"),
    import("@woco/shared/keyring/ring"),
  ]);
  const box = passkeyBoxKeypairFromSeed(key.boxSeed);
  box.secretKey.fill(0);
  const owner = bytes(key.privateKey);
  try {
    const statement = signBoxKeyStatement(
      {
        parent: parent.toLowerCase(),
        coOwner: key.address.toLowerCase(),
        boxKeyRef: boxKeyRefOf(box.publicKey),
        issuedAt: Math.floor(Date.now() / 1000),
      },
      owner,
    );
    return { statement, boxPublicKey: box.publicKey };
  } finally {
    owner.fill(0);
  }
}

/** S_0..S_{gen-1} for a ring at `gen`, from the seed and what this device holds (null = a hole). */
function priorSecrets(seed: string, chain: AccountChain | null, gen: number): (Uint8Array | null)[] {
  const out: (Uint8Array | null)[] = [bytes(seed)];
  for (let g = 1; g < gen; g++) {
    const s = chain?.secrets[g - 1] ?? "";
    out.push(s ? bytes(s) : null);
  }
  return out.slice(0, gen);
}

/**
 * A same-generation ring write would hold more entries than it may (`MAX_CO_OWNERS`; for a recovery
 * `MAX_RECOVERY_OWNERS`): the carried entries of passkeys taken off count too, and none is ever dropped to make room
 * (Fable PR 3 consult rule 2.2). Finishing the removal drops them.
 */
export const RING_FULL_MESSAGE =
  "Your account can't hold another way in until a removal is finished. Press \"Finish removing\" in Your passkeys first.";

/**
 * The account's ring with `add` put in, at the SAME generation - or, with no ring yet,
 * its first (generation 0: the seed). Members the ring already has stay only while their
 * key is still on the account's co-owner list (`onChain`, read from chain), so a ring
 * never re-seals to a passkey that was taken off. A member in `add` replaces any entry
 * for the same passkey.
 *
 * `carryUnlisted` (Safe, 5b4b-3 PR 3 rule 2.1): the entries of keys no longer listed are KEPT, not dropped. Such an
 * entry is the only trace that a passkey taken off by a plain removal still holds the secret; dropping it would make
 * the doors read sealed and hide "Finish removing" for good. A same-generation write reseals nothing new to it (its
 * entry is the same bytes, same secret it already held). The Kernel passes nothing and keeps its rule.
 */
export async function ringWithMembers(args: {
  parent: string;
  seed: string;
  chain: AccountChain | null;
  current: { ref: string; ring: KeyRing } | null;
  onChain: readonly string[];
  add: KeyRingMember[];
  carryUnlisted?: boolean;
  /** Getting back in with a recovery code: the two spare entries may be used (owner 12-30). */
  recovery?: true;
}): Promise<KeyRing> {
  const [{ buildKeyRing, keyRingMembers, NO_RING }, { MAX_CO_OWNERS, MAX_RECOVERY_OWNERS }] = await Promise.all([
    import("@woco/shared/keyring/ring"),
    import("@woco/shared/safe/stack"),
  ]);
  const parent = args.parent.toLowerCase();
  const gen = args.current?.ring.gen ?? 0;
  if ((args.chain?.gen ?? 0) !== gen) throw new Error("This device's keys are not the account's current ones - reload and try again.");
  const keep = new Set(args.onChain.map((a) => a.toLowerCase()));
  const adding = new Set(args.add.map((m) => m.statement.coOwner));
  const members = [
    ...(args.current ? keyRingMembers(args.current.ring) : []).filter(
      (m) => (args.carryUnlisted || keep.has(m.statement.coOwner)) && !adding.has(m.statement.coOwner),
    ),
    ...args.add,
  ];
  if (members.length > (args.recovery ? MAX_RECOVERY_OWNERS : MAX_CO_OWNERS)) throw new Error(RING_FULL_MESSAGE);
  const secret = bytes(gen === 0 ? args.seed : args.chain!.secrets[gen - 1]!);
  const prior = priorSecrets(args.seed, args.chain, gen);
  try {
    // A generation's keys never change: every reader takes the ring's feed signer and order key as the
    // generation's (the server reads the order key for the money path), so a secret that does not give the
    // current ring's keys writes nothing - however this device came to hold it.
    if (args.current) {
      const { accountKeysOf } = await import("@woco/shared/keyring/account-secret");
      const keys = accountKeysOf(secret);
      if (keys.feedSigner.address !== args.current.ring.feedSigner || keys.orderKeyRef !== args.current.ring.orderKeyRef) {
        throw new Error("This device's keys don't match your account's - reload and try again.");
      }
    }
    return await buildKeyRing({
      parent,
      gen,
      prev: args.current ? `0x${args.current.ref}` : NO_RING,
      secret,
      prior,
      members,
    });
  } finally {
    secret.fill(0);
    for (const p of prior) p?.fill(0);
  }
}

/** How a ring reaches the server: the signed-in account's session, or a recovery's own (`code-session.ts`). */
export type RingPost = (path: string, body: Record<string, unknown>) => Promise<ApiResponse<{ ref: string }>>;

/** Store a ring for the account to name onchain; returns its reference, checked against its own bytes. */
export async function storeKeyRing(ring: KeyRing, orderPublicKey?: Uint8Array, post?: RingPost): Promise<string> {
  const [{ encodeKeyRing }, { bytesTreeRoot }, send] = await Promise.all([
    import("@woco/shared/keyring/ring"),
    import("@woco/shared/swarm/bytes-tree"),
    post ?? import("../api/client.js").then((m): RingPost => (path, body) => m.authPost(path, body)),
  ]);
  const encoded = encodeKeyRing(ring);
  const expected = bytesTreeRoot(encoded);
  let b64 = "";
  for (let i = 0; i < encoded.length; i += 0x8000) b64 += String.fromCharCode(...encoded.subarray(i, i + 0x8000));
  let keyB64 = "";
  if (orderPublicKey) for (let i = 0; i < orderPublicKey.length; i += 0x8000) keyB64 += String.fromCharCode(...orderPublicKey.subarray(i, i + 0x8000));
  const res = await send("/api/keyring/ring", {
    dataB64: btoa(b64),
    ...(orderPublicKey ? { orderKeyB64: btoa(keyB64) } : {}),
  });
  if (!res.ok || !res.data) throw new Error(res.error ?? "Couldn't save your account's keys - try again.");
  if (res.data.ref !== expected) throw new Error("Your account's keys were not stored as sent - try again.");
  return expected;
}
