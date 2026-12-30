/**
 * What a visitor to an organiser's website or a single event's page downloads: no login code, and no
 * more than it needs. Both are really built here, because what ships is decided by the bundler.
 *
 * MUTATION: take signedOut() out of either config, or import anything of the login
 * from a website's code, and a case goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { build, type Rollup } from "vite";
import { signedOut } from "../vite-plugins/signed-out.js";
import { auth } from "../src/lib/auth/signed-out.js";

const web = fileURLToPath(new URL("..", import.meta.url));

/** First script, compressed, in KB. Raise one only for something every visitor needs at once. */
const PAGES = { "vite.multisite.config.ts": 90, "vite.site.config.ts": 70 };

/** All of src/lib/auth that may ship: nobody is signed in, and the buy button's question about it. */
const ACCOUNT_FILES = new Set(["signed-out.ts", "ensure-action.ts", "login-request.svelte.ts"]);

for (const [config, limitKb] of Object.entries(PAGES)) {
  test(`${config}: no login code, no Node stand-ins, and a first script under ${limitKb} KB`, { timeout: 180_000 }, async () => {
    const cwd = process.cwd();
    process.chdir(web);
    const { output } = (await build({ configFile: `${web}${config}`, logLevel: "silent", build: { write: false } }).finally(() => process.chdir(cwd))) as Rollup.RollupOutput;
    const chunks = output.filter((o): o is Rollup.OutputChunk => o.type === "chunk");
    const shipped = chunks.flatMap((c) => Object.entries(c.modules).filter(([, m]) => m.renderedLength > 0).map(([id]) => id));
    assert.ok(shipped.some((id) => id.endsWith("/ClaimButton.svelte")), "the buy button is there");
    assert.deepEqual(shipped.filter((id) => id.includes("/lib/auth/")).map((id) => id.split("/lib/auth/")[1]).filter((f) => !ACCOUNT_FILES.has(f)), []);
    for (const never of [/@web3auth|@walletconnect|@metamask|@zerodev|permissionless/, /node-polyfills|crypto-browserify/]) {
      assert.deepEqual(shipped.filter((id) => never.test(id)), [], String(never));
    }
    const kb = gzipSync(chunks.find((c) => c.isEntry)!.code).length / 1024;
    assert.ok(kb < limitKb, `${kb.toFixed(1)} KB`);
  });
}

test("on those pages nobody is signed in, and nothing can be signed", async () => {
  assert.deepEqual([auth.isAuthenticated, auth.isConnected, auth.hasSession, auth.parent, auth.sessionAddress], [false, false, false, null, null]);
  assert.equal(await auth.signRequest(), null);
  assert.equal(await auth.ensureSession(), false);
  assert.equal(await auth.getAccountSecrets(), null);
});

/** Runs the check a build ends with over one shipped module. */
function check(id: string, code: string): string | null {
  const { generateBundle } = signedOut() as unknown as { generateBundle: (this: unknown, o: unknown, b: unknown) => void };
  const standIn = `${web}src/lib/auth/signed-out.ts`;
  try {
    generateBundle.call(
      { getModuleInfo: () => ({ importedIds: [standIn], code }), error: (m: string) => { throw new Error(m); } },
      {},
      { "a.js": { type: "chunk", fileName: "a.js", modules: { [id]: { renderedLength: 1 } } } },
    );
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

test("a build stops when a page asks for more of the account than there is, or carries the login store", () => {
  assert.equal(check("/x/src/a.ts", "if (auth.isAuthenticated) go(auth.parent)"), null);
  assert.match(check("/x/src/a.ts", "auth.isAuthenticated; auth.unlockEverything()")!, /auth\.unlockEverything \(a\.ts\)/);
  assert.match(check(`${web}src/lib/auth/auth-store.svelte.ts`, "")!, /carries the login store/);
});
