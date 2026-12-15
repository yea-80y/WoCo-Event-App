/**
 * 5b4b-3 PR 2 (Fable design consult 12-08 Q1 rule 2): a passkey added from a sign-in with no box key - an email door,
 * under Safe - still rides with a key ring, or the next removal's new keys would leave the passkey out. Generation 0,
 * its secret the email door's seed, the listed passkeys' entries kept, the new one added, none for the email door.
 * Built only on a fresh "ok" from the seed-only verdict.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { buildKeyRing, boxKeyRefOf, NO_RING, openKeyRing, type KeyRing, type KeyRingMember } from "@woco/shared/keyring/ring";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { passkeyBoxKeypair } from "@woco/shared/keyring/passkey-box";
import { signBoxKeyStatement } from "@woco/shared/keyring/box-key";
import { keysVerdictMessage, PASSKEYS_ONLY_MESSAGE, ringForSeedOnlyAdd } from "../src/lib/keyring/account-keys.ts";

const PARENT = "0x" + "ab".repeat(20);
const REF = "cd".repeat(32);
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
const SEED = newAccountSecret();
const S1 = newAccountSecret();
const EMAIL = new Wallet(`0x${"11".repeat(32)}`).address.toLowerCase();

function passkey(n: number) {
  const priv = new Uint8Array(32).fill(n);
  const address = new Wallet(`0x${bytesToHex(priv)}`).address.toLowerCase();
  const box = passkeyBoxKeypair(new Uint8Array(32).fill(100 + n));
  const member: KeyRingMember = {
    statement: signBoxKeyStatement({ parent: PARENT, coOwner: address, boxKeyRef: boxKeyRefOf(box.publicKey), issuedAt: 1 }, priv),
    boxPublicKey: box.publicKey,
  };
  return { address, box, member };
}
const P1 = passkey(3);
const P2 = passkey(4);
const NEW = passkey(5);

const ringOf = (gen: number, secret: Uint8Array, members: KeyRingMember[], prior: (Uint8Array | null)[] = []): Promise<KeyRing> =>
  buildKeyRing({ parent: PARENT, gen, prev: NO_RING, secret, prior, members });

function host(anchor: string | null | "error", opts: { safe?: boolean; memo?: { account: string; ref: string | null; at: number } } = {}) {
  let memo = opts.memo ?? null;
  const reads: string[] = [];
  return {
    reads,
    h: {
      parent: () => PARENT.toUpperCase().replace("0X", "0x"),
      safe: () => (opts.safe === false ? null : { coOwnerHost: async () => assert.fail("the list comes from io.listed") }),
      seedLockedMessage: () => "locked",
      readRingAnchor: async (a: string) => (reads.push(a), anchor),
      anchorMemo: () => memo,
      setAnchorMemo: (m: { account: string; ref: string | null; at: number }) => void (memo = m),
    },
  };
}

function io(ring: KeyRing | Error | null, listed: string[] | Error) {
  const stored: KeyRing[] = [];
  return {
    stored,
    io: {
      fetchRing: async (ref: string) => {
        assert.equal(ref, REF);
        if (ring === null) assert.fail("no ring to read");
        if (ring instanceof Error) throw ring;
        return ring;
      },
      listed: async () => {
        if (listed instanceof Error) throw listed;
        return listed;
      },
      store: async (r: KeyRing) => (stored.push(r), "next"),
    },
  };
}

test("no ring: a generation-0 ring of the email door's seed, the new passkey's entry only", async () => {
  const { stored, io: deps } = io(null, [EMAIL]);
  const res = await ringForSeedOnlyAdd(host(null).h, hex(SEED), NEW.member, deps);
  assert.deepEqual(res, { prev: null, next: "next", chain: { ringRef: "next", gen: 0, secrets: [] } });
  assert.equal(stored.length, 1);
  const [ring] = stored;
  assert.equal(ring!.gen, 0);
  assert.equal(ring!.prev, NO_RING);
  assert.deepEqual(ring!.entries.map((e) => e.statement.coOwner), [NEW.address], "no entry for the email door");
  // The new passkey opens the seed itself: the account's generation 0.
  const opened = await openKeyRing(ring!, { expectedParent: PARENT, coOwner: NEW.address, boxSecretKey: NEW.box.secretKey });
  assert.equal(hex(opened.secret), hex(SEED));
});

test("a generation-0 ring of this seed: every entry is carried, one no longer listed too (Fable PR 3 rule 2.1)", async () => {
  // P2 was taken off by a plain removal and still holds the seed: dropping its entry here would erase the only trace,
  // and the doors would read sealed with the move never offered.
  const { stored, io: deps } = io(await ringOf(0, SEED, [P1.member, P2.member]), [EMAIL, P1.address]);
  const res = await ringForSeedOnlyAdd(host(REF).h, hex(SEED), NEW.member, deps);
  assert.equal(res.prev, REF, "built on the anchor it read");
  assert.equal(stored[0]!.prev, `0x${REF}`);
  assert.deepEqual(stored[0]!.entries.map((e) => e.statement.coOwner).sort(), [P1.address, P2.address, NEW.address].sort());
  assert.equal(stored[0]!.gen, 0);
});

test("past generation 0, a foreign ring, or anything unread: refused in the verdict's words, nothing stored", async () => {
  const cases: [string | null | "error", KeyRing | Error | null, string[] | Error, string][] = [
    [REF, await ringOf(1, S1, [P1.member], [SEED]), [EMAIL, P1.address], PASSKEYS_ONLY_MESSAGE],
    [REF, await ringOf(0, S1, [P1.member]), [EMAIL, P1.address], keysVerdictMessage("foreign")],
    ["error", null, [EMAIL], keysVerdictMessage("unknown")],
    [REF, new Error("gateway down"), [EMAIL], keysVerdictMessage("unknown")],
    [null, null, new Error("rpc down"), keysVerdictMessage("unknown")],
  ];
  for (const [anchor, ring, listed, words] of cases) {
    const { stored, io: deps } = io(ring, listed);
    await assert.rejects(ringForSeedOnlyAdd(host(anchor).h, hex(SEED), NEW.member, deps), (e: Error) => e.message === words);
    assert.equal(stored.length, 0);
  }
});

test("the verdict is read fresh: a remembered 'no ring' never stands for a ring named since", async () => {
  const memo = { account: PARENT, ref: null, at: Date.now() };
  const { h, reads } = host(REF, { memo });
  const { stored, io: deps } = io(await ringOf(1, S1, [P1.member], [SEED]), [EMAIL, P1.address]);
  await assert.rejects(ringForSeedOnlyAdd(h, hex(SEED), NEW.member, deps), (e: Error) => e.message === PASSKEYS_ONLY_MESSAGE);
  assert.equal(reads.length, 1);
  assert.equal(stored.length, 0);
});

test("under the Kernel (no Safe handle): refused before anything is read", async () => {
  const { h, reads } = host(null, { safe: false });
  const { stored, io: deps } = io(null, [EMAIL]);
  await assert.rejects(ringForSeedOnlyAdd(h, hex(SEED), NEW.member, deps), /locked/);
  assert.equal(reads.length, 0);
  assert.equal(stored.length, 0);
});
