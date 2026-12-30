/**
 * The background upload of a buyer's sealed order: once for each version of the form, whether or not
 * the buyer hovers over Pay. A hover used to let an unchanged order through, and since the effect
 * reads the ref an upload sets, every finished upload started the next until the server refused.
 *
 * The real hook, compiled as the app compiles it, run inside a Svelte effect as the ticket form runs
 * it. The sealing and the request are stand-ins.
 *
 * MUTATION: put `&& !accelerated` back and the first two cases go red; drop the hover's fast track and
 * the second does.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const { compileModule } = await import("svelte/compiler");
const { transform } = await import("esbuild");
// Inside the package, so the compiled modules resolve `svelte/internal/client`; removed after.
const out = mkdtempSync(join(here, "../node_modules/.order-prefetch-"));
test.after(() => rmSync(out, { recursive: true, force: true }));

const compiled = async (source: string, name: string) =>
  compileModule((await transform(source, { loader: "ts", format: "esm" })).code, { generate: "client", filename: `${name}.svelte.js` }).js.code;
writeFileSync(join(out, "world.js"), await compiled(`
  let email = $state(""), hovers = $state(0);
  export const form = { type(v) { email = v; }, hover() { hovers += 1; } };
  export const sent = [];
  export const server = { refuses: false };
  export const orderSealContext = () => "context";
  export const sealBoxJson = async (_key, order) => order.claimerEmail;
  export const prepareStripeOrder = async (sealed) => {
    sent.push(sealed);
    await new Promise((r) => setTimeout(r, 2));
    if (server.refuses) throw new Error("429");
    return { orderRef: "ref" + sent.length };
  };
  let shut = () => {};
  export const closeForm = () => shut();
  export function openForm(useOrderPrefetch) {
    let hook;
    shut = $effect.root(() => { hook = useOrderPrefetch({ eventId: "e", seriesId: "s", getKey: () => new Uint8Array(1), getKeyRef: () => undefined, getShouldPrefetch: () => email !== "", getSnapshot: () => email, getFormData: () => ({}), getEmail: () => email, getAddress: () => "", getQuantity: () => 1, getPayHoverTick: () => hovers }); });
    return hook;
  }`, "world"));
writeFileSync(join(out, "hook.js"), (await compiled(readFileSync(join(here, "../src/lib/attendee/events/claim/useOrderPrefetch.svelte.ts"), "utf8"), "useOrderPrefetch"))
  .replace(/import\("(@woco\/shared\/crypto\/sealed-box|[^"]*\/api\/stripe\.js)"\)/g, 'import("./world.js")'));

type Hook = { readonly ref: { orderRef: string } | null; readonly refSnapshot: string | null };
let page = 0;
/** A fresh page each time: the form empty, nothing sent, nobody hovering. */
async function openForm() {
  const url = (name: string) => `${pathToFileURL(join(out, name)).href}`;
  const n = ++page;
  writeFileSync(join(out, `world-${n}.js`), readFileSync(join(out, "world.js")));
  writeFileSync(join(out, `hook-${n}.js`), readFileSync(join(out, "hook.js"), "utf8").replaceAll("./world.js", `./world-${n}.js`));
  const world = (await import(url(`world-${n}.js`))) as {
    form: { type(v: string): void; hover(): void }; sent: string[]; server: { refuses: boolean };
    closeForm(): void; openForm(f: unknown): Hook;
  };
  const { useOrderPrefetch } = await import(url(`hook-${n}.js`));
  return { ...world, hook: world.openForm(useOrderPrefetch) };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Up to two seconds for something that must happen; a slow machine only takes longer. */
const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await wait(5); };

test("hovering over Pay with the order already uploaded sends nothing more", async () => {
  const p = await openForm();
  p.form.type("a@example.com");
  await until(() => p.hook.ref !== null);
  assert.deepEqual(p.sent, ["a@example.com"], "the first valid form goes at once");
  for (let i = 0; i < 3; i++) { p.form.hover(); await wait(40); }
  p.closeForm();
  assert.deepEqual(p.sent, ["a@example.com"]);
  assert.equal(p.hook.ref?.orderRef, "ref1");
});

test("a hover still skips the typing pause, for the order as it now stands, once", async () => {
  const p = await openForm();
  p.form.type("a@example.com");
  await until(() => p.hook.ref !== null);
  p.form.type("ab@example.com");
  await wait(60);
  assert.equal(p.sent.length, 1, "typing waits for a pause");
  assert.equal(p.hook.ref, null, "the old order is not used for the new form");
  p.form.hover();
  await until(() => p.hook.ref !== null);
  await wait(60);
  p.closeForm();
  assert.deepEqual(p.sent, ["a@example.com", "ab@example.com"]);
  assert.equal(p.hook.refSnapshot, "ab@example.com");
});

test("a refused upload is not tried again by itself", async () => {
  const p = await openForm();
  p.server.refuses = true;
  p.form.hover();
  p.form.type("a@example.com");
  await until(() => p.sent.length > 0);
  await wait(60);
  p.closeForm();
  assert.equal(p.sent.length, 1);
  assert.equal(p.hook.ref, null);
});
