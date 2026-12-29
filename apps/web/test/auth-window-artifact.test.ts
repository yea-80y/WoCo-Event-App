/**
 * The built sign-in window (vite.auth.config.ts): the exact bytes that get uploaded,
 * checked against their rules and then RUN, in a sandbox with a scripted browser, so
 * the claim "keys go only to the opener at the allowed origin, once, and the PRF output
 * never" is tested on the artifact rather than on the source.
 *
 * MUTATIONS (each turns this file red):
 *  - widen __AUTH_OPENERS__ or the production target -> "production names exactly its three settings";
 *  - drop a denied channel from the rules, or add one to the source -> "the rules refuse";
 *  - skip the framing / origin / opener check at load -> "a framed or misplaced window does nothing";
 *  - reply to ev.origin or "*" instead of the literal -> "answers go to the literal origin";
 *  - drop the zeroing after postMessage -> "the window's copies are zeroed";
 *  - accept a second request -> "only the first request is answered";
 *  - show the home link in any state but "nothing opened me", or point it from the script ->
 *    "the one link" / "the rules refuse".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createRequire } from "node:module";
import { build } from "vite";
import { acceptPasskeyWindowReply, passkeyAccountKeys, type PasskeyWindowAccountResult } from "@woco/shared";
import { parseRecoveryCode, recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import {
  AUTH_WINDOW_DEV,
  AUTH_WINDOW_PRODUCTION,
  authWindowHome,
  authWindowHtml,
  authWindowProblems,
  authWindowTarget,
  donePageHtml,
} from "../vite-plugins/auth-window.js";

const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP = "https://woco.eth.limo";
const SELF = "https://auth.woco.eth.limo";

async function buildWindow(mode: string): Promise<{ index: string; notFound: string; done: string }> {
  const out = await build({
    configFile: fileURLToPath(new URL("../vite.auth.config.ts", import.meta.url)),
    root: WEB_ROOT,
    mode,
    logLevel: "silent",
    build: { write: false },
  });
  const outputs = (Array.isArray(out) ? out[0] : out) as { output: Array<{ fileName: string; source?: string | Uint8Array }> };
  const file = (name: string) => String(outputs.output.find((o) => o.fileName === name)?.source ?? "");
  return { index: file("index.html"), notFound: file("404.html"), done: file("done.html") };
}

const prod = buildWindow("production");
const dev = buildWindow("dev-window");
/** The kit's one allowed pointing, as the minifier prints it (`KIT_POINT`). */
const KIT = 'document.getElementById("kit").href=URL.createObjectURL(new Blob([t],{type:"text/plain"}))';

test("production names exactly its three settings and passes every rule; the 404 and Done pages have no script", async () => {
  const { index, notFound, done } = await prod;
  assert.deepEqual(AUTH_WINDOW_PRODUCTION, { selfOrigin: SELF, rpId: "auth.woco.eth.limo", openers: [APP], outDir: "dist-auth" });
  assert.deepEqual(authWindowProblems(index, AUTH_WINDOW_PRODUCTION), []);
  assert.match(index, /webrtc 'block'/, "WebRTC is outside connect-src");
  for (const page of [notFound, done]) {
    assert.doesNotMatch(page, /<script/i);
    assert.doesNotMatch(page, /<a\b|<form\b/i, "nothing to tap");
    assert.match(page, /default-src 'none'/);
  }
  assert.equal(done, donePageHtml());
  assert.doesNotMatch(done, /saved/i, "the window cannot know whether anything was saved");
});

test("the dev window is its own target and can never pass as production", async () => {
  // Production is the default: only the one explicit mode builds anything else.
  for (const mode of ["production", "development", "staging", "", "Dev-Window"]) assert.equal(authWindowTarget(mode), AUTH_WINDOW_PRODUCTION, mode);
  assert.equal(authWindowTarget("dev-window"), AUTH_WINDOW_DEV);
  const { index } = await dev;
  assert.equal(AUTH_WINDOW_DEV.outDir, "dist-auth-dev");
  assert.deepEqual(authWindowProblems(index, AUTH_WINDOW_DEV), []);
  const problems = authWindowProblems(index, AUTH_WINDOW_PRODUCTION);
  assert.ok(problems.some((p) => /localhost/.test(p)), problems.join("; "));
  assert.ok(problems.some((p) => /openers/.test(p)), problems.join("; "));
});

test("the rules refuse another channel, a second script, or a CSP that does not pin the bytes", async () => {
  const ok = (await prod).index;
  for (const [channel, code] of [
    ["fetch()", "fetch('/x')"],
    ["localStorage", "localStorage.x=1"],
    ["a wildcard postMessage target", 'opener.postMessage(1,"*")'],
    ["window.name", "window.name='x'"],
    ["dynamic import()", "import('x')"],
    ["the URL fragment", "location.hash"],
    ["WebRTC", "new RTCPeerConnection()"],
    ["window.open()", 'window.open("https://x.example")'],
    ["a navigation", 'location.href="https://x.example"'],
    ["a navigation", 'location="https://x.example"'],
    ["the history API", "history.replaceState(null,'','#x')"],
    ["the opener's location", "opener.location.href"],
    ["a form or link it builds", 'document.createElement("form")'],
    ["a link it points", 'document.getElementById("home").href="https://x.example"'],
    ["a link it points", 'e.href = "https://x.example"'],
    ["a link it points", 'e.setAttribute("href","https://x.example")'],
    ["a link it points", 'home.href += "?k=" + k'],
    ["a link it points", 'home.host = "x.example"'],
    ["a link it points", "home.search ??= k"],
    ["markup it builds", 'main.innerHTML = "<a href=x>"'],
    ["markup it builds", 'main.insertAdjacentHTML("beforeend", "<a>")'],
    ["a click it fires", "home.click()"],
    // The kit's exception is its one literal form, WHOLE: receiver, call and file type (Fable PR 2 R2).
    ["a link it points", 'k.href=URL.createObjectURL(b);home.href="https://x.example"'],
    ["a link it points", "k.href = URL.createObjectURL(b)"],
    ["a navigation", 'location.href=URL.createObjectURL(new Blob([h],{type:"text/html"}))'],
    ["a navigation", 'window.location.href=URL.createObjectURL(new Blob([h],{type:"text/plain"}))'],
    ["a link it points", 'document.getElementById("home").href=URL.createObjectURL(new Blob([t],{type:"text/plain"}))'],
    ["a link it points", 'document.getElementById("done").href=URL.createObjectURL(new Blob([t],{type:"text/plain"}))'],
    ["a link it points", 'document.getElementById("kit").href=URL.createObjectURL(new Blob([t],{type:"text/html"}))'],
  ]) {
    const page = authWindowHtml(`"https://auth.woco.eth.limo";"auth.woco.eth.limo";["https://woco.eth.limo"];${KIT};${code}`, AUTH_WINDOW_PRODUCTION);
    assert.ok(authWindowProblems(page, AUTH_WINDOW_PRODUCTION).some((p) => p.includes(channel)), channel);
  }
  const base = `"https://auth.woco.eth.limo";"auth.woco.eth.limo";["https://woco.eth.limo"];`;
  const kitRule = /point the kit link exactly once/;
  assert.ok(!authWindowProblems(authWindowHtml(`${base}${KIT}`, AUTH_WINDOW_PRODUCTION), AUTH_WINDOW_PRODUCTION).some((p) => kitRule.test(p) || /link it points|navigation/.test(p)));
  assert.ok(authWindowProblems(authWindowHtml(base, AUTH_WINDOW_PRODUCTION), AUTH_WINDOW_PRODUCTION).some((p) => kitRule.test(p)), "no kit link");
  assert.ok(authWindowProblems(authWindowHtml(`${base}${KIT};${KIT}`, AUTH_WINDOW_PRODUCTION), AUTH_WINDOW_PRODUCTION).some((p) => kitRule.test(p)), "a second pointed link");
  assert.ok(authWindowProblems(authWindowHtml(`${base}${KIT.replace("text/plain", "text/html")}`, AUTH_WINDOW_PRODUCTION), AUTH_WINDOW_PRODUCTION).some((p) => kitRule.test(p)), "the kit as a page");
  assert.ok(authWindowProblems(ok.replace("</main>", "<script>1</script></main>"), AUTH_WINDOW_PRODUCTION).length > 0);
  const link = /exactly its three hidden links: the kit, home to https:\/\/woco\.eth\.limo\/, and Done/;
  assert.equal(authWindowHome(AUTH_WINDOW_PRODUCTION), "https://woco.eth.limo/");
  assert.ok(authWindowProblems(ok.replace("</main>", '<a href="https://x.example">x</a></main>'), AUTH_WINDOW_PRODUCTION).some((p) => link.test(p)), "a fourth link");
  assert.ok(authWindowProblems(ok.replace('<a id="done" href="./done.html" hidden>', '<a id="done" href="https://x.example/" hidden>'), AUTH_WINDOW_PRODUCTION).some((p) => link.test(p)), "Done goes elsewhere");
  assert.ok(authWindowProblems(ok.replace('<a id="done" href="./done.html" hidden>', '<a id="done" href="./done.html">'), AUTH_WINDOW_PRODUCTION).some((p) => link.test(p)), "Done shown from the start");
  assert.ok(authWindowProblems(ok.replace('<a id="kit" download="woco-recovery-kit.txt" hidden>', '<a id="kit" href="https://x.example/" hidden>'), AUTH_WINDOW_PRODUCTION).some((p) => link.test(p)), "the kit link pointed in the page");
  assert.ok(authWindowProblems(ok.replace('href="https://woco.eth.limo/"', 'href="https://x.example/"'), AUTH_WINDOW_PRODUCTION).some((p) => link.test(p)), "another target");
  assert.ok(authWindowProblems(ok.replace('href="https://woco.eth.limo/" target="_top" hidden>', 'href="https://woco.eth.limo/" target="_top">'), AUTH_WINDOW_PRODUCTION).some((p) => link.test(p)), "shown from the start");
  assert.ok(authWindowProblems(ok.replace(' target="_top" hidden>', " hidden>"), AUTH_WINDOW_PRODUCTION).some((p) => link.test(p)), "never inside a frame");
  // `#home { display: block }` would beat a plain [hidden] rule and show the link in every state.
  assert.match(ok, /\[hidden\] \{ display: none !important; \}/);
  assert.ok(authWindowProblems(ok.replace(/script-src 'sha256-[^']+'/, "script-src 'sha256-AAAA'"), AUTH_WINDOW_PRODUCTION).some((p) => /CSP/.test(p)));
});

test("the upload script refuses a dev window, and names the contenthash the Safe sets", async () => {
  const upload = createRequire(import.meta.url)("../../../scripts/upload-auth-window.cjs") as {
    windowProblems(index: string, notFound: string, done: string): Promise<string[]>;
    contenthashFor(ref: string): string;
    buildSource(repo: string, run: (args: string[]) => string): { commit: string; dirty: boolean };
  };
  const p = await prod;
  assert.deepEqual(await upload.windowProblems(p.index, p.notFound, p.done), []);
  const d = await upload.windowProblems((await dev).index, p.notFound, p.done);
  assert.ok(d.some((x) => /localhost/.test(x)) && d.some((x) => /openers/.test(x)), d.join("; "));
  assert.ok((await upload.windowProblems(p.index.replace(/script-src 'sha256-[^']+'/, "script-src 'sha256-AAAA'"), p.notFound, p.done)).length > 0);
  assert.ok((await upload.windowProblems(p.index.replace("script-src 'sha256-", "script-src https://x.example 'sha256-"), p.notFound, p.done)).some((x) => /CSP/.test(x)), "an extra script source is refused");
  assert.ok((await upload.windowProblems(p.index, "<script>1</script>", p.done)).length > 0, "a scripted 404 is refused");
  assert.ok((await upload.windowProblems(p.index, p.notFound, p.done.replace("</main>", "<script>1</script></main>"))).some((x) => /done\.html/.test(x)), "a changed Done page is refused");
  assert.ok((await upload.windowProblems(p.index, p.notFound, "")).some((x) => /done\.html/.test(x)), "a missing Done page is refused");
  const git = (out: Record<string, string>) => (args: string[]) => out[args[0]!]!;
  assert.deepEqual(upload.buildSource("/r", git({ "rev-parse": "abc\n", status: "" })), { commit: "abc", dirty: false });
  assert.deepEqual(upload.buildSource("/r", git({ "rev-parse": "abc\n", status: " M x.ts\n" })), { commit: "abc", dirty: true });
  const ref = "ab".repeat(32);
  assert.equal(upload.contenthashFor(ref), `0xe40101fa011b20${ref}`);
  assert.throws(() => upload.contenthashFor("xyz"));
});

// --- a sandbox browser -------------------------------------------------------

interface Posted {
  raw: any;
  clone: any;
  target: string;
}

interface SandboxOpts {
  origin?: string;
  framed?: boolean;
  opener?: boolean;
  credentials: any;
  /** Chrome and Edge: `PasswordCredential` + `credentials.store`. */
  passwordApi?: boolean;
  clipboard?: boolean;
}

function sandbox(html: string, opts: SandboxOpts) {
  const script = /<script>([\s\S]*)<\/script>\s*<\/body>/.exec(html)![1]!;
  const els = new Map<string, any>();
  const el = (id: string) => {
    if (!els.has(id)) {
      // As the HTML ships it.
      const tag = new RegExp(`<\\w+\\b[^>]*\\bid="${id}"[^>]*>`).exec(html)?.[0] ?? "";
      const listeners: Array<{ type: string; f: (ev: any) => void }> = [];
      const fire = (type: string) => {
        let prevented = false;
        for (const l of listeners) if (l.type === type) l.f({ preventDefault: () => (prevented = true) });
        return prevented;
      };
      els.set(id, {
        id, tag, textContent: "", hidden: /\shidden[\s>]/.test(tag), disabled: false, readOnly: /\sreadonly[\s/>]/.test(tag),
        value: "", type: /\stype="([^"]+)"/.exec(tag)?.[1] ?? "", className: "", href: "", onclick: null as null | (() => void),
        addEventListener: (type: string, f: (ev: any) => void) => listeners.push({ type, f }), focus() {},
        click() {
          fire("click");
          this.onclick?.();
        },
        /** A submit, as Enter or the submit button makes one; true when the page kept it from going anywhere. */
        submit: () => fire("submit"),
      });
    }
    return els.get(id);
  };
  // Every way a page can send something: none may ever be called.
  const network: string[] = [];
  const trap = (name: string) =>
    function () {
      network.push(name);
      throw new Error(`network: ${name}`);
    };
  const kits: Blob[] = [];
  class SandboxURL extends URL {
    static override createObjectURL(b: Blob) {
      kits.push(b);
      return `blob:${SELF}/kit-${kits.length}`;
    }
  }
  const stored: any[] = [];
  const copied: string[] = [];
  class PasswordCredential {
    constructor(readonly data: { id: string; password: string; name: string }) {}
  }
  const credentials = opts.passwordApi ? { ...opts.credentials, store: async (c: any) => void stored.push(c.data) } : opts.credentials;
  const posted: Posted[] = [];
  const opener = { postMessage: (raw: any, target: string) => posted.push({ raw, clone: structuredClone(raw), target }) };
  const messageListeners: Array<(ev: any) => void> = [];
  const timers: Array<() => void> = [];
  let closed = false;
  const win: any = {
    opener: opts.opener === false ? null : opener,
    addEventListener: (type: string, f: (ev: any) => void) => type === "message" && messageListeners.push(f),
    close: () => {
      closed = true;
    },
  };
  win.top = opts.framed ? {} : win;
  const context = vm.createContext({
    window: win, document: { getElementById: el }, location: { origin: opts.origin ?? SELF },
    navigator: {
      credentials,
      sendBeacon: trap("sendBeacon"),
      ...(opts.clipboard ? { clipboard: { writeText: async (t: string) => void copied.push(t) } } : {}),
    },
    ...(opts.passwordApi ? { PasswordCredential } : {}),
    fetch: trap("fetch"), XMLHttpRequest: trap("XMLHttpRequest"), WebSocket: trap("WebSocket"), EventSource: trap("EventSource"),
    Image: trap("Image"), Worker: trap("Worker"), RTCPeerConnection: trap("RTCPeerConnection"),
    crypto: globalThis.crypto, TextEncoder, btoa, atob, URL: SandboxURL, Blob,
    performance, Date, DOMException, setTimeout: (f: () => void) => timers.push(f),
  });
  vm.runInContext(script, context);
  return {
    opener, posted, el, timers, closed: () => closed, network, kits, stored, copied,
    send: (data: any, from: { origin?: string; source?: any } = {}) =>
      messageListeners.forEach((f) => f({ origin: from.origin ?? APP, source: from.source ?? opener, data })),
    listening: () => messageListeners.length > 0,
  };
}

const PRF = () => new Uint8Array(32).fill(0xcd);
const RAW_ID = new Uint8Array(20).fill(9);
const assertion = () => ({
  rawId: RAW_ID.slice().buffer,
  authenticatorAttachment: "platform",
  response: { userHandle: null },
  getClientExtensionResults: () => ({ prf: { results: { first: PRF() } } }),
});
const creds = (get: any[] = [], create: any[] = []) => ({ get: async () => get.shift(), create: async () => create.shift() });
const nonce = "N".repeat(22);
const request = (extra: object = {}) => ({ v: 1, type: "request", nonce, action: "signin", ...extra });
/** Until `until` holds, or 10 s: the window's WebCrypto digest runs off the event loop,
 *  so a count of turns is not enough when the whole suite runs at once. */
const settle = async (until: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!until() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};

test("the window says ready to the allowed opener only, then answers one request with the vectors' keys", async () => {
  const s = sandbox((await prod).index, { credentials: creds([assertion()]) });
  assert.deepEqual(s.posted.map((p) => [p.clone, p.target]), [[{ v: 1, type: "ready" }, APP]]);
  s.send(request());
  assert.equal(s.el("asker").textContent, "woco.eth.limo");
  assert.equal(s.el("go").hidden, false);
  s.el("go").click();
  await settle(() => s.posted.length > 1);
  const answer = s.posted[1]!;
  assert.equal(answer.target, APP, "answers go to the literal origin");
  const heard = acceptPasskeyWindowReply({ origin: SELF, source: "w", data: answer.clone }, { win: "w", windowOrigin: SELF, nonce, action: "signin" });
  assert.equal(heard?.kind, "result");
  const keys = (heard as { result: PasskeyWindowAccountResult }).result.keys;
  const want = passkeyAccountKeys(PRF());
  for (const k of Object.keys(want) as Array<keyof typeof want>) assert.deepEqual([...keys[k]], [...want[k]], k);
  assert.ok(!JSON.stringify(s.posted.map((p) => Object.values(p.clone.result?.keys ?? {}).map((v: any) => [...v]))).includes([...PRF()].join(",")), "the PRF output never crosses");
  assert.ok(Object.values(answer.raw.result.keys).every((v: any) => v.every((b: number) => b === 0)), "the window's copies are zeroed");
  assert.equal(s.closed(), true);
});

test("only the first request is answered, and only from the opener at the allowed origin", async () => {
  const s = sandbox((await prod).index, { credentials: creds([assertion(), assertion()]) });
  s.send(request(), { origin: "https://evil.woco.eth.limo" });
  s.send(request(), { source: { someone: "else" } });
  assert.equal(s.el("go").hidden, true, "nothing accepted");
  s.send(request());
  s.send(request({ nonce: "M".repeat(22) }));
  s.el("go").click();
  await settle(() => s.posted.length > 1);
  await settle(() => s.posted.length > 2, 300);
  assert.equal(s.posted.length, 2);
  assert.equal(s.posted[1]!.clone.nonce, nonce);
});

test("a framed or misplaced window does nothing at all", async () => {
  const html = (await prod).index;
  for (const opts of [{ framed: true }, { origin: "https://woco.eth.limo" }, { origin: "https://gateway.woco-net.com" }, { opener: false }]) {
    const s = sandbox(html, { ...opts, credentials: creds() });
    assert.equal(s.posted.length, 0, JSON.stringify(opts));
    assert.equal(s.listening(), false, JSON.stringify(opts));
    assert.equal(s.el("title").textContent, "Open WoCo to sign in");
    assert.match(s.el("line").textContent, /only works when WoCo opens it\. Go to WoCo and tap Sign in\./);
    assert.equal(s.el("home").hidden, false, "nothing to go back to: the link to WoCo shows");
  }
});

test("the one link stays hidden whenever WoCo did open the window", async () => {
  const html = (await prod).index;
  const states: Array<[string, (s: ReturnType<typeof sandbox>) => Promise<void> | void]> = [
    ["waiting", () => {}],
    ["asked", (s) => s.send(request())],
    ["timed out", (s) => s.timers.forEach((f) => f())],
    ["out of step", (s) => s.send(request({ v: 2 }))],
    ["cancelled", (s) => { s.send(request()); s.el("cancel").click(); s.timers.forEach((f) => f()); }],
    ["signed in", async (s) => { s.send(request()); s.el("go").click(); await settle(() => s.posted.length > 1); s.timers.forEach((f) => f()); }],
  ];
  for (const [name, act] of states) {
    const s = sandbox(html, { credentials: creds([assertion()]) });
    await act(s);
    assert.equal(s.el("home").hidden, true, name);
    // The code's links are a code action's only.
    assert.equal(s.el("kit").hidden, true, `${name}: kit`);
    assert.equal(s.el("done").hidden, true, `${name}: done`);
    assert.equal(s.kits.length, 0, `${name}: no kit made`);
  }
});

test("a sign-in's note points a newcomer at Create; every other action keeps the reassurance", async () => {
  const html = (await prod).index;
  assert.match(html, /<p class="note" id="note">Your passkey stays on your device\.<\/p>/);
  for (const action of ["signin", "restore", "create"]) {
    const s = sandbox(html, { credentials: creds() });
    s.send(request(action === "restore" ? { action, credentialId: "A".repeat(16), fallback: false } : { action }));
    assert.equal(s.el("go").hidden, false, action);
    assert.equal(s.el("note").textContent, action === "signin" ? "New to WoCo? Cancel, then create an account." : "", action);
  }
});

test("a request this version does not know is refused readably, with its nonce", async () => {
  const s = sandbox((await prod).index, { credentials: creds() });
  s.send(request({ v: 2 }));
  assert.deepEqual(s.posted[1]!.clone, { v: 1, type: "result", nonce, ok: false, error: { name: "UnsupportedRequest", detail: "version 2" } });
  assert.match(s.el("line").textContent, /out of step/);
});

test("Cancel answers as a cancelled ceremony and closes", async () => {
  const s = sandbox((await prod).index, { credentials: creds() });
  s.send(request());
  s.el("cancel").click();
  assert.deepEqual(s.posted[1]!.clone.error, { name: "NotAllowedError", quick: false });
  assert.equal(s.closed(), true);
});

test("a creation with no PRF value gets its second tap in the window", async () => {
  const created = { ...assertion(), getClientExtensionResults: () => ({ prf: {} }), response: { getAuthenticatorData: () => new Uint8Array(37).buffer } };
  const s = sandbox((await prod).index, { credentials: creds([assertion()], [created]) });
  s.send(request({ action: "create" }));
  s.el("go").click();
  await settle(() => s.el("title").textContent === "One more step");
  assert.equal(s.el("title").textContent, "One more step");
  s.el("go").click();
  await settle(() => s.posted.length > 1);
  assert.equal(s.posted[1]!.clone.ok, true);
});

// --- the recovery code (two doors PR 2) ---------------------------------------------------------------------------

const ACCOUNT = "0x" + "5e".repeat(20);
/** The passkey half of the browser, counting every call: a code action must make none. */
const noPasskeys = () => {
  const calls: string[] = [];
  return {
    calls,
    credentials: {
      get: async () => void calls.push("get"),
      create: async () => void calls.push("create"),
    },
  };
};
const asArrays = (v: unknown) => JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? [...x] : x));
const allText = (s: ReturnType<typeof sandbox>) =>
  ["title", "asker", "line", "codetext", "keepline", "entryline", "save", "copy", "next", "check", "back", "reveal"].map((id) => s.el(id).textContent).join("\n");

test("code-make: a fresh code and its kit, Copy, and an answer only when the code is entered back", async () => {
  const p = noPasskeys();
  const s = sandbox((await prod).index, { credentials: p.credentials, clipboard: true });
  s.send(request({ action: "code-make", account: ACCOUNT, first: "passwords" }));
  assert.equal(s.el("title").textContent, "Your recovery code");
  const code: string = s.el("codetext").textContent;
  assert.match(code, /^WOCO1(-[0-9A-Z]{4}){8}-[0-9A-Z]{2}$/);
  assert.equal(s.el("show").hidden, false);
  // Safari and Firefox: no save API, so no Save button, and entering the code is the filled button's job.
  assert.equal(s.el("save").hidden, true);
  assert.equal(s.el("next").className, "");
  assert.equal(s.el("kit").hidden, false);
  assert.match(s.el("kit").href, /^blob:/);
  assert.equal(s.kits.length, 1);
  const kit = await s.kits[0]!.text();
  assert.equal(kit.split("\n")[0], "WoCo recovery kit v1");
  assert.ok(kit.includes(`Recovery code: ${code}\n`) && kit.includes(`Account: ${ACCOUNT}\n`) && kit.includes("Network: Base\n"), kit);
  assert.match(kit, /under 'Use your recovery code'/);
  assert.doesNotMatch(kit, /https?:|\.eth|\.limo|woco-net/i, "no host name in a file that lives for years");
  s.el("copy").click();
  await settle(() => s.copied.length > 0);
  assert.deepEqual(s.copied, [code]);

  s.el("next").click();
  assert.equal(s.el("show").hidden, true);
  assert.equal(s.el("entry").hidden, false);
  assert.equal(s.el("user").value, ACCOUNT);
  assert.equal(s.el("user").readOnly, true, "one account, one saved entry");
  assert.equal(s.el("pass").type, "password");
  assert.match(s.el("pass").tag, /autocomplete="current-password"/, "never new-password: Safari would put its own password there");
  s.el("reveal").click();
  assert.equal(s.el("pass").type, "text");

  // Mistyped: answered in the window, and nothing leaves it.
  const tries: Array<[string, RegExp]> = [
    ["WOCO1-AAAA", /too short or too long/],
    [code.replace(/^WOCO1/, "WOCO2"), /starts with WOCO1/],
    [code.slice(0, -1) + (code.endsWith("Z") ? "Y" : "Z"), /isn't right/],
    [code.replace(/-/g, "").slice(0, 10) + "U" + code.replace(/-/g, "").slice(11), /isn't right/],
  ];
  for (const [typed, line] of tries) {
    s.el("pass").value = typed;
    assert.equal(s.el("entry").submit(), true, "the form never goes anywhere");
    assert.match(s.el("entryline").textContent, line, typed);
  }
  const { newRecoveryCode } = await import("@woco/shared/crypto/recovery-code");
  s.el("pass").value = newRecoveryCode().code;
  s.el("entry").submit();
  assert.match(s.el("entryline").textContent, /not the code shown above/);
  s.el("go").click();
  await settle(() => s.posted.length > 1, 300);
  assert.equal(s.posted.length, 1, "nothing but ready: Continue is a passkey ceremony's");
  assert.equal(s.el("done").hidden, true, "no Done before the code is checked");

  s.el("pass").value = ` ${code.toLowerCase().replace(/-/g, " ")} `;
  s.el("entry").submit();
  await settle(() => s.posted.length > 1);
  const answer = s.posted[1]!;
  assert.equal(answer.target, APP);
  const heard = acceptPasskeyWindowReply({ origin: SELF, source: "w", data: answer.clone }, { win: "w", windowOrigin: SELF, nonce, action: "code-make" });
  assert.equal(heard?.kind, "result");
  const want = recoveryCodeDoorKeys(parseRecoveryCode(code));
  assert.equal(asArrays((heard as { result: unknown }).result), asArrays({ keys: want }), "the four door keys of THIS code, nothing else");
  assert.ok(Object.values(answer.raw.result.keys).every((v: any) => v.every((b: number) => b === 0)), "the window's copies are zeroed");
  const sent = asArrays(s.posted.map((x) => x.clone));
  const bytes = [...parseRecoveryCode(code)].join(",");
  assert.ok(!sent.includes(code) && !sent.toLowerCase().includes(code.replace(/-/g, "").toLowerCase()) && !sent.includes(bytes), "the code never crosses");

  // Answered: Done takes over, Cancel is gone, and the window stays for the browser's save offer.
  assert.equal(s.el("done").hidden, false);
  assert.equal(s.el("pass").type, "password", "masked again before the page moves on");
  assert.equal(s.el("codetext").textContent, "", "the shown copy is cleared; the field keeps the one a browser saves");
  assert.ok(s.el("pass").value.length > 0);
  assert.equal(s.el("cancel").hidden, true);
  assert.equal(s.el("check").hidden, true);
  s.timers.forEach((f) => f());
  assert.equal(s.closed(), false);
  s.el("entry").submit();
  s.el("cancel").click();
  await settle(() => s.posted.length > 2, 300);
  assert.equal(s.posted.length, 2, "one answer");
  assert.deepEqual(s.network, []);
  assert.deepEqual(p.calls, [], "no passkey ceremony");
  assert.doesNotMatch(allText(s), /\bsaved\b/i, "the window cannot know whether anything was saved");
});

test("code-make on Chrome and Edge: Save stores the code under the account; an organiser's kit comes first", async () => {
  const p = noPasskeys();
  const s = sandbox((await prod).index, { credentials: p.credentials, passwordApi: true });
  s.send(request({ action: "code-make", account: ACCOUNT, first: "kit" }));
  const code: string = s.el("codetext").textContent;
  assert.equal(s.el("save").hidden, false);
  assert.equal(s.el("show").className, "kit-first");
  assert.equal(s.el("next").className, "quiet", "one filled button: the kit");
  assert.match(s.el("keepline").textContent, /^Download your recovery kit/);
  assert.equal(s.el("copy").hidden, false);
  s.el("copy").click();
  assert.equal(s.copied.length, 0, "no clipboard, no copy");
  s.el("save").click();
  await settle(() => s.stored.length > 0);
  // As JSON: the object was made inside the sandbox, with its own Object prototype.
  assert.equal(JSON.stringify(s.stored), JSON.stringify([{ id: ACCOUNT, password: code, name: "WoCo recovery code" }]));
  await settle(() => /choose Save/.test(s.el("keepline").textContent));
  assert.match(s.el("keepline").textContent, /If your browser asked, choose Save/);
  // Back and forth keeps the same code.
  s.el("next").click();
  s.el("back").click();
  assert.equal(s.el("codetext").textContent, code);
  assert.equal(s.kits.length, 1);
  assert.equal(s.posted.length, 1);
  assert.deepEqual(s.network, []);
  assert.deepEqual(p.calls, []);
  assert.doesNotMatch(allText(s), /\bsaved\b/i);
});

test("code-recover: the code, typed or filled, and the username as a hint only when it is an address", async () => {
  const { newRecoveryCode } = await import("@woco/shared/crypto/recovery-code");
  for (const [given, typedUser, hint] of [
    [undefined, ACCOUNT.toUpperCase().replace("0X", "0x"), ACCOUNT],
    [ACCOUNT, ACCOUNT, ACCOUNT],
    [ACCOUNT, "someone@example.com", null],
    [undefined, "", null],
  ] as const) {
    const p = noPasskeys();
    const s = sandbox((await prod).index, { credentials: p.credentials });
    s.send(request({ action: "code-recover", ...(given ? { account: given } : {}) }));
    assert.equal(s.el("title").textContent, "Use your recovery code");
    assert.equal(s.el("entry").hidden, false);
    assert.equal(s.el("show").hidden, true, "no code is shown, and none is made");
    assert.equal(s.kits.length, 0, "no kit");
    assert.equal(s.el("done").hidden, true, "no Done");
    assert.equal(s.el("user").readOnly, false);
    assert.equal(s.el("user").value, given ?? "");
    s.el("pass").value = "WOCO1-AAAA";
    s.el("entry").submit();
    assert.match(s.el("entryline").textContent, /too short or too long/);
    assert.equal(s.posted.length, 1);
    const { code, bytes } = newRecoveryCode();
    s.el("user").value = typedUser;
    s.el("pass").value = code;
    assert.equal(s.el("entry").submit(), true);
    await settle(() => s.posted.length > 1);
    const heard = acceptPasskeyWindowReply({ origin: SELF, source: "w", data: s.posted[1]!.clone }, { win: "w", windowOrigin: SELF, nonce, action: "code-recover" });
    assert.equal(heard?.kind, "result", String(typedUser));
    assert.equal(asArrays((heard as { result: unknown }).result), asArrays({ keys: recoveryCodeDoorKeys(bytes), account: hint }));
    assert.ok(!asArrays(s.posted.map((x) => x.clone)).includes(code));
    assert.ok(Object.values(s.posted[1]!.raw.result.keys).every((v: any) => v.every((b: number) => b === 0)), "the window's copies are zeroed");
    assert.equal(s.el("pass").value, "", "the entry is cleared once answered");
    s.el("pass").value = code;
    s.el("entry").submit();
    await settle(() => s.posted.length > 2, 100);
    assert.equal(s.posted.length, 2, "one answer");
    assert.equal(s.closed(), true);
    assert.deepEqual(s.network, []);
    assert.deepEqual(p.calls, []);
  }
});

test("Cancel before a code is checked answers as a cancel, closes, and ends the screens on a tab that cannot close", async () => {
  const { newRecoveryCode } = await import("@woco/shared/crypto/recovery-code");
  for (const action of ["code-make", "code-recover"]) {
    const s = sandbox((await prod).index, { credentials: noPasskeys().credentials });
    s.send(request(action === "code-make" ? { action, account: ACCOUNT, first: "kit" } : { action }));
    const shown: string = s.el("codetext").textContent;
    assert.equal(s.el("cancel").hidden, false, action);
    s.el("cancel").click();
    assert.deepEqual(s.posted[1]!.clone.error, { name: "NotAllowedError", quick: false }, action);
    assert.equal(s.closed(), true, action);
    // The sandbox's close() leaves the script running, as a tab a script cannot close does (Fable PR 2 R1).
    s.timers.forEach((f) => f());
    for (const id of ["show", "next", "entry", "back"]) assert.equal(s.el(id).hidden, true, `${action}: ${id}`);
    assert.equal(s.el("codetext").textContent, "", `${action}: no code left on the tab`);
    assert.equal(s.el("pass").value, "");
    assert.equal(s.el("title").textContent, "Return to WoCo", action);
    // Even forced (a hidden button cannot be tapped in a browser), nothing more is answered.
    s.el("next").click();
    s.el("pass").value = action === "code-make" ? shown : newRecoveryCode().code;
    s.el("entry").submit();
    await settle(() => s.posted.length > 2, 300);
    assert.equal(s.posted.length, 2, `${action}: one answer, the cancel`);
    assert.equal(s.el("done").hidden, true, action);
    // ...and the window still says what happened: nothing that reads like a success after a cancel.
    s.timers.forEach((f) => f());
    assert.equal(s.el("line").textContent, "Cancelled. Go back to the WoCo tab.", action);
  }
});

test("FROZEN: the code entry's form, whole - a real sign-in form that can submit nowhere", async () => {
  const { index } = await prod;
  // Its shape decides which saved entry a manager offers back (username = the account), so it is pinned like the links.
  const form = [
    '<form id="entry" hidden>',
    '<label for="user">Account</label>',
    '<input id="user" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" readonly />',
    '<label for="pass">Recovery code</label>',
    '<input id="pass" name="password" type="password" autocomplete="current-password" autocapitalize="characters" autocorrect="off" spellcheck="false" />',
    '<button type="button" id="reveal" class="quiet">Show</button>',
    '<p id="entryline"></p>',
    '<button type="submit" id="check">Continue</button>',
    "</form>",
  ];
  const got = /<form\b[\s\S]*?<\/form>/.exec(index)?.[0].split("\n").map((l) => l.trim()).filter(Boolean);
  assert.deepEqual(got, form);
  assert.equal(index.match(/<form\b/g)?.length, 1);
  assert.match(index, /form-action 'none'/, "a real submit is refused by the CSP too");
});

test("the kit is a plain-text file, under its own name, and promises the words WoCo shows", async () => {
  const { RECOVERY_KIT_FILE, RECOVERY_CODE_USE_LABEL } = await import("../src/auth-window/code-door.ts");
  const html = (await prod).index;
  assert.ok(html.includes(`<a id="kit" download="${RECOVERY_KIT_FILE}" hidden>`));
  const s = sandbox(html, { credentials: noPasskeys().credentials });
  s.send(request({ action: "code-make", account: ACCOUNT, first: "kit" }));
  assert.equal(s.kits[0]!.type, "text/plain", "never a page");
  assert.ok((await s.kits[0]!.text()).includes(`under '${RECOVERY_CODE_USE_LABEL}'`));
  const r = sandbox(html, { credentials: noPasskeys().credentials });
  r.send(request({ action: "code-recover" }));
  assert.equal(r.el("title").textContent, RECOVERY_CODE_USE_LABEL);
  const { readFile } = await import("node:fs/promises");
  const sheet = await readFile(new URL("../src/lib/components/auth/PasskeyWindowSheet.svelte", import.meta.url), "utf8");
  assert.ok(sheet.includes(`"code-recover": "${RECOVERY_CODE_USE_LABEL}"`), "the app's sheet says the kit's words");
});

test("the code's screens are wired to no passkey ceremony and name no RP ID (a code-only build is a build setting)", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["code-door.ts", "code-screens.ts"]) {
    const src = await readFile(new URL(`../src/auth-window/${file}`, import.meta.url), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const banned of [/navigator/, /credentials/, /publicKey/, /__AUTH_/, /ceremon/i, /\bfetch\b/, /postMessage/]) {
      assert.doesNotMatch(code, banned, `${file}: ${banned}`);
    }
  }
});
