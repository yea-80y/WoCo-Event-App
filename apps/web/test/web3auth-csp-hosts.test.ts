/**
 * The hosts Web3Auth v11 contacts from OUR document on the email path, allowed by the
 * app's CSP (vite-plugins/csp.ts, a <meta> policy injected into index.html at build,
 * so it travels to every origin that serves the app: gateway.woco-net.com,
 * woco.eth.limo, event pages built from the same index.html).
 *
 * Read from the installed SDK where it names them, so an upgrade that moves the
 * session service (v11 moved its HTTP side to api.web3auth.io/session-service) fails
 * here instead of in a person's sign-in. The pop-up (passwordless page, Google) is a
 * top-level window with its own policy; the auth.web3auth.io frame's own requests
 * (key shares, metadata) run under ITS origin - neither is ours to allow.
 *
 * MUTATION: drop wss://session.web3auth.io from connect-src and the socket test goes red.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { APP_POLICY } from "../vite-plugins/csp.ts";
import { readSdkContaining } from "./sdk-source.ts";

const constants = readSdkContaining("@toruslabs/constants", "const STORAGE_SERVER_SOCKET_URL_MAP = {");
const production = (map: string): string => {
  const block = constants.slice(constants.indexOf(`const ${map} = {`));
  const m = block.match(/\[BUILD_ENV\.PRODUCTION\]: "([^"]+)"/);
  assert.ok(m, `${map} has a production URL`);
  return m[1];
};
const origin = (url: string) => new URL(url).origin;
const allows = (directive: string, source: string) => APP_POLICY[directive]?.includes(source) ?? false;

// v11 also calls citadel from our page: PUT /v1/auth/audit on every social-login start
// and failure, GET /v1/user in getUserInfo() (the email backup's label), and POST
// /v1/auth/session to authorise the stored session - all on api.web3auth.io, pinned below.
test("the session service (HTTP), citadel and the project-config API: allowed in connect-src", () => {
  for (const map of ["STORAGE_SERVER_MAP", "CITADEL_SERVER_MAP", "DASHBOARD_PUBLIC_API_MAP"]) {
    const o = origin(production(map));
    assert.equal(o, "https://api.web3auth.io", map);
    assert.ok(allows("connect-src", o), `${map} -> ${o}`);
  }
});

test("the session socket: both its https polling and its wss upgrade are allowed", () => {
  const socket = origin(production("STORAGE_SERVER_SOCKET_URL_MAP"));
  assert.equal(socket, "https://session.web3auth.io");
  assert.ok(allows("connect-src", socket));
  assert.ok(allows("connect-src", socket.replace("https://", "wss://")));
});

test("the sign-in frame, the modal's assets and the captcha it mounts in our document", () => {
  const auth = readSdkContaining("@web3auth/auth", 'const AUTH_SERVICE_PRODUCTION_URL = "');
  assert.match(auth, /const AUTH_SERVICE_PRODUCTION_URL = "https:\/\/auth\.web3auth\.io";/);
  assert.ok(allows("frame-src", "https://auth.web3auth.io"), "the /v12/frame lives here");
  assert.ok(allows("connect-src", "https://assets.web3auth.io"), "wallet registry");
  assert.ok(allows("img-src", "https://images.web3auth.io"), "login-method icons");
  // The modal's injected stylesheet @imports Inter from Google Fonts.
  assert.ok(allows("style-src", "https://fonts.googleapis.com") && allows("font-src", "https://fonts.gstatic.com"));
  for (const d of ["script-src", "frame-src", "style-src", "connect-src"]) {
    assert.ok(allows(d, "https://hcaptcha.com") && allows(d, "https://*.hcaptcha.com"), `hcaptcha in ${d}`);
  }
  const login = readSdkContaining("@web3auth/modal", "getCombinedConnectionId(authConnectionId, groupedAuthConnectionId) {");
  assert.ok(login.includes("jsx(HCaptcha, {"), "the login screen mounts hCaptcha in our document");
});

test("the wallet frame stays out: ws-embed's load-time prefetch is refused by default-src, and nothing allows its host", () => {
  // 11.5's core imports constants from @web3auth/ws-embed, so ws-embed ships in the
  // sign-in chunk, and its module, as it loads, appends <link rel=prefetch> to the
  // wallet UI's frame. We never open that UI. The prefetch is covered by default-src
  // ('self'), so it is refused before it leaves the page - one CSP line in the console
  // at sign-in, by design. Allowing the host would send a request for nothing.
  const ws = readSdkContaining("@web3auth/ws-embed", 'relList.supports("prefetch")').replace(/\s+/g, " ");
  assert.match(ws, /const \{ url: torusUrl \} = WALLET_URLS_DEFAULT\.production; torusIframeHtml\.href = `\$\{torusUrl\}\/frame`;/);
  assert.match(ws, /torusIframeHtml\.rel = "prefetch";/);
  assert.match(ws, /\[WS_EMBED_BUILD_ENV\.PRODUCTION\]: \{ url: `https:\/\/wallet\.web3auth\.io\/\$\{addedVersion\}`,/);
  assert.deepEqual(APP_POLICY["default-src"], ["'self'"]);
  for (const [directive, sources] of Object.entries(APP_POLICY)) {
    assert.ok(!sources.some((s) => s.includes("wallet.web3auth.io")), `${directive} allows the wallet frame`);
  }
});

test("Segment stays off: disableAnalytics turns off the ONE analytics object every connector is handed", () => {
  const core = readSdkContaining("@web3auth/no-modal", "var AuthConnector = class extends BaseConnector").replace(/\s+/g, " ");
  assert.match(core, /this\.analytics = new Analytics\(\); if \(options\.disableAnalytics\) this\.analytics\.disable\(\);/);
  assert.match(core, /const config = \{ projectConfig, coreOptions: this\.coreOptions, analytics: this\.analytics \};/);
  assert.match(core, /return \(\{ projectConfig, coreOptions, analytics \}\) => \{ const connectorSettings = \{\};/);
  const a = readSdkContaining("@web3auth/no-modal", 'from "@segment/analytics-next"').replace(/\s+/g, " ");
  for (const method of ["init()", "async identify(userId, traits)", "async track(event, properties)"]) {
    assert.ok(a.includes(`${method} { if (!this.enabled) return;`), method);
  }
});

test("Segment stays out: analytics disabled, so its hosts are not allowed", () => {
  for (const d of ["script-src", "connect-src"]) {
    assert.ok(!(APP_POLICY[d] ?? []).some((s) => s.includes("segment")), d);
  }
});
