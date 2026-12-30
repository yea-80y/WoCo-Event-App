/**
 * Linking another device (#746 step 4, Fable consult 7): the new device shows a
 * code, the main device scans it.
 *
 * Both halves run against each other through an in-memory mailbox, with the real
 * code, channel and sealed box; only the passkey, the grant and the sign-in are
 * stand-ins. What these pin:
 *  - the messages: an offer carries only an address, a credential hash and a
 *    one-pairing key; anything else is refused;
 *  - the new device: offer filed before the code is shown; signs in only with what
 *    the main sealed for it, and keeps nothing before that sign-in succeeds;
 *  - the main: the grant before the answer, never to itself, and no answer when
 *    the grant is refused; a code someone else answered first takes the grant back
 *    and says so;
 *  - the auth store: a passkey sheet every time on the main, whatever the window;
 *  - the screens: WoCo's own scanner only, nothing the other device wrote shown on
 *    the confirm, no camera until asked for; both show the account's address.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  LINK_ANSWERED_ELSEWHERE,
  LINK_ANSWERED_UNCHECKED,
  LINK_EXPIRED_MAYBE_LINKED,
  LINK_MAYBE_DELIVERED,
  LINK_CODE_UNKNOWN,
  LINK_CODE_UNREADABLE,
  parseLinkAnswer,
  parseLinkOffer,
  readPairingOffer,
  runApproveDeviceLink,
  runLinkThisDevice,
  type LinkingPasskey,
  type LinkOffer,
} from "../src/lib/auth/device-link.ts";
import {
  PairingAnsweredError,
  PairingExpiredError,
  formatPairingCode,
  newPairingCode,
  newPairingRecipient,
  pairingChannel,
  parsePairingCode,
  sealLinkSecret,
  type PairingTransport,
} from "../src/lib/auth/pairing-channel.ts";
import { inOrder } from "./order.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

const offer = {
  v: 1,
  kind: "link",
  grantee: "0x" + "ab".repeat(20),
  credentialTag: "0x" + "cd".repeat(32),
  recipientPk: "ef".repeat(1216),
};

test("offer: exactly the expected fields, lowercase, a full-size key", () => {
  assert.deepEqual(parseLinkOffer(offer), offer);
  assert.deepEqual(parseLinkOffer({ ...offer, extra: "dropped", label: "Someone's laptop" }), offer);
  for (const change of [
    { v: 2 },
    { kind: "make-main" },
    { grantee: offer.grantee.toUpperCase().replace("0X", "0x") },
    { grantee: "0x" + "ab".repeat(19) },
    { credentialTag: "0x" + "cd".repeat(31) },
    { recipientPk: "ef".repeat(1215) },
    { recipientPk: "EF".repeat(1216) },
  ]) {
    assert.equal(parseLinkOffer({ ...offer, ...change }), null, JSON.stringify(Object.keys(change)));
  }
  assert.equal(parseLinkOffer(null), null);
  assert.equal(parseLinkOffer([offer]), null);
});

test("answer: a sealed box object, nothing else", () => {
  const sealed = { v: 2, enc: "00", ct: "00" };
  assert.deepEqual(parseLinkAnswer({ v: 1, kind: "link", sealed }), { v: 1, kind: "link", sealed });
  assert.equal(parseLinkAnswer({ v: 1, kind: "link", sealed: "x" }), null);
  assert.equal(parseLinkAnswer({ v: 1, kind: "link" }), null);
  assert.equal(parseLinkAnswer({ v: 1, kind: "other", sealed }), null);
});

// ---------------------------------------------------------------------------
// Both halves
// ---------------------------------------------------------------------------

const PARENT = "0x" + "12".repeat(20);
const MAIN = "0x" + "34".repeat(20);
const SEED = "56".repeat(32);

const laptop: LinkingPasskey = {
  address: "0x" + "9A".repeat(20),
  privateKey: "0x" + "01".repeat(32),
  prfSecret: "02".repeat(32),
  credentialId: "AAECAwQFBgcICQ",
  attachment: "platform",
  handleKind: "added",
};

interface Mailbox extends PairingTransport {
  log: string[];
  /** Resolves a read of `slot` only once this settles - so the run is deterministic. */
  hold?: Promise<unknown>;
  tamper?: (slot: string, box: string) => string;
}

function mailbox(): Mailbox {
  const slots = new Map<string, string>();
  const m: Mailbox = {
    log: [],
    async post(id, slot, box) {
      // As the server mailbox reads through `httpPairingTransport`: a second answer is
      // told apart, any other repeat reads as expired.
      if (slots.has(`${id}/${slot}`)) throw slot === "answer" ? new PairingAnsweredError() : new PairingExpiredError();
      m.log.push(`post:${slot}`);
      slots.set(`${id}/${slot}`, box);
    },
    async read(id, slot) {
      if (slot === "answer") await m.hold;
      const box = slots.get(`${id}/${slot}`) ?? null;
      return box && m.tamper ? m.tamper(slot, box) : box;
    },
  };
  return m;
}

/** Run the new device; when it shows its code, run the main as the person would. */
function linkBothSides(
  m: Mailbox,
  main: Partial<Parameters<typeof runApproveDeviceLink>[2]> = {},
  newSide: { signIn?: () => Promise<void>; settled?: { finished: boolean } } = {},
) {
  const calls: string[] = [];
  const signedIn: Array<{ parent: string; seed: string; listedAt?: number }> = [];
  let mainDone: Promise<void> = Promise.resolve();
  let shown!: () => void;
  const codeShown = new Promise<void>((r) => (shown = r));
  // A main that fails leaves the new device waiting out the code; end it then.
  const stop = new AbortController();
  const newDevice = runLinkThisDevice(
    {
      signal: stop.signal,
      onCode: ({ typed }) => {
        calls.push("code-shown");
        mainDone = (async () => {
          const { code, offer: read } = await readPairingOffer(typed, { apiBase: "", transport: m });
          assert.equal(read.kind, "link");
          const got = read as LinkOffer;
          calls.push(`offer:${got.grantee}`);
          await runApproveDeviceLink(code, got, {
            apiBase: "",
            parent: PARENT,
            self: MAIN,
            seed: SEED,
            transport: m,
            grant: async (grantee) => {
              m.log.push(`grant:${grantee}`);
            },
            revoke: async (grantee) => {
              m.log.push(`revoke:${grantee}`);
            },
            ...main,
          });
        })();
        m.hold = mainDone.catch(() => stop.abort());
        shown();
      },
    },
    {
      apiBase: "",
      transport: m,
      passkey: async () => laptop,
      signIn: async (_account, secret) => {
        await newSide.signIn?.();
        calls.push("signed-in");
        signedIn.push(secret);
      },
      settle: async () => {
        calls.push("settled");
        return newSide.settled;
      },
    },
  );
  return { newDevice, main: async () => { await codeShown; return mainDone; }, calls, signedIn };
}

test("link: the new device signs in with exactly what the main sealed for it, after the grant", async () => {
  const m = mailbox();
  const run = linkBothSides(m);
  await run.newDevice;
  await run.main();
  // The seed in the one form every reader compares against (`0x`, lower case: `openLinkSecret`).
  assert.deepEqual(run.signedIn, [{ parent: PARENT, seed: `0x${SEED}` }]);
  assert.deepEqual(m.log, ["post:offer", `grant:${laptop.address.toLowerCase()}`, "post:answer"]);
  assert.deepEqual(run.calls, ["code-shown", `offer:${laptop.address.toLowerCase()}`, "signed-in", "settled"]);
});

test("link (5b4b-2 PR 3a): the block the main's add was listed at rides sealed in the answer; a link not settled says so", async () => {
  const m = mailbox();
  const run = linkBothSides(
    m,
    {
      grant: async (grantee) => {
        m.log.push(`grant:${grantee}`);
        return { listedAt: 41_234_567 };
      },
    },
    { settled: { finished: false } },
  );
  assert.deepEqual(await run.newDevice, { finished: false });
  await run.main();
  assert.deepEqual(run.signedIn, [{ parent: PARENT, seed: `0x${SEED}`, listedAt: 41_234_567 }]);
  // The Kernel's grant gives none, and a settle that says nothing is a finished link.
  const k = mailbox();
  const kernel = linkBothSides(k);
  assert.deepEqual(await kernel.newDevice, { finished: true });
  await kernel.main();
  assert.equal("listedAt" in kernel.signedIn[0]!, false);
});

test("store (5b4b-2 PR 3a): the Safe link signs in through the listing-anchored check only, never the Kernel's sign-in", () => {
  const link = body(STORE, "async function linkThisDevice(");
  assert.match(link, /if \(ACCOUNT_STACK === "safe"\) \{\n\s+return runLinkThisDevice\(opts, \{ apiBase, signIn: _linkSignInSafe, settle: _settleLinkedPasskeySafe \}\);\n\s+\}/);
  inOrder(link, 'if (ACCOUNT_STACK === "safe")', "_loginAddedPasskey(", "before the Kernel's sign-in");
  const safe = body(STORE, "async function _linkSignInSafe(");
  // Rule 2: no block = an answer that cannot be checked; refused before any read or write.
  const refuse = safe.indexOf("if (!isListedAt(secret.listedAt)) throw new Error(LINK_CODE_UNKNOWN);");
  assert.ok(refuse > 0 && refuse < safe.indexOf("_busy = true;"), "refused before the sign-in starts");
  // The check up to the commit is one function, shared with the one press's switch (5b4b-3 PR 3b rule 6.2).
  const check = body(STORE, "async function _safeCarriedCheck(");
  // Rule 5: the secrets are checked against the listing read's own ring first, then no earlier than it.
  assert.match(check, /if \(first\) \{\n\s+first = false;\n\s+return state\.ring;\n\s+\}\n\s+return m\.readSafeRingAnchor\(reader, parent, state\.block\);/);
  assert.match(check, /unchecked: \(\) => new LinkAnswerRefusedError\("unchecked"\)/);
  assert.match(check, /return m\.runSafeLinkSignIn\(await _safeHost\(\), account, \{ account: parent, identitySeed: secret\.seed, listedAt \}, \{/);
  assert.match(safe, /const commit = await _safeCarriedCheck\(account, secret, listedAt\);\n\s+await _commitSafePasskey\(account, commit, "signin"\);/);
  for (const b of [safe, check]) {
    assert.doesNotMatch(b, /_loginAddedPasskey|_checkLinkAnswer\(|secret\.chain|raiseFloor/, "nothing of the Kernel's; the answer's chain is never kept; listedAt never floors");
  }
  // Q3 (sign-off change 4): a failed sign-in keeps the pairing passkey; a committed one drops it BEFORE any record can
  // be written - which is why the Safe sign-in needs no record check.
  const run = body(read("../src/lib/auth/device-link.ts"), "export async function runLinkThisDevice(");
  assert.match(run, /await deps\.signIn\(account, secret\);\n(\s+\/\/[^\n]*\n)*\s+writePairingCredential\(null\);\n\s+return \(await \(deps\.settle \?\? settleLinkedPasskey\)\(/);
});

test("link: an answer that was not sealed under this code is refused, and nothing is kept", async () => {
  const m = mailbox();
  const other = pairingChannel(parsePairingCode("0".repeat(26))!);
  const forged = await other.seal("answer", { v: 1, kind: "link", sealed: { v: 2, enc: "00", ct: "00" } });
  m.tamper = (slot, box) => (slot === "answer" ? forged : box);
  const run = linkBothSides(m);
  await assert.rejects(run.newDevice, { message: LINK_CODE_UNKNOWN });
  assert.deepEqual(run.signedIn, []);
  assert.ok(!run.calls.includes("settled"));
});

test("link: right code, but the seed sealed to anyone else's key - refused in the same words", async () => {
  const m = mailbox();
  let signedIn = false;
  const run = runLinkThisDevice(
    {
      onCode: ({ typed }) => {
        m.hold = (async () => {
          const ch = pairingChannel(parsePairingCode(typed)!);
          const stranger = newPairingRecipient();
          const sealed = await sealLinkSecret(stranger.publicKeyHex, { parent: PARENT, seed: SEED }, { id: ch.id, grantee: laptop.address });
          await m.post(ch.id, "answer", await ch.seal("answer", { v: 1, kind: "link", sealed }));
        })();
      },
    },
    { apiBase: "", transport: m, passkey: async () => laptop, signIn: async () => { signedIn = true; } },
  );
  await assert.rejects(run, { message: LINK_CODE_UNKNOWN });
  assert.equal(signedIn, false);
});

test("link: a refused sign-in keeps nothing", async () => {
  const run = linkBothSides(mailbox(), {}, {
    signIn: async () => {
      throw new Error("This device was removed from the account");
    },
  });
  await assert.rejects(run.newDevice, /removed/);
  assert.deepEqual(run.signedIn, []);
  assert.ok(!run.calls.includes("settled"));
});

test("main: no answer when the grant is refused; never a grant to itself", async () => {
  const m = mailbox();
  const run = linkBothSides(m, {
    grant: async () => {
      throw new Error("This account already has 10 added passkeys. Remove one first.");
    },
  });
  // The new device would wait out the code; stop it once the main has failed.
  await assert.rejects(run.main(), /already has 10/);
  assert.deepEqual(m.log, ["post:offer"]);

  const m2 = mailbox();
  const run2 = linkBothSides(m2, { self: laptop.address });
  await assert.rejects(run2.main(), /from this device/);
  assert.deepEqual(m2.log, ["post:offer"]);
  await assert.rejects(run.newDevice, { name: "AbortError" });
  await assert.rejects(run2.newDevice, { name: "AbortError" });
});

test("main: an answer that certainly never arrived takes its grant back; one that may have, does not", async () => {
  const real = { ...offer, recipientPk: newPairingRecipient().publicKeyHex };
  const offerFor = async () => {
    const m = mailbox();
    const one = newPairingCode();
    const ch = pairingChannel(one);
    await m.post(ch.id, "offer", await ch.seal("offer", real));
    return { m, one };
  };
  for (const [error, revokes, message] of [
    [new PairingExpiredError(), true, "The other device's code expired before it could finish. Nothing was linked - start again there."],
    [new PairingAnsweredError(), true, LINK_ANSWERED_ELSEWHERE],
    [new Error("offline"), false, "Couldn't reach the other device. Try again - if it still doesn't finish linking, remove it from Your passkeys."],
  ] as const) {
    const { m, one } = await offerFor();
    const log: string[] = [];
    const run = runApproveDeviceLink(one, real as LinkOffer, {
      apiBase: "",
      parent: PARENT,
      self: MAIN,
      seed: SEED,
      transport: { ...m, post: async () => { throw error; } },
      grant: async (g) => void log.push(`grant:${g}`),
      revoke: async (g) => void log.push(`revoke:${g}`),
    });
    await assert.rejects(run, { message });
    assert.deepEqual(log, revokes ? [`grant:${offer.grantee}`, `revoke:${offer.grantee}`] : [`grant:${offer.grantee}`]);
  }
});

test("main: Approve again after a lost reply - the answer on the code is read back: ours is never taken back, someone else's is (double tap)", async () => {
  // A tap's answer POST either lands with its reply lost ("lost"), never reaches the mailbox ("dropped"), or goes as
  // the mailbox answers it ("plain": a second answer meets 409 exists). The person taps Approve again on the same code.
  const real = { ...offer, recipientPk: newPairingRecipient().publicKeyHex };
  const scripted = (m: Mailbox, plan: Array<"lost" | "dropped" | "plain">, readFails = false): PairingTransport => ({
    ...m,
    post: async (id, slot, box) => {
      const step = slot === "answer" ? (plan.shift() ?? "plain") : "plain";
      if (step === "dropped") throw new Error("offline");
      await m.post(id, slot, box);
      if (step === "lost") throw new Error("offline");
    },
    read: async (id, slot) => {
      if (readFails) throw new Error("offline");
      return m.read(id, slot);
    },
  });
  const opened = async () => {
    const m = mailbox();
    const code = newPairingCode();
    const ch = pairingChannel(code);
    await m.post(ch.id, "offer", await ch.seal("offer", real));
    return { m, code, ch };
  };
  const approve = async (transport: PairingTransport, code: Uint8Array, log: string[], parent = PARENT) =>
    runApproveDeviceLink(code, real as LinkOffer, {
      apiBase: "",
      parent,
      self: MAIN,
      seed: SEED,
      transport,
      grant: async (g) => void log.push(`grant:${g}`),
      revoke: async (g) => void log.push(`revoke:${g}`),
    });
  const MAYBE = LINK_MAYBE_DELIVERED;

  const twice = [`grant:${offer.grantee}`, `grant:${offer.grantee}`];

  // Landed, reply lost: the second tap meets our own answer - the other device has it.
  {
    const { m, code } = await opened();
    const t = scripted(m, ["lost"]);
    const log: string[] = [];
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await approve(t, code, log);
    assert.deepEqual(log, twice, "done, and no revoke: the new device holds the account");
  }

  // Answered at once, then the same code entered again: its answer reads back as ours - done, never revoked.
  {
    const { m, code } = await opened();
    const t = scripted(m, []);
    const log: string[] = [];
    await approve(t, code, log);
    await approve(t, code, log);
    assert.deepEqual(log, twice);
  }

  // Another account in this tab (signed out and in again), same code: the answer there was sealed for the first
  // account, so to this one it is someone else's - warned, and its own grant taken back.
  {
    const { m, code } = await opened();
    const t = scripted(m, ["lost"]);
    const log: string[] = [];
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await assert.rejects(approve(t, code, log, "0x" + "78".repeat(20)), { message: LINK_ANSWERED_ELSEWHERE });
    assert.deepEqual(log, [...twice, `revoke:${offer.grantee}`]);
  }

  // The pairing ends between the refused POST and the read-back ("gone" is a string, as a box is), or the slot
  // reads empty: unread - the answer there may be ours, so nothing is taken back.
  for (const unread of ["gone", null] as const) {
    const { m, code } = await opened();
    const t: PairingTransport = { ...scripted(m, ["lost"]), read: async () => unread };
    const log: string[] = [];
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await assert.rejects(approve(t, code, log), { message: LINK_ANSWERED_UNCHECKED }, String(unread));
    assert.deepEqual(log, twice, String(unread));
  }

  // Never landed; someone else answered meanwhile: the second tap reads THEIR answer back - as before, revoked + warned.
  {
    const { m, code, ch } = await opened();
    const t = scripted(m, ["dropped"]);
    const log: string[] = [];
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await m.post(ch.id, "answer", await ch.seal("answer", { v: 1, kind: "link", sealed: { someone: "else" } }));
    await assert.rejects(approve(t, code, log), { message: LINK_ANSWERED_ELSEWHERE });
    assert.deepEqual(log, [...twice, `revoke:${offer.grantee}`]);
  }

  // Three taps, two unknown outcomes, either order: the answer there is whichever landed - ours either way.
  for (const plan of [["dropped", "lost"], ["lost", "dropped"]] as const) {
    const { m, code } = await opened();
    const t = scripted(m, [...plan]);
    const log: string[] = [];
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await approve(t, code, log);
    assert.ok(!log.some((l) => l.startsWith("revoke")), plan.join(","));
  }

  // The answer cannot be read back: it may be ours - nothing taken back, and the person is warned.
  {
    const { m, code } = await opened();
    const t = scripted(m, ["lost"], true);
    const log: string[] = [];
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await assert.rejects(approve(t, code, log), { message: LINK_ANSWERED_UNCHECKED });
    assert.deepEqual(log, twice);
  }

  // Unknown, then the code expired: our first answer may still have linked it.
  {
    const code = newPairingCode();
    const errors = [new Error("offline"), new PairingExpiredError()];
    const log: string[] = [];
    const t: PairingTransport = { ...mailbox(), post: async () => { throw errors.shift(); } };
    await assert.rejects(approve(t, code, log), { message: MAYBE });
    await assert.rejects(approve(t, code, log), { message: LINK_EXPIRED_MAYBE_LINKED });
    assert.deepEqual(log, [`grant:${offer.grantee}`, `grant:${offer.grantee}`]);
  }

  // A refusal is certain: nothing from here is on the code, so tapping again is refused and taken back the same way.
  {
    const code = newPairingCode();
    const log: string[] = [];
    const t: PairingTransport = { ...mailbox(), post: async () => { throw new PairingExpiredError(); } };
    const EXPIRED = "The other device's code expired before it could finish. Nothing was linked - start again there.";
    await assert.rejects(approve(t, code, log), { message: EXPIRED });
    await assert.rejects(approve(t, code, log), { message: EXPIRED });
    assert.deepEqual(log, [`grant:${offer.grantee}`, `revoke:${offer.grantee}`, `grant:${offer.grantee}`, `revoke:${offer.grantee}`]);
  }

  // Another code this tab never posted to: "answered" is still someone else, and its grant is still taken back.
  {
    const code = newPairingCode();
    const log: string[] = [];
    const t: PairingTransport = { ...mailbox(), post: async () => { throw new PairingAnsweredError(); } };
    await assert.rejects(approve(t, code, log), { message: LINK_ANSWERED_ELSEWHERE });
    assert.deepEqual(log, [`grant:${offer.grantee}`, `revoke:${offer.grantee}`]);
  }
});

test("two phones, one code: the first answer is the one the new device opens; the second phone says so and takes its grant back", async () => {
  const m = mailbox();
  const OTHER_PARENT = "0x" + "78".repeat(20);
  const OTHER_SEED = "9a".repeat(32);
  const signedIn: Array<{ parent: string; seed: string }> = [];
  const phone = (parent: string, seed: string, self: string, code: Uint8Array, got: LinkOffer) =>
    runApproveDeviceLink(code, got, {
      apiBase: "",
      parent,
      self,
      seed,
      transport: m,
      grant: async (g) => void m.log.push(`grant:${parent}:${g}`),
      revoke: async (g) => void m.log.push(`revoke:${parent}:${g}`),
    });
  let second!: Promise<void>;
  await runLinkThisDevice(
    {
      onCode: ({ typed }) => {
        const both = (async () => {
          const { code, offer: got } = await readPairingOffer(typed, { apiBase: "", transport: m });
          await phone(OTHER_PARENT, OTHER_SEED, "0x" + "bc".repeat(20), code, got as LinkOffer);
          second = phone(PARENT, SEED, MAIN, code, got as LinkOffer);
          await second.catch(() => {});
        })();
        m.hold = both;
      },
    },
    {
      apiBase: "",
      transport: m,
      passkey: async () => laptop,
      signIn: async (_account, secret) => void signedIn.push(secret),
      settle: async () => {},
    },
  );
  assert.deepEqual(signedIn, [{ parent: OTHER_PARENT, seed: `0x${OTHER_SEED}` }]);
  await assert.rejects(second, { message: LINK_ANSWERED_ELSEWHERE });
  const g = laptop.address.toLowerCase();
  assert.deepEqual(m.log, [
    "post:offer",
    `grant:${OTHER_PARENT}:${g}`,
    "post:answer",
    `grant:${PARENT}:${g}`,
    `revoke:${PARENT}:${g}`,
  ]);
});

test("main: a code that is not ours, expired, or carries something else is refused before any confirm", async () => {
  const m = mailbox();
  await assert.rejects(readPairingOffer("not a code", { apiBase: "", transport: m }), { message: LINK_CODE_UNREADABLE });
  await assert.rejects(readPairingOffer("0".repeat(26), { apiBase: "", transport: m }), PairingExpiredError);
  await assert.rejects(readPairingOffer("0".repeat(26), { apiBase: "", transport: { ...m, read: async () => "gone" } }), PairingExpiredError);
  const one = newPairingCode();
  const ch = pairingChannel(one);
  await m.post(ch.id, "offer", await ch.seal("offer", { ...offer, kind: "make-main" }));
  await assert.rejects(readPairingOffer(formatPairingCode(one), { apiBase: "", transport: m }), { message: LINK_CODE_UNKNOWN });
  const two = newPairingCode();
  await m.post(pairingChannel(two).id, "offer", "AAAA");
  await assert.rejects(readPairingOffer(formatPairingCode(two), { apiBase: "", transport: m }), { message: LINK_CODE_UNKNOWN });
});

test("new device: cancelling while waiting signs in to nothing", async () => {
  const ac = new AbortController();
  const m = mailbox();
  m.hold = new Promise(() => {});
  let signedIn = false;
  const run = runLinkThisDevice(
    { onCode: () => queueMicrotask(() => ac.abort()), signal: ac.signal },
    {
      apiBase: "",
      transport: { ...m, read: async (id, slot) => (slot === "answer" ? null : m.read(id, slot)) },
      passkey: async () => laptop,
      signIn: async () => {
        signedIn = true;
      },
    },
  );
  await assert.rejects(run, { name: "AbortError" });
  assert.equal(signedIn, false);
});

// ---------------------------------------------------------------------------
// The auth store and the screens
// ---------------------------------------------------------------------------

const STORE = read("../src/lib/auth/auth-store.svelte.ts");
function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} must exist`);
  return src.slice(start, src.indexOf("\n}\n", start));
}

test("store: a passkey sheet every time on the main; the new device never links while signed in", () => {
  const fresh = body(STORE, "async function _freshMainPasskey(");
  assert.match(fresh, /if \(_kind !== "passkey" \|\| _deviceRole \|\| !_seedAddress\) throw new MainPasskeyRequiredError\(\);/);
  // With the key already in memory there is no silent path: it asks again and checks the answer.
  assert.match(fresh, /\} else \{\s*const pinned = await _pinnedForThisSignIn\(\);\s*const material = await restorePasskeyAccount\(\{ retryDiscoverable: false \}\)\.catch\(\(e\) => \{\s*throw asCeremonyCancel\(e\);\s*\}\);\s*if \(material\.address\.toLowerCase\(\) !== _seedAddress\.toLowerCase\(\)\)/);
  assert.doesNotMatch(fresh, /ensureOrganiserUnlock/);
  const approve = body(STORE, "async function approveDeviceLink(");
  inOrder(approve, "await _freshMainPasskey();", "runApproveDeviceLink");
  assert.match(body(STORE, "async function linkThisDevice("), /if \(isConnected\) throw new Error/);
});

test("new device: the answer's secrets are checked against the account's key ring BEFORE anything is kept, and only the checked chain is stored", () => {
  const link = body(STORE, "async function linkThisDevice(");
  const check = link.indexOf("const chain = await _checkLinkAnswer(secret);");
  assert.ok(check > 0, "checked");
  assert.ok(check < link.indexOf("await storeLockedChain("), "before the chain is stored");
  assert.ok(check < link.indexOf("await _loginAddedPasskey("), "before the sign-in keeps the seed");
  assert.match(link, /await storeLockedChain\(account\.address\.toLowerCase\(\), secret\.parent, chain, account\.keys\.seedKek\);/);
  assert.doesNotMatch(link, /secret\.chain/, "the answer's own chain is never stored");
  // The anchor on the account's own chain, the ring checked against its own bytes.
  const helper = body(STORE, "async function _checkLinkAnswer(");
  assert.match(helper, /readAnchor: \(\) => _readRingAnchorByStack\(secret\.parent\.toLowerCase\(\)\), fetchRing: fetchKeyRing/);
});

test("new device: a reload asks for the same passkey; only its id is kept, and a decline never opens a second sheet", () => {
  const LINK = read("../src/lib/auth/device-link.ts");
  const b = body(LINK, "export async function pairingPasskey(");
  assert.match(b, /retryDiscoverable: false,\s*credential: passkeyHandleOnThisOrigin\(pending\.credentialId, pending\.provider\)/);
  assert.match(b, /catch \(e\) \{[\s\S]*?writePairingCredential\(null\);\s*throw asCeremonyCancel\(e\);/);
  const write = body(LINK, "function writePairingCredential(");
  assert.match(write, /sessionStorage/);
  assert.doesNotMatch(write, /localStorage|prf|privateKey/i);
});

const LINK_ANOTHER = read("../src/lib/components/passkeys/LinkAnotherDevice.svelte");
const LINK_THIS = read("../src/lib/components/passkeys/LinkThisDevice.svelte");

test("main screen: WoCo's scanner only, one code at a time, no camera until asked, nothing from the other device on the confirm", () => {
  assert.match(LINK_ANOTHER, /if \(data\.trim\(\)\.toLowerCase\(\)\.startsWith\("woco-pair:"\)\) void use\(data\);/);
  assert.match(LINK_ANOTHER, /if \(stage !== "scan" \|\| inFlight\) return;\s*inFlight = true;/);
  assert.match(LINK_ANOTHER, /const loadCamera = \(\) => import\("\.\.\/\.\.\/scanner\/QrCamera\.svelte"\);/);
  assert.doesNotMatch(LINK_ANOTHER, /^\s*import\s+QrCamera/m);
  assert.match(LINK_ANOTHER, /\{#if camera\}/);
  const markup = LINK_ANOTHER.slice(LINK_ANOTHER.indexOf("</script>"));
  assert.doesNotMatch(markup, /\{[^}]*(pending|offer)[^}]*\}/);
  assert.doesNotMatch(LINK_ANOTHER + LINK_THIS, /href=/);
});

test("both screens show the account's address: the phone what it seals, the new device what it signed in to", () => {
  // The phone: its own account, the parent `approveDeviceLink` seals - never anything the other device wrote.
  assert.match(LINK_ANOTHER, /import \{ shortRef \} from "\.\.\/\.\.\/campaign\/referral-capture\.js";/);
  assert.match(LINK_ANOTHER, /const account = \$derived\(auth\.parent \? shortRef\(auth\.parent\.toLowerCase\(\)\) : null\);/);
  assert.match(body(STORE, "async function approveDeviceLink("), /const parent = _parent\?\.toLowerCase\(\);[\s\S]*runApproveDeviceLink\(code, offer, \{\s*apiBase,\s*parent,/);
  const another = LINK_ANOTHER.slice(LINK_ANOTHER.indexOf("</script>"));
  const confirm = another.slice(another.indexOf("Add this device to your account?"));
  assert.match(confirm, /^Add this device to your account\?<\/p>\s*\{#if account\}<p>Your account: \{accountName \? `\$\{accountName\} - ` : ""\}\{account\}<\/p>\{\/if\}/);
  assert.match(another, /"Added\. Finish on the other device\."/);
  assert.match(another, /\{#if !gaveKeys && account\}<p>The other device should say it joined \{account\}\.<\/p>\{\/if\}/);

  // The new device: the parent its sign-in committed (`_loginAddedPasskey` sets it from the opened answer).
  assert.match(LINK_THIS, /stage = finished \? "done" : "unfinished";\s*void name\(auth\.parent\);/);
  assert.match(body(STORE, "async function _loginAddedPasskey("), /const parent = start\.parent\.toLowerCase\(\);[\s\S]*_parent = parent;/);
  // Safe: the account the sign-in commits is the opened answer's parent, the one the listing was read for.
  assert.match(body(STORE, "async function _safeCarriedCheck("), /const parent = secret\.parent\.toLowerCase\(\);\n\s+return m\.runSafeLinkSignIn\(await _safeHost\(\), account, \{ account: parent,/);
  assert.match(body(STORE, "async function _linkSignInSafe("), /const commit = await _safeCarriedCheck\(account, secret, listedAt\);\n\s+await _commitSafePasskey\(account, commit, "signin"\);/);
  // Not finished (Safe): never the "on your account" words; the same address check, and Try again.
  const unfinished = LINK_THIS.slice(LINK_THIS.indexOf('{:else if stage === "unfinished"}'), LINK_THIS.lastIndexOf("{:else}"));
  assert.doesNotMatch(unfinished, /is on your account|can do everything/);
  assert.match(unfinished.replace(/\s+/g, " "), /this passkey works on this device only\. WoCo finishes it the next time you use your passkey here\./);
  assert.match(unfinished, /\{#if joinedLabel\}<p class="muted">If that isn't the account on your phone, remove this device from your phone now\.<\/p>\{\/if\}/);
  assert.match(unfinished, /onclick=\{finish\}/);
  assert.match(LINK_THIS, /if \(await auth\.finishLinkedPasskey\(\)\) stage = "done";/);
  assert.match(LINK_THIS, /if \(parent\) joinedLabel = joinedAccountLabel\(parent\);/);
  assert.ok(!/getProfile|displayName/.test(LINK_THIS), "the new device never shows the joined account's name (#936 review)");
  const done = LINK_THIS.slice(LINK_THIS.lastIndexOf("{:else}"));
  assert.match(done.replace(/\s+/g, " "), /This device is on your account\{joinedLabel \? `, \$\{joinedLabel\}` : ""\}\. It signs in/);
  assert.match(done, /\{#if joinedLabel\}<p class="muted">If that isn't the account on your phone, remove this device from your phone now\.<\/p>\{\/if\}/);
});

test("new device screen: leaving it ends the wait; a signed-in device is not offered a link", () => {
  assert.match(LINK_THIS, /\$effect\(\(\) => \(\) => controller\?\.abort\(\)\);/);
  // Not while the link settles either (signed in from the commit, the stage still "linking").
  assert.match(LINK_THIS, /\{#if auth\.isConnected && stage !== "done" && stage !== "unfinished" && stage !== "linking"\}/);
  // Your passkeys carries the same Try again while the mark stands (nothing on the Kernel: the getter is false there).
  const notice = read("../src/lib/components/passkeys/FinishLinkNotice.svelte");
  assert.match(notice, /\{#if auth\.linkUnfinished\}/);
  assert.match(notice, /await auth\.finishLinkedPasskey\(\)/);
  // Sign-off change 1: what a link step says to a signed-in person shows where they are - Your passkeys (the
  // approver's panel is there) and the link screen's unfinished stage - never only in the login sheet's slot.
  assert.match(notice, /\{#if auth\.linkNotice\}\n\s+<div class="note" role="alert">\n\s+<p>\{auth\.linkNotice\}<\/p>\n\s+<button class="btn btn--ghost" onclick=\{auth\.dismissLinkNotice\}>OK<\/button>/);
  const unfinishedStage = LINK_THIS.slice(LINK_THIS.indexOf('{:else if stage === "unfinished"}'), LINK_THIS.lastIndexOf("{:else}"));
  assert.match(unfinishedStage, /\{#if auth\.linkNotice\}<p class="err" role="alert">\{auth\.linkNotice\}<\/p>\{\/if\}/);
  assert.match(read("../src/lib/components/passkeys/YourPasskeys.svelte"), /<FinishLinkNotice \/>/);
  assert.match(read("../src/lib/router/router.svelte.ts"), /if \(path === "\/link"\) return \{ route: "link"/);
  assert.match(read("../src/AttendeeApp.svelte"), /const loadLinkThisDevice = \(\) => import\("\.\/lib\/components\/passkeys\/LinkThisDevice\.svelte"\);/);
});

test("linking has its own screens, each loaded only when opened", () => {
  const your = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.doesNotMatch(your, /^\s*import\s+LinkAnotherDevice/m);
  assert.match(your, /const loadLinkAnotherDevice = \(\) => import\("\.\/LinkAnotherDevice\.svelte"\);/);
});

test("sign-in sheet: the link entry closes the sheet and opens its own screen", () => {
  assert.match(read("../src/lib/components/auth/PasskeyLogin.svelte"), /\{#if onlink\}/);
  assert.match(read("../src/lib/components/auth/LoginModal.svelte"), /onlink=\{\(\) => \{ close\(\); navigate\("\/link"\); \}\}/);
});

test("the joined account is the short address, never a name (#936)", async () => {
  const { joinedAccountLabel } = await import("../src/lib/components/passkeys/joined-label.ts");
  assert.equal(joinedAccountLabel("0xC2B9DFE0B326586202EF617A0635066869591038"), "0xc2b9…1038");
});
