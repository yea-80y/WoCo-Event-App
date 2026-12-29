/**
 * The organiser key's wiring (ledger2). The helper and the publish screen declare
 * `$state` or import the auth store, which Node cannot load, so the wiring is checked by
 * SOURCE SCAN: the binding is made from the CURRENT account secret, the key is zeroed and
 * never stored, and every on-chain registration carries the binding.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = new URL("../src/", import.meta.url).pathname;
const code = (p: string) =>
  readFileSync(SRC + p, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/\/\/.*$/gm, "");

test("the key comes from the current account secret, after the organiser unlock, and is zeroed", () => {
  const helper = code("lib/auth/organiser-key.ts");
  assert.match(helper, /await auth\.ensureOrganiserUnlock\(\)/);
  assert.match(helper, /auth\.getAccountSecrets\(\{ toSeal: true \}\)/, "not the CONFIRMED current generation");
  assert.match(helper, /deriveOrganiserKey\(secrets\.current\)/);
  assert.match(helper, /signOrganiserKeyBinding\(key, parent, secrets\.gen\)/);
  // Where the ledger keeps one key per account, an owner names it: this ledger, this chain, this generation, this key.
  assert.match(helper, /if \(!ledger\) return binding;/);
  assert.match(
    helper,
    /auth\.signOrganiserKeyAsOwner\(\{\s*chainId: LEDGER_CHAIN_ID, ledger: ledger\.address\.toLowerCase\(\), gen: secrets\.gen, key: key\.address,?\s*\}\)/,
  );
  assert.match(helper, /return \{ \.\.\.binding, ownerSig \};/);
  assert.match(helper, /key\.privateKey\.fill\(0\)/, "the key outlives the binding");
  // Never another signer, never stored.
  assert.doesNotMatch(helper, /getContentFeedSigner|ensureIssuingKey|getIdentitySeed|localStorage|indexedDB|sessionStorage/);
  // Lazy: the derivation code loads on use, not with the page.
  assert.match(helper, /await Promise\.all\(\[\s*import\("@woco\/shared\/crypto\/organiser-key"\)/);
});

test("the registration request carries the binding to register-on-chain", () => {
  const api = code("lib/api/events.ts");
  const fn = api.slice(api.indexOf("export async function registerSeriesOnChain"));
  assert.match(fn.slice(0, 1200), /organiserKeyBinding\?: OrganiserKeyBindingV1/);
  assert.match(fn.slice(0, 1200), /\{ seriesId, \.\.\.\(organiserKeyBinding \? \{ organiserKeyBinding \} : \{\}\) \}/);
});

test("publish makes the binding once and passes it to every series it registers", () => {
  const publish = code("lib/creator/events/PublishButton.svelte");
  assert.match(publish, /import \{ confirmForOrganiserKey, organiserKeyBinding \} from "\.\.\/\.\.\/auth\/organiser-key\.js"/);
  const reg = publish.slice(publish.indexOf("async function registerAndFinalise"));
  assert.match(reg, /const keyBinding = await organiserKeyBinding\(\)/);
  const calls = [...publish.matchAll(/registerSeriesOnChain\(([^)]*)\)/g)].map((m) => m[1]!);
  assert.ok(calls.length > 0, "no registration call found");
  for (const args of calls) assert.match(args, /keyBinding/, `a registration without the binding: ${args}`);
});

test("the owner's confirm is asked for at the tap, on both ways into a registration", () => {
  const publish = code("lib/creator/events/PublishButton.svelte");
  const first = publish.slice(publish.indexOf("async function handlePublish"), publish.indexOf("async function registerAndFinalise"));
  const confirm = first.indexOf("if (hasPaidSeries) await confirmForOrganiserKey();");
  assert.ok(confirm > first.indexOf("auth.ensureAccountSetup("), "asked before the account is set up");
  assert.ok(confirm < first.indexOf("noticeLetsPublish()"), "asked after work a tap does not outlive");
  const retry = publish.slice(publish.indexOf("async function handleRetryRegistration"));
  assert.match(retry, /await confirmForOrganiserKey\(\);\s*if \(await registerAndFinalise\(\)\)/);
  assert.match(code("lib/auth/organiser-key.ts"), /if \(await ledgerWithAccountKeys\(\)\) await auth\.ensureOwnerUnlock\(\);/);
});

test("the event's key is read back from the chain before its id goes into the feed", () => {
  const publish = code("lib/creator/events/PublishButton.svelte");
  const reg = publish.slice(publish.indexOf("async function registerAndFinalise"));
  const check = reg.indexOf("if (keyBinding?.ownerSig) await requireOwnKeyOnChain(onChainEventId, { organiser: auth.parent!, key: keyBinding.key });");
  assert.ok(check > reg.indexOf("await registerSeriesOnChain("), "not read back");
  assert.ok(check < reg.indexOf("pendingFeed = eventFeed"), "the feed names the event before its key was checked");
});

test("the owner's confirm ends with the key in hand or stops; the signature itself never opens a sheet", () => {
  const store = code("lib/auth/auth-store.svelte.ts");
  const fn = (name: string) => { const at = store.indexOf(`async function ${name}(`); return store.slice(at, store.indexOf("\n}", at)); };
  const unlock = fn("ensureOwnerUnlock");
  assert.match(unlock, /await ensureOrganiserUnlock\(\{ holderKey: true \}\);\s*if \(_ownerKeyHex\(\)\) return;/);
  assert.match(unlock, /if \(_kind === "web3auth"\) throw _web3authKeyMissing\(\);/);
  assert.match(unlock, /if \(_kind === "passkey"\) throw new ShownError\(_organiserLockedMessage\(\)\);/);
  const sign = fn("signOrganiserKeyAsOwner");
  assert.match(sign, /if \(!a \|\| a\.account !== parent\) throw/);
  assert.doesNotMatch(sign, /ensure|_freshMainPasskey|authenticatePasskey/);
});

test("both key movers ask for a ledger with a key per event, never for any ledger", () => {
  for (const f of ["lib/keyring/account-keys.ts", "lib/keyring/rotate-live.ts"]) {
    const s = code(f);
    assert.match(s, /const deployment = await ledgerWithEventKeys\(\)/, f);
    assert.doesNotMatch(s, /ownLedger2Deployment/, f);
  }
});

test("the dashboard reads a ticket ledger of any version, and only a ticket ledger", () => {
  assert.match(code("lib/creator/dashboard/browser-orders-live.ts"), /return isTicketLedger\(ledger\.version\) && ledgerChain\(ledger\.chainId\) !== null/);
});

test("the cancel screen signs and offers only what can still be cancelled, and goes on without a refused signature", () => {
  const s = code("lib/creator/events/CancelEventPanel.svelte");
  assert.match(s, /const chainLeft = \$derived\(event\.cancelledAt && ledger2 \? seriesLeftToCancel\(ledger2\) : \[\]\)/);
  assert.match(s, /const open = view \? seriesLeftToCancel\(view\) : \[\]/);
  assert.match(s, /SIGNED_REFUSALS = new Set\(\[[^\]]*"sales_closed"/);
});
