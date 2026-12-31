/**
 * The passport reads its events once for each set of tickets, then stops. Its effect used to read
 * the `loading` flag it sets, so every finished load started the next: one open passport asked the
 * server without end and never got past "Loading event details".
 *
 * The real module, compiled as the app compiles it, run inside a Svelte effect as a component runs
 * it. The account, the status and the requests are stand-ins.
 *
 * MUTATION: put `if (!loading) return;` back and the first two cases go red.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const passportDir = join(here, "../src/lib/attendee/passport");
const { compileModule } = await import("svelte/compiler");
const { transform } = await import("esbuild");
// Inside the package, so the compiled modules resolve `svelte/internal/client`; removed after.
const out = mkdtempSync(join(here, "../node_modules/.passport-loads-"));
test.after(() => rmSync(out, { recursive: true, force: true }));

const compiled = async (source: string, name: string) =>
  compileModule((await transform(source, { loader: "ts", format: "esm" })).code, { generate: "client", filename: `${name}.svelte.js` }).js.code;
writeFileSync(join(out, "world.js"), await compiled(`
  let bindings = $state([]);
  export const gate = { get status() { return { bindings }; }, hold(v) { bindings = v; } };
  export const auth = { hasSession: true };
  export const asked = { list: 0, event: [] };
  export const answers = { list: async () => [], event: async () => null };
  // Each answer takes a moment, as a request does: a loop then counts up instead of hanging the test.
  const trip = () => new Promise((r) => setTimeout(r, 1));
  export const listEvents = async () => { asked.list += 1; await trip(); return answers.list(); };
  export const getEvent = async (id) => { asked.event.push(id); await trip(); return answers.event(id); };
  export const getTicketSeats = async () => ({ ok: false });
  export const cacheGet = () => null, cacheSet = () => {}, TTL = {}, cacheKey = { directory: () => "d", event: (id) => id };
  let shut = () => {};
  export const closePassport = () => shut();
  export function open(passportState) { let state; shut = $effect.root(() => { state = passportState(); }); return state; }`, "world"));
const src = (path: string) => pathToFileURL(join(here, "../src/lib", path)).href;
writeFileSync(join(out, "passport-state.js"), (await compiled(readFileSync(join(passportDir, "passport-state.svelte.ts"), "utf8"), "passport-state"))
  .replace(/from "[^"]*\/(events|cache|attendee-gate|auth-store\.svelte|gate\.svelte)\.js"/g, 'from "./world.js"')
  .replace(/from "[^"]*settle-in-batches\.js"/, `from ${JSON.stringify(src("utils/settle-in-batches.ts"))}`)
  .replace(/from "\.\/passport\.js"/, `from ${JSON.stringify(src("attendee/passport/passport.ts"))}`));

const load = async (name: string) => import(pathToFileURL(join(out, name)).href);
type Tickets = { upcoming: { event: { title: string } | null }[]; unknown: unknown[] };
type Passport = { readonly loading: boolean; readonly tickets: Tickets };
const world = (await load("world.js")) as {
  gate: { hold(b: { eventId: string; seriesId: string; edition: number }[]): void };
  asked: { list: number; event: string[] };
  answers: { list: () => Promise<unknown[]>; event: (id: string) => Promise<unknown> };
  open(f: () => Passport): Passport;
  closePassport(): void;
};
const { passportState } = (await load("passport-state.js")) as { passportState: () => Passport };
/** Long enough for a loop to show itself many times over. */
const quiet = () => new Promise((r) => setTimeout(r, 120));
const ticket = (eventId: string, edition = 1) => ({ eventId, seriesId: `${eventId}-s`, edition });
const event = (id: string) => ({ eventId: id, title: `Night ${id}`, startDate: "2099-01-01T20:00:00Z", endDate: "2099-01-01T23:00:00Z", location: "Hall" });

test.beforeEach(() => { world.gate.hold([]); world.asked.list = 0; world.asked.event = []; world.answers.list = async () => []; world.answers.event = async (id) => event(id); });

test.afterEach(() => world.closePassport());

test("one ticket: its event is read once, shown, and nothing is asked again", async () => {
  const state = world.open(passportState);
  world.gate.hold([ticket("a")]);
  await quiet();
  assert.deepEqual([world.asked.list, world.asked.event], [1, ["a"]]);
  assert.equal(state.loading, false);
  assert.equal(state.tickets.upcoming[0]?.event?.title, "Night a");
});

test("an event that cannot be read is asked for once, and the ticket stays", async () => {
  world.answers.event = async () => { throw new Error("offline"); };
  const state = world.open(passportState);
  world.gate.hold([ticket("a")]);
  await quiet();
  assert.deepEqual([world.asked.list, world.asked.event], [1, ["a"]]);
  assert.deepEqual([state.loading, state.tickets.unknown.length], [false, 1]);
});

test("a second event is read when its ticket arrives; the same tickets again are not", async () => {
  const state = world.open(passportState);
  world.gate.hold([ticket("a")]);
  await quiet();
  world.gate.hold([ticket("a"), ticket("a", 2)]);
  await quiet();
  assert.equal(world.asked.list, 1, "another ticket to the same event reads nothing");
  world.gate.hold([ticket("a"), ticket("b")]);
  await quiet();
  assert.deepEqual([world.asked.list, world.asked.event], [2, ["a", "a", "b"]]);
  assert.equal(state.tickets.upcoming.length, 2);
});

test("no tickets: nothing is asked", async () => {
  const state = world.open(passportState);
  await quiet();
  assert.deepEqual([world.asked.list, state.loading], [0, false]);
});
