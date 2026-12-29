/**
 * The one-off ticket keys of version 3 (`lib/ledger3-mint/keys.ts`): the same ones whenever the same
 * order asks, none at all unless they can be made again, and nothing on disk or in a backup that opens
 * a ticket by itself.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeAddress, hexlify } from "ethers";
import { makeStoreDir } from "../src/lib/marketing/persist.js";

const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "woco-mint-keys-"));
process.chdir(root);
after(() => process.chdir(cwd));
const DIR = join(root, ".data", "no-backup", "ledger3-mint-seeds");
const { forgetHalfWritten, forgetMintKeys, KEYS_OLD_MS, makeMintKeyFolder, openMintKeys, orderKeys, mintSeedSecretProblem, mintSeedSecretSet, mintSeedsHealth, MintKeysError } = await import("../src/lib/ledger3-mint/keys.js");

const SECRET = "5e".repeat(32);
const CONTRACT = { chainId: 8453, address: "0x8F5794FE12067930D7DE07Da5d0E71d5D98D30b8" };
const EVENT = "0x" + "e1".repeat(32);
let n = 0;
const order = (over: object = {}) => ({ id: `cs_test_mintkeys${String(++n).padStart(4, "0")}`, contract: CONTRACT, onChainEventId: EVENT, quantity: 3, ...over });
const addresses = (o: Parameters<typeof orderKeys>[0]) => orderKeys(o).map((k) => computeAddress(hexlify(k)));
const file = (id: string) => join(DIR, `${id}.json`);
const refusal = (o: Parameters<typeof orderKeys>[0]) => {
  try { orderKeys(o); } catch (err) { assert.ok(err instanceof MintKeysError); return [err.again, err.message] as const; }
  return assert.fail("gave keys");
};
beforeEach(() => { process.env.LEDGER3_MINT_SEED_SECRET = SECRET; });

test("its folder is made at boot, for its owner alone, and only where it is needed; one that cannot be made says so", () => {
  makeMintKeyFolder(false);
  assert.equal(existsSync(join(root, ".data")), false);
  makeMintKeyFolder(true);
  assert.equal(statSync(DIR).mode & 0o777, 0o700);
  const file = join(root, "a-file");
  writeFileSync(file, "");
  assert.equal(makeStoreDir(join(file, "x"), "test-dir"), false);
  assert.equal(makeStoreDir(join(root, ".data", "y"), "test-dir"), true);
});

test("a server that sells on another ledger is green without the secret, one that needs it is red", () => {
  delete process.env.LEDGER3_MINT_SEED_SECRET;
  assert.deepEqual(mintSeedsHealth(false), { ok: true, secretFp: null, open: 0, oldestAgeMs: null, unreadable: 0, otherSecret: 0 });
  assert.equal(mintSeedsHealth(true).ok, false);
});

test("the same order gets the same keys, each ticket and each order its own", () => {
  const a = order();
  const first = addresses(a);
  assert.deepEqual(addresses(a), first);
  assert.deepEqual(addresses({ ...a, contract: { ...CONTRACT, address: CONTRACT.address.toLowerCase() }, onChainEventId: EVENT.toUpperCase().replace("0X", "0x") }), first);
  assert.equal(new Set([...first, ...addresses(order())]).size, 6);
});

test("each order's value is its own, so the environment's secret alone makes no key", () => {
  const salts = [order(), order(), order()].map((o) => { orderKeys(o); return JSON.parse(readFileSync(file(o.id), "utf-8")).salt as string; });
  assert.ok(salts.every((s) => /^[0-9a-f]{64}$/.test(s)));
  assert.equal(new Set(salts).size, 3);
});

test("the derivation is fixed: a build that changed it could not finish an order the last one began", () => {
  const o = { ...order(), id: "cs_test_vector000001", quantity: 2 };
  mkdirSync(DIR, { recursive: true });
  orderKeys({ ...o });
  const seed = JSON.parse(readFileSync(file(o.id), "utf-8"));
  writeFileSync(file(o.id), JSON.stringify({ ...seed, salt: "a5".repeat(32) }));
  assert.deepEqual(addresses(o), VECTOR);
});

test("what is on disk opens nothing by itself, and says which secret it needs", () => {
  const o = order();
  const keys = orderKeys(o).map((k) => Buffer.from(k).toString("hex"));
  const raw = readFileSync(file(o.id), "utf-8");
  for (const secret of [...keys, SECRET, ...addresses(o).map((x) => x.slice(2).toLowerCase())]) assert.ok(!raw.toLowerCase().includes(secret));
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["at", "chainId", "id", "ledger", "onChainEventId", "quantity", "salt", "secretFp", "v"]);
  const before = addresses(o);
  // The value alone, under another secret, is refused rather than making other keys.
  process.env.LEDGER3_MINT_SEED_SECRET = "6f".repeat(32);
  assert.deepEqual(refusal(o), [false, "the order's ticket keys were made under another LEDGER3_MINT_SEED_SECRET"]);
  process.env.LEDGER3_MINT_SEED_SECRET = "0x" + SECRET.toUpperCase();
  assert.deepEqual(addresses(o), before, "one secret, however it is written");
});

test("no value on disk, no keys; it may be asked again", () => {
  chmodSync(DIR, 0o500);
  const o = order();
  try {
    assert.deepEqual(refusal(o), [true, "the order's ticket keys could not be saved"]);
  } finally {
    chmodSync(DIR, 0o700);
  }
  assert.equal(existsSync(file(o.id)), false);
  assert.equal(orderKeys(o).length, 3);
});

test("written, but its folder could not be synced: no keys, and the value is not left behind", () => {
  const o = order();
  // Files can still be made in it; it cannot be opened.
  chmodSync(DIR, 0o300);
  try {
    assert.deepEqual(refusal(o), [true, "the order's ticket keys could not be saved"]);
  } finally {
    chmodSync(DIR, 0o700);
  }
  assert.equal(existsSync(file(o.id)), false);
});

test("an order signed for already never gets new keys, and says that it had some", () => {
  const o = order();
  const begun = (x: Parameters<typeof orderKeys>[0], mustExist?: boolean) => {
    try { orderKeys(x, mustExist); } catch (err) { return [(err as InstanceType<typeof MintKeysError>).begun, (err as Error).message] as const; }
    return assert.fail("gave keys");
  };
  assert.deepEqual(begun(o, true), [true, "the order's ticket keys are gone"]);
  assert.equal(existsSync(file(o.id)), false);
  const made = addresses(o);
  assert.deepEqual(orderKeys(o, true).map((k) => computeAddress(hexlify(k))), made);
  // A value that is there and cannot be used: tickets may exist under it.
  assert.equal(begun({ ...o, quantity: 2 })[0], true);
  process.env.LEDGER3_MINT_SEED_SECRET = "6f".repeat(32);
  assert.equal(begun(o)[0], true);
  writeFileSync(file(o.id), "{");
  assert.equal(begun(o)[0], true);
  // None there: nothing was ever sent with it.
  delete process.env.LEDGER3_MINT_SEED_SECRET;
  assert.deepEqual([begun(order())[0], begun(order(), true)[0]], [false, true]);
  forgetMintKeys(o.id);
});

test("forgetting takes the one order's value and nothing else; what is listed never holds a value", () => {
  const [a, b] = [order(), order()];
  const lost = addresses(a);
  orderKeys(b);
  assert.deepEqual(openMintKeys().find((k) => k.id === a.id), { id: a.id, chainId: 8453, ledger: CONTRACT.address.toLowerCase(), onChainEventId: EVENT, at: JSON.parse(readFileSync(file(a.id), "utf-8")).at });
  assert.equal(forgetMintKeys(a.id), true);
  assert.deepEqual([existsSync(file(a.id)), existsSync(file(b.id)), openMintKeys().some((k) => k.id === a.id)], [false, true, false]);
  assert.equal(forgetMintKeys(a.id), true, "gone is gone");
  for (const bad of ["../../revoked-sessions", `../ledger3-mint-seeds/${b.id}`, ""]) assert.equal(forgetMintKeys(bad), false);
  assert.ok(existsSync(file(b.id)));
  assert.notDeepEqual(addresses(a), lost, "nobody can make them again");
  chmodSync(DIR, 0o500);
  try { assert.equal(forgetMintKeys(b.id), false); } finally { chmodSync(DIR, 0o700); }
  forgetMintKeys(a.id);
  forgetMintKeys(b.id);
});

test("a value cut off while it was written is cleared after an hour, a write in hand and every whole one kept", () => {
  const o = order();
  orderKeys(o);
  const half = join(DIR, `${order().id}.json.tmp`), now = Date.now();
  writeFileSync(half, "{");
  forgetHalfWritten(now + 59 * 60_000);
  assert.ok(existsSync(half));
  forgetHalfWritten(now + 61 * 60_000);
  assert.deepEqual([existsSync(half), existsSync(file(o.id))], [false, true]);
  forgetMintKeys(o.id);
});

test("a value for another mint, or one that cannot be read, is never used or written over", () => {
  const o = order();
  orderKeys(o);
  for (const other of [{ quantity: 2 }, { onChainEventId: "0x" + "e2".repeat(32) }, { contract: { ...CONTRACT, chainId: 84532 } }, { contract: { ...CONTRACT, address: "0x" + "1".repeat(40) } }]) {
    assert.deepEqual(refusal({ ...o, ...other }), [false, "the order's ticket keys were made for another mint"]);
  }
  for (const bad of ["", "{", "null", JSON.stringify({ ...JSON.parse(readFileSync(file(o.id), "utf-8")), salt: "00" })]) {
    writeFileSync(file(o.id), bad);
    assert.deepEqual(refusal(o), [false, "the order's ticket keys are unreadable"]);
    assert.equal(readFileSync(file(o.id), "utf-8"), bad);
  }
  writeFileSync(file(o.id), "{}");
  assert.equal(mintSeedsHealth(false).unreadable, 1);
});

test("an order that is not a checkout session, or empty, gets nothing and writes nothing", () => {
  const before = readdirSync(DIR).length;
  for (const bad of [{ id: "../../revoked-sessions" }, { id: "cs_test_x/../../../y000000" }, { quantity: 0 }, { quantity: 1.5 }]) assert.equal(refusal(order(bad))[0], false);
  delete process.env.LEDGER3_MINT_SEED_SECRET;
  assert.deepEqual(refusal(order()), [false, "LEDGER3_MINT_SEED_SECRET is not set"]);
  assert.equal(mintSeedSecretSet(), false);
  assert.equal(readdirSync(DIR).length, before);
});

test("boot refuses a secret that is malformed or already another one's", () => {
  const E = (env: Record<string, string>) => mintSeedSecretProblem(env as NodeJS.ProcessEnv);
  assert.equal(E({}), null);
  assert.equal(E({ LEDGER3_MINT_SEED_SECRET: " " }), null);
  assert.equal(E({ LEDGER3_MINT_SEED_SECRET: SECRET, EMAIL_HASH_SECRET: "7a".repeat(32), PATH: "/bin" }), null);
  assert.match(E({ LEDGER3_MINT_SEED_SECRET: "password" })!, /32 random bytes/);
  assert.match(E({ LEDGER3_MINT_SEED_SECRET: SECRET + "00" })!, /32 random bytes/);
  assert.equal(E({ LEDGER3_MINT_SEED_SECRET: SECRET, WOCO_SPONSOR_PRIVATE_KEY: ` 0x${SECRET.toUpperCase()} ` }), "LEDGER3_MINT_SEED_SECRET must not be the same as WOCO_SPONSOR_PRIVATE_KEY");
});

test("health: red without a secret only where it is needed, and when an open order's keys are lost", () => {
  const fresh = readdirSync(DIR);
  for (const f of fresh) writeFileSync(join(DIR, f), readFileSync(join(DIR, "cs_test_vector000001.json"), "utf-8").replace("cs_test_vector000001", f.slice(0, -5)));
  const at = JSON.parse(readFileSync(join(DIR, "cs_test_vector000001.json"), "utf-8")).at;
  const ok = mintSeedsHealth(true, at + 5_000);
  assert.deepEqual([ok.ok, ok.open, ok.oldestAgeMs, ok.unreadable, ok.otherSecret], [true, fresh.length, 5_000, 0, 0]);
  assert.match(ok.secretFp!, /^[0-9a-f]{16}$/);
  assert.equal(mintSeedsHealth(true, at + KEYS_OLD_MS).ok, true);
  assert.match(mintSeedsHealth(true, at + KEYS_OLD_MS + 1).reason!, /hours after it was paid/);
  assert.ok(!SECRET.includes(ok.secretFp!));
  process.env.LEDGER3_MINT_SEED_SECRET = "6f".repeat(32);
  const other = mintSeedsHealth(true, at);
  assert.deepEqual([other.ok, other.otherSecret, other.secretFp === ok.secretFp], [false, fresh.length, false]);
  delete process.env.LEDGER3_MINT_SEED_SECRET;
  assert.match(mintSeedsHealth(true).reason!, /is not set/);
});

const HERE = fileURLToPath(new URL("..", import.meta.url));

test("only the live wiring knows this store: nothing that keeps an order's record may import it", () => {
  const users = execFileSync("grep", ["-rlE", "ledger3-mint/keys|\"\\./keys\\.js\"", join(HERE, "src"), "--include=*.ts"], { encoding: "utf-8" })
    .trim().split("\n").map((f) => f.slice(join(HERE, "src").length + 1)).filter((f) => f !== "lib/ledger3-mint/keys.ts").sort();
  assert.deepEqual(users, ["index.ts", "lib/chain/sponsor-wallet.ts", "lib/ledger3-mint/finish-live.ts", "lib/ledger3-mint/finish.ts", "lib/stripe/fulfilment-live.ts"]);
});

test("a backup carries every other file of .data and none of these", () => {
  const data = mkdtempSync(join(tmpdir(), "woco-backup-src-"));
  const dest = mkdtempSync(join(tmpdir(), "woco-backup-dest-"));
  mkdirSync(join(data, "no-backup", "ledger3-mint-seeds"), { recursive: true });
  mkdirSync(join(data, "ticket-holds", "no-backup"), { recursive: true });
  writeFileSync(join(data, "no-backup", "ledger3-mint-seeds", "cs_test_a.json"), "seed");
  writeFileSync(join(data, "ticket-sales.json"), "{}", { mode: 0o600 });
  writeFileSync(join(data, "ticket-holds", "no-backup", "kept.json"), "{}");
  writeFileSync(join(data, ".hidden"), "x");
  execFileSync("bash", [join(HERE, "scripts", "backup-data.sh")], {
    env: { PATH: process.env.PATH!, HOME: root, TMPDIR: dest, DATA_DIR: data, PROXY_DATA_DIR: "", BACKUP_DEST: join(dest, "out") }, stdio: "pipe",
  });
  const [archive] = readdirSync(join(dest, "out"));
  const files = execFileSync("tar", ["-tzf", join(dest, "out", archive!)], { encoding: "utf-8" }).trim().split("\n").filter((f) => !f.endsWith("/")).sort();
  assert.deepEqual(files, ["MANIFEST.sha256", "snapshot/.hidden", "snapshot/ticket-holds/no-backup/kept.json", "snapshot/ticket-sales.json"]);
  const manifest = execFileSync("tar", ["-xzOf", join(dest, "out", archive!), "MANIFEST.sha256"], { encoding: "utf-8" });
  assert.equal(manifest.trim().split("\n").length, 3);
  assert.match(execFileSync("tar", ["-tvzf", join(dest, "out", archive!)], { encoding: "utf-8" }), /-rw------- .*snapshot\/ticket-sales\.json/);
});

/** From node's own hkdfSync, not from this code: secret 5e.., salt a5.., 48 bytes, mod (n - 1), plus 1. */
const VECTOR = [
  "0xBA000cB4146952fd26efe3541B6204D44917Ce42",
  "0xBA0eb1CE903Bf167E21C911234aEDd4F029a403d",
];
