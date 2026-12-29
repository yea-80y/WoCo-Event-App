/** Finding an AI's link in what a person pasted, whatever job it is for. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { APP_URL } from "../src/ai/instructions.js";
import { preparedLinkIn } from "../src/ai/prepared-link.js";
import { EVENT_LINK_ROUTE } from "../src/event/event-link.js";
import { SITE_LINK_ROUTE } from "../src/site/site-link.js";

for (const route of [EVENT_LINK_ROUTE, SITE_LINK_ROUTE]) {
  test(`a pasted ${route} link is found on its own, in a message, and in brackets`, () => {
    const to = `${route}?name=A%20(live)&ticket=T~5~10`;
    const link = `${APP_URL}/#${to}`;
    assert.equal(preparedLinkIn(`  ${link}\n`), to);
    assert.equal(preparedLinkIn(`Here you are: ${link} - check it`), to);
    assert.equal(preparedLinkIn(`[Open it](${link}). Missing: the venue.`), to);
    assert.equal(preparedLinkIn(`<a href="${link}">x</a>`), to);
    assert.equal(preparedLinkIn(`https://app.example/?utm_source=chatgpt.com#${to}`), to);
    assert.equal(preparedLinkIn(`${APP_URL}/#${route}`), null, "the bare page holds nothing to open");
  });
}

test("anything else is not one", () => {
  for (const other of ["", "https://www.skiddle.com/whats-on/Leeds/x/1", `${APP_URL}/#/creator/events/0xabc`, `${APP_URL}/#/creator/sites`]) {
    assert.equal(preparedLinkIn(other), null, other);
  }
});

test("of two links in one message, the first is opened", () => {
  const event = `${APP_URL}/#${EVENT_LINK_ROUTE}?title=A`;
  const site = `${APP_URL}/#${SITE_LINK_ROUTE}?name=B`;
  assert.equal(preparedLinkIn(`${event}\n${site}`), `${EVENT_LINK_ROUTE}?title=A`);
  assert.equal(preparedLinkIn(`${site}\n${event}`), `${SITE_LINK_ROUTE}?name=B`);
});

test("a hostile paste takes no time", () => {
  const pasted = ` ${"http(".repeat(200_000)}#${SITE_LINK_ROUTE}?${")".repeat(200_000)}`;
  const quickest = Math.min(...[1, 2, 3].map(() => { const t = performance.now(); preparedLinkIn(pasted); return performance.now() - t; }));
  assert.ok(quickest < 200, `${quickest.toFixed(0)} ms`);
});
