/**
 * Where the browser reads a chain (src/lib/chain/read-rpc.ts) and the build's override
 * for it (src/lib/chain/rpc-override.ts, also read by vite.config.ts for the CSP).
 *
 * MUTATION: let the override replace the public endpoints instead of going first and
 * "the override goes first" goes red; let a malformed entry through and the parser tests do.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHAIN_RPC_ENV_VAR, chainRpcOverrideOrigins, parseChainRpcOverride } from "../src/lib/chain/rpc-override.js";
import { LEDGER_CHAIN_ID, chainLogRpcs, chainReadRpcUrls, organiserChainRpcs, viemChain } from "../src/lib/chain/read-rpc.js";
import { ACCOUNT_CHAIN_ID } from "@woco/shared/account/stack";
import { APP_POLICY, cspInject, withConnect } from "../vite-plugins/csp.ts";
import { PUBLIC_RPCS, publicRpcOrigins } from "@woco/shared/chain/public-rpc";
import { viemChainOf } from "../src/lib/chain/viem-chains.js";
import { LOG_SCAN_WINDOW } from "@woco/shared/chain/log-windows";

test("the variable's name", () => assert.equal(CHAIN_RPC_ENV_VAR, "VITE_CHAIN_RPC"));

test("parse: <chainId>=<https url>, comma-separated, blanks ignored", () => {
  assert.deepEqual(parseChainRpcOverride(undefined), new Map());
  assert.deepEqual(parseChainRpcOverride("  "), new Map());
  assert.deepEqual(
    parseChainRpcOverride(" 8453=https://base.example/v2/k , 84532=https://sep.example/ ,"),
    new Map([[8453, "https://base.example/v2/k"], [84532, "https://sep.example/"]]),
  );
});

test("parse: a malformed entry refuses (the build stops on it)", () => {
  for (const bad of ["8453", "=https://x.example", "base=https://x.example", "8453=http://x.example", "8453=not a url", "8453=https://a.example,8453=https://b.example", "0=https://x.example", "-1=https://x.example", "8453.5=https://x.example", "08453=https://x.example"]) {
    assert.throws(() => parseChainRpcOverride(bad), undefined, bad);
  }
});

test("parse: a typo that would ship refuses too", () => {
  // Went into the CSP as written (a second directive, a wildcard source), or fetch refuses it.
  for (const [bad, why] of [
    ["8453=https://a;script-src/x", /not a plain host name/],
    ["8453=https://*.example.com/x", /not a plain host name/],
    ["8453=https://user:pw@base.example/x", /user name or password/],
    ["8453=https://user@base.example/x", /user name or password/],
    // 8543 for 8453: a chain no table row names, silently unused at run time.
    ["8543=https://base.example/x", /chain 8543 is not one this build reads/],
    ["1=https://x.example", /chain 1 is not one this build reads/],
  ] as const) {
    assert.throws(() => parseChainRpcOverride(bad), why, bad);
  }
  // No message carries the URL (it may carry a key into the build log): a colon for "=" names the entry's position.
  for (const bad of ["8453:https://base.example/v2/SECRETKEY", "8453=https://a;script-src/SECRETKEY", "8543=https://base.example/SECRETKEY", "8453=https://u:SECRETKEY@base.example/x"]) {
    assert.throws(() => parseChainRpcOverride(`84532=https://ok.example/, ${bad}`), (e: Error) => !e.message.includes("SECRETKEY") && !e.message.includes("base.example"), bad);
  }
  assert.throws(() => parseChainRpcOverride("84532=https://ok.example/,8453:https://x.example/k"), /entry 2 does not start with a chain id/);
  // A port and an upper-case host are fine (the host reads lower-case).
  assert.deepEqual(parseChainRpcOverride("8453=https://Base.Example:8443/v2/k"), new Map([[8453, "https://Base.Example:8443/v2/k"]]));
  assert.deepEqual(chainRpcOverrideOrigins("8453=https://Base.Example:8443/v2/k"), ["https://base.example:8443"]);
});

test("override origins, for the CSP", () => {
  assert.deepEqual(chainRpcOverrideOrigins("8453=https://base.example/v2/k,84532=https://base.example/x"), ["https://base.example"]);
  assert.deepEqual(chainRpcOverrideOrigins(undefined), []);
});

test("the override goes first, then the public endpoints, each once", () => {
  const o = parseChainRpcOverride("8453=https://base.example/k");
  assert.deepEqual(chainReadRpcUrls(8453, o), ["https://base.example/k", "https://mainnet.base.org", "https://base-rpc.publicnode.com"]);
  assert.deepEqual(chainReadRpcUrls(8453, parseChainRpcOverride("8453=https://mainnet.base.org")), ["https://mainnet.base.org", "https://base-rpc.publicnode.com"]);
  assert.deepEqual(chainLogRpcs(8453, o), { window: 50_000, urls: ["https://base.example/k", "https://base-rpc.publicnode.com"] });
  // Another chain's override is never used.
  assert.deepEqual(chainReadRpcUrls(42161, o), ["https://arb1.arbitrum.io/rpc"]);
});

test("no override set (as under the test runner): the public table", () => {
  assert.deepEqual(chainReadRpcUrls(42161), ["https://arb1.arbitrum.io/rpc"]);
  assert.deepEqual(chainLogRpcs(8453), { window: 50_000, urls: ["https://base-rpc.publicnode.com"] });
});

test("a chain with no endpoint: none, and no log source", () => {
  assert.deepEqual(chainReadRpcUrls(1), []);
  assert.equal(chainLogRpcs(1), null);
  const own = new Map([[1, "https://x.example"]]);
  assert.deepEqual(chainReadRpcUrls(1, own), ["https://x.example"]);
  assert.equal(chainLogRpcs(1, own), null);
});

test("the ledger is read on the accounts' chain", () => assert.equal(LEDGER_CHAIN_ID, ACCOUNT_CHAIN_ID));

test("organiser reads on the Kernel's chain: today's endpoints (the Kernel RPC first) and window", async () => {
  // No VITE_ZERODEV_RPC under the test runner: the owner scan's public fallback.
  assert.deepEqual(await organiserChainRpcs(42161), { call: ["https://arb1.arbitrum.io/rpc"], logs: { window: LOG_SCAN_WINDOW, urls: ["https://arb1.arbitrum.io/rpc"] } });
});

test("organiser reads on Base: the table's, logs only where served, never the Kernel RPC", async () => {
  const kernel = async () => ["https://kernel-rpc.example/arb"];
  assert.deepEqual(await organiserChainRpcs(8453, kernel), {
    call: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
    logs: { window: 50_000, urls: ["https://base-rpc.publicnode.com"] },
  });
  assert.deepEqual(await organiserChainRpcs(1, kernel), { call: [], logs: null });
  // ...which stays on its own chain.
  assert.deepEqual(await organiserChainRpcs(42161, kernel), {
    call: ["https://kernel-rpc.example/arb"],
    logs: { window: LOG_SCAN_WINDOW, urls: ["https://kernel-rpc.example/arb"] },
  });
});

const SRC = (p: string) => readFileSync(new URL(p, import.meta.url), "utf-8");

test("the ledger chain is the accounts' chain by name, not by today's value, in one place", () => {
  assert.match(SRC("../../../packages/shared/src/ticket/ledger2.ts"), /export const LEDGER_CHAIN_ID: number = ACCOUNT_CHAIN_ID;/);
  assert.match(SRC("../src/lib/chain/read-rpc.ts"), /export \{ LEDGER_CHAIN_ID \} from "@woco\/shared\/ticket\/ledger2";/);
});

test("organiser reads on the Kernel's chain keep the Kernel RPC first, at every call site", () => {
  // Under the test runner the Kernel list equals the table's row, so only the source tells
  // "ZeroDev first" from "the public endpoint" on live Arbitrum.
  assert.match(SRC("../src/lib/chain/read-rpc.ts"), /kernelUrls: \(\) => Promise<string\[\]> = async \(\) => \(await import\("\.\.\/auth\/owned-accounts-scan\.js"\)\)\.ownerScanRpcUrls\(\),/);
  assert.match(SRC("../src/lib/keyring/organiser-event-scan.ts"), /const \{ logs \} = await organiserChainRpcs\(LEDGER_CHAIN_ID\);/);
  assert.match(SRC("../src/lib/ledger2/organiser-changes-live.ts"), /const \{ call \} = await organiserChainRpcs\(LEDGER_CHAIN_ID\);/);
  assert.match(SRC("../src/lib/creator/seating/organiser-seat-data.ts"), /const \{ logs \} = await \(rpcsOf \?\? readRpc\.organiserChainRpcs\)\(ledger\.chainId\);/);
});

test("the build hands the override's origins to the CSP", () => {
  const cfg = SRC("../vite.config.ts");
  assert.match(cfg, /const chainRpcOrigins = chainRpcOverrideOrigins\(env\[CHAIN_RPC_ENV_VAR\]\)/);
  assert.match(cfg, /cspInject\(\{ connect: chainRpcOrigins \}\)/);
});

test("the website and event-page builds parse the override too (they carry it)", () => {
  for (const f of ["../vite.site.config.ts", "../vite.multisite.config.ts"]) {
    assert.match(SRC(f), /export default defineConfig\(\(\{ mode \}\) => \{\s*parseChainRpcOverride\(loadEnv\(mode, process\.cwd\(\), ''\)\[CHAIN_RPC_ENV_VAR\]\)\s*return config\s*\}\)/, f);
  }
});

test("viem chains: each table chain, with Multicall3; another chain refused", async () => {
  for (const id of [42161, 421614, 8453, 84532]) {
    const c = await viemChain(id);
    assert.equal(c.id, id);
    assert.equal(c.contracts?.multicall3?.address.toLowerCase(), "0xca11bde05977b3631167028862be2a173976ca11");
  }
  await assert.rejects(viemChain(1));
  // Every chain the public table reads has a viem chain, and only those.
  for (const id of Object.keys(PUBLIC_RPCS).map(Number)) assert.equal(viemChainOf(id)?.id, id);
  assert.equal(viemChainOf(1), null);
});

test("viem chains: one map, named imports, loaded lazily by the readers that need it", () => {
  const map = SRC("../src/lib/chain/viem-chains.ts");
  assert.match(map, /^import \{ arbitrum, arbitrumSepolia, base, baseSepolia \} from "viem\/chains";$/m);
  for (const f of ["../src/lib/chain/read-rpc.ts", "../src/lib/creator/dashboard/browser-orders-live.ts"]) {
    assert.doesNotMatch(SRC(f), /from "viem\/chains"|import\("viem\/chains"\)/, f);
  }
  assert.match(SRC("../src/lib/chain/read-rpc.ts"), /\(await import\("\.\/viem-chains\.js"\)\)\.viemChainOf\(chainId\)/);
});

test("the app's CSP allows every public endpoint", () => {
  for (const o of publicRpcOrigins()) assert.ok(APP_POLICY["connect-src"]!.includes(o), o);
});

test("an override's origin joins the app's connect-src, once, without changing the shared policy", () => {
  const p = withConnect(APP_POLICY, ["https://base.example", "https://base.example", "https://arb1.arbitrum.io"]);
  assert.equal(p["connect-src"]!.filter((o) => o === "https://base.example").length, 1);
  assert.equal(p["connect-src"]!.filter((o) => o === "https://arb1.arbitrum.io").length, 1);
  assert.deepEqual(withConnect(APP_POLICY, []), APP_POLICY);
  assert.ok(!APP_POLICY["connect-src"]!.includes("https://base.example"));
});

test("the plugin injects the override's origin into index.html's policy only", () => {
  const plugin = cspInject({ connect: ["https://base.example"] });
  const run = (filename: string) => {
    const t = plugin.transformIndexHtml as { handler: (html: string, ctx: { filename: string }) => Array<{ attrs: { content: string } }> | undefined };
    return t.handler("", { filename })?.[0]?.attrs.content ?? "";
  };
  assert.match(run("/x/index.html"), /connect-src [^;]*https:\/\/base\.example/);
  assert.doesNotMatch(run("/x/verify.html"), /base\.example/);
  const none = cspInject();
  const t = none.transformIndexHtml as { handler: (html: string, ctx: { filename: string }) => Array<{ attrs: { content: string } }> | undefined };
  assert.doesNotMatch(t.handler("", { filename: "/x/index.html" })![0]!.attrs.content, /base\.example/);
});
