/**
 * Everything that decides WHICH key a Web3Auth login returns - pinned, so no change
 * (ours or an SDK upgrade's) can silently move every email account to a new address.
 *
 * The key is the Web3Auth network's answer for (network, clientId, auth connection
 * ids, the person's login), handed back through the auth connector. On WoCo's side
 * that means:
 *  - our options: clientId, web3AuthNetwork, the OTHER-namespace chain, and NOTHING
 *    that selects another key (useSFAKey -> core-kit key, a privateKeyProvider,
 *    custom auth connections / modalConfig, account abstraction, ...): the options
 *    object is pinned WHOLE, so an added option fails here first;
 *  - the SDK's own key path, read from the installed v11 source: the final key is
 *    authInstance.privKey unless useSFAKey; Auth is built from clientId + network +
 *    the non-default connections; logins use the OTHER curve; the default email
 *    connection's ids come from the dashboard project config, combined as
 *    `${grouped}_${id}`; `private_key` returns the key setupProvider was given.
 * All of these were diffed against v10 (modal 10.15.0, no-modal 10.16.0, auth 10.8.0)
 * on 2026-10-10: identical, apart from v11's request-engine rename and audit-only
 * login fields (recordId, loginSource). Diffed again for modal/no-modal 11.5.1 + auth
 * 12.1.0 on 2026-12-29: identical in meaning; the code is ES2022 now (no Babel
 * helpers), the packages ship as chunks (found by content, sdk-source.ts), and Auth
 * gets one more option, `mfaSettings`, which we never set. What did move: auth 12 opens
 * Web3Auth's hosted sign-in at `/v12` (the path is its major version), and that page
 * holds the network's own derivation - server-side, not pinnable here; the sign-in in
 * the PR's test list covers it.
 *
 * MUTATIONS (each went red, then restored): an option added (useSFAKey: true); the
 * network mapping swapped; the chain namespace changed; consent no longer pinned off;
 * a key option slipped into the look (WEB3AUTH_LOOK); a paid whitelabel key or a 2-day session (free-plan guard).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readSdkContaining } from "./sdk-source.ts";
import { inOrder } from "./order.ts";

const mod = await import("@web3auth/modal");
const { web3AuthOptionsFor, WEB3AUTH_SESSION_SECONDS, WEB3AUTH_LOOK, WEB3AUTH_PAID_WHITELABEL_KEYS } = await import("../src/lib/auth/web3auth-config.ts");
const { isWeb3AuthSessionLive } = await import("../src/lib/auth/web3auth-survivor.ts");

const CLIENT = "BPi5_pinned_client_id";

const expected = (web3AuthNetwork: string) => ({
  clientId: CLIENT,
  web3AuthNetwork,
  multiInjectedProviderDiscovery: false,
  disableAnalytics: true,
  chains: [
    {
      chainNamespace: "other",
      chainId: "0x1",
      rpcTarget: "https://rpc.ankr.com/eth",
      displayName: "WoCo recovery key",
      blockExplorerUrl: "https://etherscan.io",
      ticker: "ETH",
      tickerName: "Ethereum",
      logo: "https://web3auth.io/images/web3authlog.png",
    },
  ],
  defaultChainId: "0x1",
  sessionTime: WEB3AUTH_SESSION_SECONDS,
  initialAuthenticationMode: "connect-only",
  uiConfig: { ...WEB3AUTH_LOOK, consentRequired: false },
});

test("the options, whole: mainnet and devnet map to their exact network names, nothing else selects a key", () => {
  assert.deepEqual(web3AuthOptionsFor(mod, CLIENT, "sapphire_mainnet"), expected("sapphire_mainnet"));
  assert.deepEqual(web3AuthOptionsFor(mod, CLIENT, "sapphire_devnet"), expected("sapphire_devnet"));
  assert.equal(mod.WEB3AUTH_NETWORK.SAPPHIRE_MAINNET, "sapphire_mainnet");
  assert.equal(mod.WEB3AUTH_NETWORK.SAPPHIRE_DEVNET, "sapphire_devnet");
  assert.equal(mod.CHAIN_NAMESPACES.OTHER, "other");
});

test("iPhone/iPad redirect options: the SAME options, plus uxMode and nothing else - no key input moves (owner 2026-10-12)", () => {
  for (const network of ["sapphire_mainnet", "sapphire_devnet"] as const) {
    const popup = web3AuthOptionsFor(mod, CLIENT, network);
    const redirect = web3AuthOptionsFor(mod, CLIENT, network, "redirect");
    assert.deepEqual(redirect, { ...expected(network), uiConfig: { ...WEB3AUTH_LOOK, consentRequired: false, uxMode: "redirect" } });
    assert.deepEqual(web3AuthOptionsFor(mod, CLIENT, network, "popup"), popup, "the pop-up options stay byte-identical");
    const { uiConfig: _r, ...redirectKeyInputs } = redirect;
    const { uiConfig: _p, ...popupKeyInputs } = popup;
    assert.deepEqual(redirectKeyInputs, popupKeyInputs, "clientId, network, chain, session: all identical");
    assert.ok(!("useSFAKey" in redirect) && !("privateKeyProvider" in redirect) && !("modalConfig" in redirect));
  }
  assert.equal(mod.UX_MODE.REDIRECT, "redirect");
});

test("SDK: uxMode is transport - the Auth constructor's key inputs are the same object in both modes", () => {
  // The connector adds only replaceUrlOnRedirect + useCoreKitKey (= useSFAKey, never set) to its
  // auth options, then builds Auth from clientId + network + IFRAME + the non-default connections
  // whatever the mode; the default email login's ids come from the same Login.js branch.
  const c = flat(connector);
  assert.match(c, /this\.authOptions = \{ \.\.\.this\.authOptions, replaceUrlOnRedirect: isRedirectResult, useCoreKitKey: this\.coreOptions\.useSFAKey \};/);
  // The redirect leaves from connectWithSocialLogin AFTER the same loginParams/ids are built.
  const social = c.slice(c.indexOf("async connectWithSocialLogin(params) {"), c.indexOf("async accessTokenProvider("));
  inOrder(social, "authConnectionId: providerConfig.authConnectionId", "verifierWindow.redirect(");
});

const connector = readSdkContaining("@web3auth/no-modal", "var AuthConnector = class extends BaseConnector");
const modalUi = readSdkContaining("@web3auth/modal", "getCombinedConnectionId(authConnectionId, groupedAuthConnectionId) {");
const flat = (s: string) => s.replace(/\s+/g, " ");

test("SDK: the final key is the auth session's privKey, the core-kit key only with useSFAKey (which we never set)", () => {
  const body = flat(connector.slice(connector.indexOf("_getFinalPrivKey() {"), connector.indexOf("async connectWithProvider(")));
  assert.match(body, /let finalPrivKey = this\.authInstance\.privKey;/);
  assert.match(body, /if \(this\.coreOptions\.useSFAKey\) \{/);
  assert.match(body, /finalPrivKey = this\.authInstance\.coreKitKey;/);
  assert.ok(!("useSFAKey" in web3AuthOptionsFor(mod, CLIENT, "sapphire_mainnet")));
});

test("SDK: Auth is built from our clientId and network and the non-default connections; logins use the OTHER curve", () => {
  // The whole constructor argument: an option added in an upgrade fails here. `mfaSettings`
  // came with 12.x / 11.5; we set none, so it goes over undefined.
  assert.match(
    flat(connector),
    /this\.authInstance = new Auth\(\{ \.\.\.this\.authOptions, clientId: this\.coreOptions\.clientId, network: this\.coreOptions\.web3AuthNetwork, sdkMode: SDK_MODE\.IFRAME, authConnectionConfig: this\.authConnectionConfig\.filter\(\(x\) => !x\.isDefault\), mfaSettings: this\.coreOptions\.mfaSettings \}\);/,
  );
  assert.ok(!("mfaSettings" in web3AuthOptionsFor(mod, CLIENT, "sapphire_mainnet")));
  assert.match(connector, /this\.loginSettings\.curve = SUPPORTED_KEY_CURVES\.OTHER;/);
  // The OTHER namespace falls to the switch's default: the key goes to a
  // CommonPrivateKeyProvider, never ws-embed (EIP155/Solana only).
  assert.match(flat(connector), /case CHAIN_NAMESPACES\$1\.XRPL: throw [^;]*; default: \{ const \{ CommonPrivateKeyProvider \} = await import\("\.\/base-provider\.js"\)\.then\(\(n\) => n\.t\);/);
  assert.match(flat(connector), /const finalPrivKey = this\._getFinalPrivKey\(\); if \(finalPrivKey\) \{ await this\.privateKeyProvider\.setupProvider\(finalPrivKey, params\.chainId\);/);
});

test("SDK: private_key returns exactly the key setupProvider was given", () => {
  const p = flat(readSdkContaining("@web3auth/no-modal", "var CommonPrivateKeyProvider = class CommonPrivateKeyProvider extends BaseProvider"));
  assert.match(p, /getPrivatekey: async \(\) => \{ if \(!this\.config\.keyExportEnabled\) throw new Error\([^)]*\); return privKey; \}/);
  assert.match(p, /async function getPrivatekeyHandler\(\) \{ return getPrivatekey\(\); \}/);
  assert.match(p, /private_key: getPrivatekeyHandler/);
});

test("SDK: the default email login sends the dashboard's connection ids, combined as grouped_id", () => {
  // 11.5 bundles the modal's UI (Login.js) and its manager into one chunk.
  const ui = flat(modalUi);
  assert.match(
    ui,
    /const connectorConfig = socialLoginsConfig\.loginMethods\[AUTH_CONNECTION\.EMAIL_PASSWORDLESS\]; if \(connectorConfig\.isDefault\) return handleSocialLoginClick\(\{ loginParams: \{ authConnection: AUTH_CONNECTION\.EMAIL_PASSWORDLESS, authConnectionId: connectorConfig\.authConnectionId, groupedAuthConnectionId: connectorConfig\.groupedAuthConnectionId,/,
  );
  assert.match(ui, /getCombinedConnectionId\(authConnectionId, groupedAuthConnectionId\) \{ let id = authConnectionId; if \(groupedAuthConnectionId\) id = `\$\{groupedAuthConnectionId\}_\$\{authConnectionId\}`;/);
});

test("consent_requiring: pinned off in our options, and never read as a live session if it ever appears", () => {
  assert.equal(web3AuthOptionsFor(mod, CLIENT, "sapphire_mainnet").uiConfig.consentRequired, false);
  // App options win over the dashboard's: both merges put ours last, and the second
  // merge's arrays are the source's (@fastify/deepmerge, `mergeArray` -> source).
  const manager = flat(modalUi);
  assert.match(manager, /this\.options\.uiConfig = deepmerge\(cloneDeep\(projectConfig\.whitelabel \|\| \{\}\), this\.options\.uiConfig \|\| \{\}\);/);
  assert.match(manager, /this\.options\.uiConfig = deepmergeReplaceArrays\(projectConfig\.loginModal \|\| \{\}, this\.options\.uiConfig\);/);
  assert.match(manager, /const deepmergeReplaceArrays = createDeepmerge\(\{ mergeArray: \(\) => \(_target, source\) => source \}\);/);
  // Defence in depth: a session waiting on consent is never adopted as signed in.
  const base = { connected: true, cachedConnector: "auth" };
  assert.equal(isWeb3AuthSessionLive({ ...base, status: "consent_requiring" } as never), false);
  assert.equal(isWeb3AuthSessionLive({ ...base, status: "connected" } as never), true);
});

test("the look is display only, and free: pinned literally, no option the Base plan refuses (owner 2026-10-22)", () => {
  // Literal, not WEB3AUTH_LOOK: the whole-object pin above spreads the look, so a
  // key-selecting option slipped into it must fail here.
  assert.deepEqual(WEB3AUTH_LOOK, {
    mode: "dark",
    borderRadiusType: "medium",
    buttonRadiusType: "rounded",
    loginMethodsOrder: ["google", "apple", "facebook", "twitter"],
  });
  // Web3Auth's sign-in frame counts any of these as whitelabelling and the free
  // plan refuses the whole sign-in; a session over 1 day likewise (web3auth-config.ts).
  assert.deepEqual([...WEB3AUTH_PAID_WHITELABEL_KEYS], ["appName", "appUrl", "logoDark", "logoLight", "theme", "tncLink", "privacyPolicy"]);
  for (const uxMode of ["popup", "redirect"] as const) {
    const options = web3AuthOptionsFor(mod, CLIENT, "sapphire_mainnet", uxMode);
    for (const key of WEB3AUTH_PAID_WHITELABEL_KEYS) assert.ok(!(key in options.uiConfig), `${key} is a paid option`);
    assert.ok(options.sessionTime <= 86400, "over 1 day is a paid option");
  }
  // The auth connector hands uiConfig over as whiteLabel - the look of Web3Auth's
  // own sign-in pages, serialised into the pop-up's state beside the login params.
  const c = flat(connector);
  assert.match(c, /const uiConfig = coreOptions\.uiConfig \|\| \{\}; connectorSettings\.whiteLabel = uiConfig;/);
  assert.match(c, /whiteLabel: JSON\.stringify\(this\.authInstance\.options\.whiteLabel\), loginParams: JSON\.stringify\(loginParams\),/);
});
