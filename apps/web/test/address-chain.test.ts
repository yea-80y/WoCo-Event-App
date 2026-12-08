/**
 * Every screen that shows the account address names the account chain beside it (owner decision 2026-12-08): the
 * same address on another chain is an account nobody has deployed, which its FIRST owner key takes.
 *
 * MUTATION: drop the label from any of the three screens, or hard-code a chain name, and a test goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACCOUNT_CHAIN_ID, ACCOUNT_CHAIN_IDS } from "@woco/shared/account/stack";
import { chainName } from "@woco/shared/chain/public-rpc";

const { ADDRESS_CHAIN, addressTitle } = await import("../src/lib/auth/address-chain.ts");
const chain = chainName(ACCOUNT_CHAIN_ID);
const read = (rel: string) => readFileSync(new URL(`../src/lib/${rel}`, import.meta.url), "utf8");

test("the label and the hover text name the account stack's chain", () => {
  assert.ok(chain);
  assert.equal(ADDRESS_CHAIN, `on ${chain}`);
  const a = "0x1111111111111111111111111111111111111111";
  assert.equal(addressTitle(a), `${a} - send funds on ${chain} only`);
});

// address-chain.ts throws at import when the account chain has no name: every stack's chain must have one,
// or the flip would leave the app unable to load (Fable sign-off 2026-12-08).
test("every account stack's chain has a name", () => {
  for (const id of Object.values(ACCOUNT_CHAIN_IDS)) assert.ok(chainName(id), `chain ${id}`);
});

test("the chain name is never written into the module", () => {
  const src = read("auth/address-chain.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(src, /Arbitrum|Base/);
  assert.match(src, /chainName\(ACCOUNT_CHAIN_ID\)/);
});

const SCREENS: Array<[string, RegExp, RegExp]> = [
  // [file, the address element followed by the label, the hover text]
  ["components/profile/ProfilePage.svelte",
    /<span class="addr-text">\{shortAddr\}<\/span>\s*<span class="addr-chain">\{ADDRESS_CHAIN\}<\/span>/,
    /<button class="addr-btn" onclick=\{copyAddress\} title=\{addressTitle\(viewAddress\)\}>/],
  ["components/account/AccountSecurity.svelte",
    /<span class="mono">\{shortAddr\}<\/span>\s*<span class="chain">\{ADDRESS_CHAIN\}<\/span>/,
    /<button class="copy" onclick=\{copyAddress\} title=\{addressTitle\(address\)\}>/],
  ["components/profile/WalletTab.svelte",
    /<span class="identity-mono">\{auth\.parent\.slice\(0, 6\)\}…\{auth\.parent\.slice\(-4\)\}<\/span>\s*<span class="identity-chain">\{ADDRESS_CHAIN\}<\/span>/,
    /title=\{addressTitle\(auth\.parent\)\}/],
  // Its full form is unused today (both callers pass `compact`); if it returns, it says the same.
  ["components/auth/SessionStatus.svelte",
    /\{truncateAddress\(auth\.parent\)\} \{ADDRESS_CHAIN\}/,
    /<span class="address" title=\{addressTitle\(auth\.parent\)\}>/],
];

for (const [file, label, title] of SCREENS) {
  test(`${file}: the chain beside the address, and in its hover text`, () => {
    const src = read(file);
    assert.match(src, label);
    assert.match(src, title);
    assert.doesNotMatch(src, /title=\{(viewAddress|address|auth\.parent)\}/, "no bare address hover left");
  });
}
