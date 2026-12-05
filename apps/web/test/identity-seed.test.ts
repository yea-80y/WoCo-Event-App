/**
 * Identity-SEED persistence guarantees that account recovery depends on.
 *
 * The seed is the root every account key hangs off — the X25519 encryption key,
 * the secp256k1 issuing key, and (on the out-of-launch-scope credit/cert rails
 * only) the ed25519 holder key. Since #518 no key at all is derived here: this
 * module establishes, stores and restores the seed, and nothing else.
 *
 * Recovery decrypts the ORIGINAL seed from escrow and `storeIdentitySeed`s it under
 * the recovered (new) passkey's PRF-EOA address. The dashboard then reads that
 * seed back — with NO signature — and decrypts the user's history. The danger
 * that motivated `ensureIdentitySeed` to prefer the stored seed: after recovery
 * the passkey credential has ROTATED, so re-deriving from a fresh signature
 * yields a DIVERGENT seed that would clobber the escrow-restored original and
 * permanently break decryption. These tests lock in:
 *   1. The seed is keccak256 of the canonical signature BYTES, deterministically.
 *   2. A stored seed is read back EXACTLY, with no signer call.
 *   3. The escrow-restore round-trip reproduces the original seed, while a
 *      divergent signature would not — i.e. reuse is mandatory, not optional.
 *   4. Which ADDRESS a seed is filed under decides whether it is found at all.
 *
 * Runs against the REAL identity-seed + encryption code; only IndexedDB is shimmed
 * (Node already provides WebCrypto). See the matching guard in
 * auth-store.svelte.ts `ensureIdentitySeed()`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { keccak256, getBytes } from "ethers";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EIP712Signer } from "@woco/shared";

// --- minimal in-memory IndexedDB (single object store) for indexeddb.ts -------
// A Map holds values by reference, so a non-extractable CryptoKey (the device
// key) survives put/get exactly as real IndexedDB's structured clone would.
function installFakeIndexedDB() {
  const data = new Map<string, unknown>();
  const stores = new Set<string>();
  const fire = (req: Record<string, unknown>, result?: unknown) =>
    queueMicrotask(() => {
      req.result = result;
      (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
    });
  const objectStore = () => ({
    get: (k: string) => { const req: Record<string, unknown> = {}; fire(req, data.has(k) ? data.get(k) : undefined); return req; },
    put: (v: unknown, k: string) => { const req: Record<string, unknown> = {}; data.set(k, v); fire(req); return req; },
    delete: (k: string) => { const req: Record<string, unknown> = {}; data.delete(k); fire(req); return req; },
    clear: () => { const req: Record<string, unknown> = {}; data.clear(); fire(req); return req; },
  });
  const db = {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore: (n: string) => { stores.add(n); return {}; },
    transaction: () => ({ objectStore }),
    onclose: null,
  };
  (globalThis as { indexedDB?: unknown }).indexedDB = {
    open: () => {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        req.result = db;
        (req.onupgradeneeded as ((e: unknown) => void) | undefined)?.({ target: req });
        (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
      });
      return req;
    },
  };
}

installFakeIndexedDB();

// Imported AFTER the shim is installed (functions resolve IndexedDB lazily).
const { requestIdentitySeed, storeIdentitySeed, restoreIdentitySeed, clearIdentitySeed } =
  await import("../src/lib/auth/identity-seed.ts");

// A deterministic mock wallet: returns a fixed 65-byte signature, counts calls.
function countingSigner(sigHex: string) {
  let calls = 0;
  const sign: EIP712Signer = (async () => { calls++; return sigHex; }) as unknown as EIP712Signer;
  return { sign, calls: () => calls };
}
// Shaped like real signatures (s in the low half, v 27/28): the seed path rejects
// a v it does not know and re-encodes a high s (#186).
const SIG_A = "0x" + "ab".repeat(32) + "12".repeat(32) + "1b";
const SIG_B = "0x" + "cd".repeat(32) + "34".repeat(32) + "1c";
const seedFromSig = (sig: string) => keccak256(getBytes(sig));

test("the seed is keccak256 of the canonical signature BYTES", async () => {
  // Not `toUtf8Bytes(signature)` — hashing the 132-byte ASCII hex string would
  // be a different, equally deterministic seed, and picking the wrong one is
  // invisible until it orphans every key on another device.
  await clearIdentitySeed();
  const addr = "0x1111111111111111111111111111111111111111";
  const a = countingSigner(SIG_A);
  const { seed } = await requestIdentitySeed(addr, a.sign);
  assert.equal(a.calls(), 1, "requestIdentitySeed signs exactly once");
  assert.equal(seed, seedFromSig(SIG_A));
  assert.match(seed, /^0x[0-9a-f]{64}$/);
});

test("a different signature is a different seed", async () => {
  await clearIdentitySeed();
  const addr = "0x1111111111111111111111111111111111111111";
  const { seed: a } = await requestIdentitySeed(addr, countingSigner(SIG_A).sign);
  const { seed: b } = await requestIdentitySeed(addr, countingSigner(SIG_B).sign);
  assert.notEqual(a, b);
});

// ---------------------------------------------------------------------------
// The external-wallet determinism guard
// ---------------------------------------------------------------------------
//
// Our own signers go through ethers (RFC-6979) and are deterministic by
// construction. An external wallet's nonce generation is not ours, and a wallet
// that signs the same message differently twice gives this user a DIFFERENT seed
// on their next device — a different encryption key (sealed history stops
// opening), a different issuer address, and a different content-feed signer
// (every chunk they own becomes unreachable). None of that announces itself and
// none of it is recoverable, so the guard fails at setup instead.
//
// It moved here from the feed-signer derivation when the feed signer became a
// KDF of this seed: there is one signature to check now, and it protects
// strictly more than it used to.

/** A signer that returns a DIFFERENT signature each call — a wallet whose nonce
 *  generation is not reproducible. */
function flakySigner() {
  let calls = 0;
  const sign: EIP712Signer = (async () => {
    calls++;
    return "0x" + calls.toString(16).padStart(2, "0").repeat(32) + "12".repeat(32) + "1b";
  }) as unknown as EIP712Signer;
  return { sign, calls: () => calls };
}

test("an external wallet that signs differently twice is REFUSED", async () => {
  await clearIdentitySeed();
  const addr = "0x1111111111111111111111111111111111111111";
  const flaky = flakySigner();
  await assert.rejects(
    () => requestIdentitySeed(addr, flaky.sign, { verifyDeterminism: true }),
    /isn't reproducible/,
  );
  assert.equal(flaky.calls(), 2, "the check costs exactly one extra signature");
});

test("a refused wallet leaves NO seed behind", async () => {
  // Load-bearing: a stored seed reads as "established" to every later caller,
  // including the one that would then sign content under a key the wallet cannot
  // reproduce on the next device.
  //
  // The address is passed to clearIdentitySeed on purpose — the bare call drops
  // only the LEGACY global slot, so a per-account seed written by an earlier test
  // would still be there and this would pass for the wrong reason. (It did, on
  // the first run of this test; that is the trap the file's own `clearBoth`
  // helper documents.)
  const addr = "0x9999999999999999999999999999999999999999";
  await clearIdentitySeed(addr);
  assert.equal(await restoreIdentitySeed(addr), null, "precondition: the slot starts empty");
  await requestIdentitySeed(addr, flakySigner().sign, { verifyDeterminism: true }).catch(() => {});
  assert.equal(await restoreIdentitySeed(addr), null);
});

test("a reproducible external wallet is signed TWICE and accepted", async () => {
  await clearIdentitySeed();
  const addr = "0x1111111111111111111111111111111111111111";
  const a = countingSigner(SIG_A);
  const { seed } = await requestIdentitySeed(addr, a.sign, { verifyDeterminism: true });
  assert.equal(a.calls(), 2, "external wallets are checked, not trusted");
  assert.equal(seed, seedFromSig(SIG_A), "the checked signature is the one that seeds");
});

test("a raw-key signer is signed ONCE — the second prompt would be pure friction", async () => {
  await clearIdentitySeed();
  const addr = "0x1111111111111111111111111111111111111111";
  const a = countingSigner(SIG_A);
  await requestIdentitySeed(addr, a.sign);
  assert.equal(a.calls(), 1);

  // And the default is OFF: a caller that forgets the flag must not silently
  // start double-prompting every passkey user.
  await clearIdentitySeed();
  const b = countingSigner(SIG_A);
  await requestIdentitySeed(addr, b.sign, {});
  assert.equal(b.calls(), 1);
});

test("a flaky signer is ACCEPTED without the flag — the guard is opt-in, by kind", async () => {
  // Not an endorsement: it documents that raw-key kinds are trusted on the
  // strength of RFC-6979, so the flag is the ONLY thing standing between an
  // external wallet and a silently forked account. Whoever removes the flag at
  // the call site should see this test name.
  await clearIdentitySeed();
  const addr = "0x1111111111111111111111111111111111111111";
  const flaky = flakySigner();
  const { seed } = await requestIdentitySeed(addr, flaky.sign);
  assert.equal(flaky.calls(), 1);
  assert.match(seed, /^0x[0-9a-f]{64}$/);
});

test("the auth store OPTS EXTERNAL WALLETS IN — pinned at the call site", () => {
  // The guard above is opt-in, so a test of the function alone proves nothing
  // about production: dropping `verifyDeterminism` at the one call site turns
  // every external wallet back into a silent fork, and every test in this file
  // still passes. (It did — this pin was added because that mutation survived.)
  //
  // Source-level because `auth-store.svelte.ts` is a runes module the node test
  // runner cannot load; the call is what gets pinned, not a comment.
  const src = readFileSync(
    fileURLToPath(new URL("../src/lib/auth/auth-store.svelte.ts", import.meta.url)),
    "utf8",
  );
  const lines = src.split("\n");
  const at = lines.findIndex((l) => l.includes("requestIdentitySeed(seedAddr,"));
  assert.ok(at >= 0, "the auth store must establish the seed through requestIdentitySeed");
  // The call spans lines; pin the option wherever it sits within the call.
  const call = lines.slice(at, at + 3).join(" ");
  assert.match(
    call,
    /verifyDeterminism:\s*_kind === "web3" \|\| _kind === "coinbase"/,
    "EVERY external-wallet kind (web3 AND coinbase) must be signed twice and checked",
  );
});

test("a SILENT establish never starts a ceremony — web3auth's raw key, or a passkey's PRF already in memory", () => {
  // `silent` skips the busy latch and any dialog. It is correct in exactly two
  // places, both with nothing left for the user to decide: web3auth, whose raw key
  // is already in memory (ethers signs it with RFC-6979), and — since #642 — a
  // passkey whose PRF output the login just produced (the biometric WAS the
  // consent, and the seed is an HKDF of it). It must never widen to a kind whose
  // establish is a wallet popup (web3, coinbase) or to a passkey whose PRF output
  // is NOT in memory, where it would be a biometric nobody asked for.
  const src = readFileSync(
    fileURLToPath(new URL("../src/lib/auth/auth-store.svelte.ts", import.meta.url)),
    "utf8",
  );
  const gates = src
    .split("\n")
    .filter((l) => l.includes("opts.silent") || l.includes("{ silent: true }"));
  assert.ok(gates.length >= 3, "the silent path must still exist to be constrained");
  for (const line of gates) {
    assert.match(
      line,
      // `_requireCurrentKeys({ prompt: !opts.silent })` (#186) uses `silent` only to
      // FORBID a ceremony: a silent caller whose keys are behind gets a refusal, never a
      // sheet - as a silent HOLDER signature does, refused with `HolderKeyLockedError`
      // (which also makes asking for one, `signTypedDataAsHolder(..., { silent: true })`, safe).
      /web3auth|_getContentFeedSigner|_ensureIdentitySeed|_passkeyKeys|_requireCurrentKeys\(\{ prompt: !opts\.silent \}\)|throw new HolderKeyLockedError\(\);$|^    signTypedDataAsHolder: \(typed\) => signTypedDataAsHolder\(typed as Parameters<typeof signTypedDataAsHolder>\[0\], \{ silent: true \}\),$/,
      `a silent establish escaped its gates: ${line.trim()}`,
    );
  }
  const gate = src.split("\n").find((l) => l.includes("const silentRawKey = opts.silent"));
  assert.ok(gate, "the silent signer gate must exist");
  assert.match(gate, /_kind === "web3auth"/, "only web3auth may SIGN for a seed with no dialog");
  assert.match(gate, /_web3authPrivateKey/, "and only from the web3auth raw key");

  // The passkey half: a silent call without the PRF output in memory is refused
  // before anything could start a ceremony, and the eager caller checks it too.
  assert.match(
    src,
    /if \(opts\.silent && _kind === "passkey" && !_passkeyKeys\) return false;/,
  );
  const eager = src.slice(src.indexOf("async function _establishPasskeySeedEagerly"));
  assert.match(eager.slice(0, 300), /if \(_kind !== "passkey" \|\| !_passkeyKeys\) return;/);
});

test("the eager passkey establish can never derive for a rotated credential or an unknown Kernel", () => {
  // The store is a runes module this suite cannot load, so the ordering is pinned
  // at the source. Two rules (#642 PR B):
  //  1. inside `_ensureIdentitySeed`, the stored-seed restore and the recovery-
  //     binding refusal both run BEFORE the passkey PRF branch — so an eager call
  //     for a recovered credential returns false instead of deriving a divergent
  //     seed that the envelope back-fill would then publish;
  //  2. the main login path skips the eager call after an UNKNOWN envelope read,
  //     when the login may be sitting on the wrong Kernel.
  const src = readFileSync(
    fileURLToPath(new URL("../src/lib/auth/auth-store.svelte.ts", import.meta.url)),
    "utf8",
  );
  const body = src.slice(src.indexOf("async function _ensureIdentitySeed("));
  // A passkey account never reaches the device-key restore (#746 fix 1): its seed
  // is locked under the passkey, and a device-key copy there opens silently.
  const passkey = body.indexOf("if (_kind === \"passkey\") return await _unlockPasskeySeed(seedAddr);");
  const deviceRestore = body.indexOf("if (await restoreIdentitySeed(seedAddr))");
  assert.ok(passkey > 0 && deviceRestore > passkey, "passkey branch → device-key restore");
  const unlock = src.slice(src.indexOf("async function _unlockPasskeySeed("));
  const open = unlock.indexOf("await openLockedSeed(seedAddr, parent, keys.seedKek)");
  // Either binding refuses (#746 step 3): a recovered OR an added passkey's seed was carried.
  const binding = unlock.indexOf("!!(await _boundKernelAddress(seedAddr))");
  const refusal = unlock.indexOf("if (carried) {");
  const prf = unlock.indexOf("await establishPasskeyIdentitySeed(seedAddr, parent, keys)");
  assert.ok(open > 0 && binding > open && refusal > binding && prf > refusal, "open locked → binding refusal → PRF derive");
  assert.match(src, /if \(!envelopeUnknown\) await _establishPasskeySeedEagerly\(\);/);
});

test("a REFUSED back-fill heals the device instead of leaving it on the wrong seed", () => {
  // With a recovery binding AND a stored seed, login skips the envelope, so a
  // device whose seed the envelope disagrees with would sign every write with it
  // forever. The heal mirrors the #245 re-probe's: drop the seed under the
  // credential FIRST (so even a user who switched away is repaired), then sign out
  // only if still in that account; the next login restores from the envelope.
  const src = readFileSync(
    fileURLToPath(new URL("../src/lib/auth/auth-store.svelte.ts", import.meta.url)),
    "utf8",
  );
  const caller = src.slice(src.indexOf("async function _maybeBackfillPortabilityEnvelope"));
  assert.match(
    caller.slice(0, caller.indexOf("/** The one accessor bundle")),
    /outcome\.action === "refused"[\s\S]*?await _healRefusedBackfill\(eoa, parent\)/,
  );
  const heal = src.slice(src.indexOf("async function _healRefusedBackfill"));
  const body = heal.slice(0, heal.indexOf("\n}\n"));
  const clear = body.indexOf("await _clearSeedEverywhere(eoa)");
  const guard = body.indexOf("if (!stillIn) return;");
  const out = body.indexOf("await logout({ force: true })");
  assert.ok(clear > 0 && guard > clear && out > guard, "clear seed → still-in guard → sign out");
  // Every copy: the locked one would otherwise reopen the wrong seed at next unlock.
  const wipe = src.slice(src.indexOf("async function _clearSeedEverywhere"));
  const wipeBody = wipe.slice(0, wipe.indexOf("\n}\n"));
  assert.match(wipeBody, /await clearIdentitySeed\(eoa\)/);
  assert.match(wipeBody, /await clearLockedSeed\(eoa\)/);
});

test("requestIdentitySeed derives NO key — the seed is all it returns", async () => {
  // #518: it used to hand back an ed25519 public key that signed nothing on any
  // launch path. Anything that needs a key derives it from the seed itself, so a
  // second field here would be a second place for a key to leak from.
  await clearIdentitySeed();
  const out = await requestIdentitySeed(
    "0x1111111111111111111111111111111111111111",
    countingSigner(SIG_A).sign,
  );
  assert.deepEqual(Object.keys(out), ["seed"]);
});

test("a stored seed is read back exactly, with no signature", async () => {
  await clearIdentitySeed();
  const addr = "0x1111111111111111111111111111111111111111";
  const seed = "33".repeat(32);
  await storeIdentitySeed(addr, seed);
  assert.equal(await restoreIdentitySeed(addr), seed);
});

test("escrow-restore reproduces the original seed and never re-signs", async () => {
  await clearIdentitySeed();

  // Original seed: derived once from the original credential (signer A).
  const origAddr = "0x1111111111111111111111111111111111111111";
  const a = countingSigner(SIG_A);
  const { seed: seedOrig } = await requestIdentitySeed(origAddr, a.sign);
  assert.equal(a.calls(), 1, "requestIdentitySeed signs exactly once");

  // RECOVERY: the ORIGINAL seed comes out of escrow and is stored under the NEW
  // passkey's PRF-EOA address (the credential rotated; the seed did not).
  const newAddr = "0x2222222222222222222222222222222222222222";
  await storeIdentitySeed(newAddr, seedOrig);
  assert.equal(await restoreIdentitySeed(newAddr), seedOrig, "escrow must restore the EXACT original seed");
  assert.equal(a.calls(), 1, "reading the stored seed must NOT trigger another signature");

  // Why reuse is mandatory: re-deriving from the rotated credential (signer B)
  // would produce a DIFFERENT seed — clobbering the escrow-restored one.
  assert.notEqual(seedFromSig(SIG_B), seedOrig, "a fresh signature after rotation must NOT match");
});

// ---------------------------------------------------------------------------
// The address a seed is keyed by — the credits-rail dead path (#172)
// ---------------------------------------------------------------------------
//
// This is the mechanism behind a bug that killed the coaster-credits rail for
// every passkey and web3auth rider, and killed it SILENTLY. `credits.ts` looked
// the seed up by `auth.parent`, which for both kinds is the KERNEL address,
// while the seed is stored under the seed address (the PRF-EOA / Web3Auth EOA —
// auth-store `_getSeedAddress`, invariant #1). The read hit a slot that is never
// written, so `ensureIdentitySeed()` succeeded — having just made the rider
// approve a ceremony — and the next line threw "could not unlock".
//
// The reason it needs pinning HERE, against the real storage code, is that the
// symptom is a null rather than a throw: nothing about a wrong-address lookup
// announces itself, and upstream it rendered as an ordinary signed-out card.
// These run without WebAuthn because the bug never involved WebAuthn.

// The two addresses a passkey account actually has. They are unrelated: the
// Kernel is the parent identity, the PRF-EOA is what seed material is keyed by.
const PRF_EOA = "0x2222222222222222222222222222222222222222";
const KERNEL_PARENT = "0x3333333333333333333333333333333333333333";

/** Both slots AND the legacy one. `clearIdentitySeed()` with no argument drops
 *  only the legacy global slot, so a per-account seed written by one test is
 *  still there for the next — which is exactly how a wrong-address lookup can
 *  appear to succeed. Naming both addresses is what makes these tests mean
 *  what they say. */
async function clearBoth() {
  await clearIdentitySeed(PRF_EOA);
  await clearIdentitySeed(KERNEL_PARENT);
}

test("a seed stored under the seed address is INVISIBLE under the Kernel parent", async () => {
  await clearBoth();
  const prfEoa = PRF_EOA;
  const kernelParent = KERNEL_PARENT;

  await storeIdentitySeed(prfEoa, "44".repeat(32));

  assert.ok(await restoreIdentitySeed(prfEoa), "the seed address must resolve the seed");
  assert.equal(
    await restoreIdentitySeed(kernelParent),
    null,
    "looking up by the Kernel parent must find NOTHING — this returning null, " +
      "rather than throwing, is why the dead rail looked like a rider who had " +
      "simply not collected yet",
  );
});

test("storing under the Kernel parent does not rescue a seed-address lookup either", async () => {
  // The mirror image, which is what makes it a binding rather than a fallback:
  // there is no address that satisfies both, so a caller MUST resolve the right
  // one rather than picking whichever it has to hand.
  await clearBoth();

  await storeIdentitySeed(KERNEL_PARENT, "55".repeat(32));
  assert.equal(await restoreIdentitySeed(PRF_EOA), null);
});

test("the SEED decides the identity, not the address it was filed under", async () => {
  // Worth stating explicitly, because it is what makes a wrong-address lookup
  // SILENT rather than wrong-looking: every key is a function of the seed, and
  // the address only decides which seed you find. So a bad address yields
  // nothing at all — never a second, divergent identity — and the rail failed
  // loudly instead of quietly signing laps under a stranger.
  await clearBoth();
  const seed = "66".repeat(32);
  await storeIdentitySeed(PRF_EOA, seed);
  await storeIdentitySeed(KERNEL_PARENT, seed);

  assert.equal(await restoreIdentitySeed(PRF_EOA), seed);
  assert.equal(await restoreIdentitySeed(KERNEL_PARENT), seed);
});

// ---------------------------------------------------------------------------
// One signature, several encodings (#186)
// ---------------------------------------------------------------------------
//
// v as 0/1 or 27/28, s low or high, 65 bytes or the 64-byte compact form: all
// the same signature. A wallet that switched encoding must not hand its user a
// different seed, nor leave a backup wallet unable to open its escrow.

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** Every valid encoding of a canonical (low s, v 27/28) 65-byte signature. */
function encodingsOf(sig: string): Record<string, string> {
  const r = sig.slice(2, 66);
  const s = BigInt("0x" + sig.slice(66, 130));
  const v = parseInt(sig.slice(130, 132), 16);
  const hex32 = (n: bigint) => n.toString(16).padStart(64, "0");
  const parity = v - 27;
  return {
    canonical: sig,
    rawV: "0x" + r + hex32(s) + (v - 27).toString(16).padStart(2, "0"),
    highS: "0x" + r + hex32(SECP256K1_N - s) + (27 + (parity ^ 1)).toString(16),
    highSRawV: "0x" + r + hex32(SECP256K1_N - s) + (parity ^ 1).toString(16).padStart(2, "0"),
    compact: "0x" + r + hex32(s | (BigInt(parity) << 255n)),
  };
}

const variantWallet = async () => {
  const { Wallet } = await import("ethers");
  return new Wallet("0x" + "5e".repeat(32));
};
const signWith = (wallet: { signTypedData: (...a: never[]) => Promise<string> }): EIP712Signer =>
  ((d: unknown, t: unknown, m: unknown) =>
    (wallet.signTypedData as (...a: unknown[]) => Promise<string>)(d, t, m)) as unknown as EIP712Signer;

test("every encoding of the same wallet signature gives the SAME seed", async () => {
  const wallet = await variantWallet();
  let canonicalSig = "";
  const capture: EIP712Signer = (async (...args: unknown[]) => {
    canonicalSig = await (signWith(wallet) as (...a: unknown[]) => Promise<string>)(...args);
    return canonicalSig;
  }) as unknown as EIP712Signer;
  await clearIdentitySeed(wallet.address);
  const { seed } = await requestIdentitySeed(wallet.address, capture);
  assert.equal(seed, seedFromSig(canonicalSig), "canonical input passes through byte for byte");

  for (const [name, encoded] of Object.entries(encodingsOf(canonicalSig))) {
    await clearIdentitySeed(wallet.address);
    const { seed: s } = await requestIdentitySeed(wallet.address, countingSigner(encoded).sign);
    assert.equal(s, seed, `${name} encoding moved the seed`);
  }
});

test("a wallet that answers in two encodings of one signature passes the determinism check", async () => {
  const wallet = await variantWallet();
  const sig = await (signWith(wallet) as (...a: unknown[]) => Promise<string>)(
    { name: "x" }, { M: [{ name: "a", type: "string" }] }, { a: "b" },
  );
  const forms = Object.values(encodingsOf(sig));
  let calls = 0;
  const alternating: EIP712Signer = (async () => forms[calls++ % forms.length]) as unknown as EIP712Signer;
  await clearIdentitySeed(wallet.address);
  const { seed } = await requestIdentitySeed(wallet.address, alternating, { verifyDeterminism: true });
  assert.equal(seed, seedFromSig(sig));
});

test("a signature with no valid v is refused, not hashed", async () => {
  await clearIdentitySeed();
  const bad = SIG_A.slice(0, -2) + "02";
  await assert.rejects(
    () => requestIdentitySeed("0x1111111111111111111111111111111111111111", countingSigner(bad).sign),
    /unexpected v/,
  );
});

test("a backup wallet's escrow keys survive a change of signature encoding", async () => {
  const { deriveGuardianKeys } = await import("../src/lib/auth/recovery-escrow.ts");
  const wallet = await variantWallet();
  let canonicalSig = "";
  const capture: EIP712Signer = (async (...args: unknown[]) => {
    canonicalSig = await (signWith(wallet) as (...a: unknown[]) => Promise<string>)(...args);
    return canonicalSig;
  }) as unknown as EIP712Signer;
  const base = await deriveGuardianKeys(wallet.address, capture);
  for (const [name, encoded] of Object.entries(encodingsOf(canonicalSig))) {
    const keys = await deriveGuardianKeys(wallet.address, countingSigner(encoded).sign);
    assert.equal(keys.socSigner.address, base.socSigner.address, `${name} encoding moved the backup's SOC signer`);
    assert.equal(keys.encryption.publicKeyHex, base.encryption.publicKeyHex, `${name} encoding moved the backup's escrow key`);
  }
});
