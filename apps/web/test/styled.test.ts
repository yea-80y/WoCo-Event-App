/**
 * The page's script waits for its stylesheet (styled.ts), in a browser that does not wait by itself.
 * MUTATION: go on without waiting, wait for a stylesheet that is there, or wait for ever.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { styled } from "../src/lib/components/site/styled.js";

const page = (link: unknown) => void Object.assign(globalThis, { document: { querySelector: () => link } });
const isDone = async (p: Promise<void>) => (await Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(r, 5, "waiting"))])) === "done";

test("nothing to wait for: the stylesheet is there, or the page has none", async () => {
  page({ sheet: {} });
  assert.ok(await isDone(styled()));
  page(null);
  assert.ok(await isDone(styled()));
});

test("waits until the stylesheet has loaded or failed, and never past the limit", async () => {
  for (const ends of ["load", "error"]) {
    const link = Object.assign(new EventTarget(), { sheet: null });
    page(link);
    const p = styled(1000);
    assert.equal(await isDone(p), false);
    link.dispatchEvent(new Event(ends));
    assert.ok(await isDone(p), ends);
  }
  page(Object.assign(new EventTarget(), { sheet: null }));
  assert.ok(await isDone(styled(1)));
});
