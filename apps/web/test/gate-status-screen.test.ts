/**
 * A screen that shows `gate.status` before the server has answered must redraw when it does: the
 * passport sat on "Checking your tickets" after every reload, with the answer already in the store.
 *
 * The store is the real one, compiled as the app compiles it, read inside a Svelte effect as a
 * component reads it. Only the account and the request are stand-ins.
 *
 * MUTATION: make `_statusFor` a plain variable again and the first three cases go red.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Reply = { ok: boolean; data?: { gated: boolean; bindings: unknown[] } };
type Gate = { readonly status: Reply["data"] | null; refresh(): Promise<unknown> };

const here = fileURLToPath(new URL(".", import.meta.url));
const { compileModule } = await import("svelte/compiler");
const { transform } = await import("esbuild");
// Inside the package, so the compiled modules resolve `svelte/internal/client`; removed after.
const out = mkdtempSync(join(here, "../node_modules/.gate-status-"));
test.after(() => rmSync(out, { recursive: true, force: true }));

const compiled = async (source: string, name: string) =>
  compileModule((await transform(source, { loader: "ts", format: "esm" })).code, { generate: "client", filename: `${name}.svelte.js` }).js.code;
writeFileSync(join(out, "auth.js"), await compiled(`
  let parent = $state(null);
  export const auth = { get parent() { return parent; }, set parent(v) { parent = v; }, get isConnected() { return parent !== null; }, get hasSession() { return parent !== null; } };`, "auth"));
writeFileSync(join(out, "api.js"), "export const server = { answer: null };\nexport const getGateStatus = () => server.answer();\n");
writeFileSync(join(out, "gate.js"), (await compiled(readFileSync(join(here, "../src/lib/attendee/gate/gate.svelte.ts"), "utf8"), "gate"))
  .replace(/from "[^"]*auth-store\.svelte\.js"/, 'from "./auth.js"')
  .replace(/from "[^"]*attendee-gate\.js"/, 'from "./api.js"'));
writeFileSync(join(out, "screen.js"), await compiled(`
  export function screen(read) { const seen = []; const close = $effect.root(() => { $effect(() => { seen.push(read()); }); }); return { seen, close }; }`, "screen"));

const load = async (name: string, query = "") => import(pathToFileURL(join(out, name)).href + query);
const { auth } = (await load("auth.js")) as { auth: { parent: string | null } };
const { server } = (await load("api.js")) as { server: { answer: () => Promise<Reply> } };
const { screen } = (await load("screen.js")) as { screen: <T>(read: () => T) => { seen: T[]; close: () => void } };
let tab = 0;
/** A fresh page: the store as it is before anything was asked. */
const freshGate = async () => ((await load("gate.js", `?tab=${++tab}`)) as { gate: Gate }).gate;
const drawn = () => new Promise((r) => setTimeout(r, 5));

const A = "0x" + "aA".repeat(20), B = "0x" + "bb".repeat(20);
const holding = (n: number): Reply => ({ ok: true, data: { gated: n > 0, bindings: Array(n).fill({}) } });
const shows = (gate: Gate) => () => (gate.status ? `${gate.status.bindings.length} tickets` : "checking");

test("a screen already open when the answer comes shows it", async () => {
  const gate = await freshGate();
  auth.parent = A;
  server.answer = async () => holding(2);
  const s = screen(shows(gate));
  await drawn();
  assert.deepEqual(s.seen, ["checking"]);
  await gate.refresh();
  await drawn();
  assert.deepEqual(s.seen, ["checking", "2 tickets"]);
  s.close();
});

test("so does one opened before the account is known", async () => {
  const gate = await freshGate();
  auth.parent = null;
  const s = screen(shows(gate));
  await drawn();
  auth.parent = A;
  await drawn();
  server.answer = async () => holding(1);
  await gate.refresh();
  await drawn();
  assert.equal(s.seen.at(-1), "1 tickets");
  s.close();
});

test("another account never sees the last one's answer, and sees its own when it comes", async () => {
  const gate = await freshGate();
  auth.parent = A;
  server.answer = async () => holding(3);
  const s = screen(shows(gate));
  await gate.refresh();
  await drawn();
  auth.parent = B;
  await drawn();
  assert.equal(s.seen.at(-1), "checking");
  server.answer = async () => holding(0);
  await gate.refresh();
  await drawn();
  assert.equal(s.seen.at(-1), "0 tickets");
  s.close();
});

test("a check that fails redraws nothing: a screen that asks while the answer is unknown does not ask for ever", async () => {
  const gate = await freshGate();
  auth.parent = A;
  let asked = 0;
  server.answer = async () => { asked += 1; throw new Error("offline"); };
  // As the profile page does.
  const s = screen(() => { if (!gate.status) void gate.refresh(); return asked; });
  await drawn();
  await drawn();
  assert.equal(asked, 1);
  s.close();
});
