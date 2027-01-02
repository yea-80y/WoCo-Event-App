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
    const opens = (pasted: string) => assert.deepEqual(preparedLinkIn(pasted), { to }, pasted);
    opens(`  ${link}\n`);
    opens(`Here you are: ${link} - check it`);
    opens(`[Open it](${link}). Missing: the venue.`);
    opens(`[${link}](${link})`);
    opens(`<a href="${link}">x</a>`);
    opens(`https://app.example/?utm_source=chatgpt.com#${to}`);
    opens(`${link}\nand another: ${link}`);
    opens(`${link} (from https://other.example/?id=1&name=2&title=3&text=4)`);
    assert.equal(preparedLinkIn(`${APP_URL}/#${route}`), null, "the bare page holds nothing to open");
  });
}

test("a link broken by a space is refused, not opened with the rest missing", () => {
  const broken = (pasted: string) => { const r = preparedLinkIn(pasted); assert.ok(r && "broken" in r && /has a space in it/.test(r.broken), pasted); };
  broken(`${APP_URL}/#${SITE_LINK_ROUTE}?page=/~Home&heading=huge~Loud nights&text=We open late&page=/menu~Menu`);
  broken(`${APP_URL}/#${SITE_LINK_ROUTE}?name=A&button=Book now~https://book.example&page=/menu~Menu`);
  broken(`${APP_URL}/#${SITE_LINK_ROUTE}?name=A B&colors=ffffff~111111`);
  broken(`${APP_URL}/#${SITE_LINK_ROUTE}?name=A\n&text=wrapped onto a second line`);
  broken(`${APP_URL}/#${EVENT_LINK_ROUTE}?title=Quiz night&ticket=Standard~5~50`);
  assert.ok("to" in preparedLinkIn(`${APP_URL}/#${EVENT_LINK_ROUTE}?title=Quiz&venue=Hall and that is all & done`)!, "words after a link are not part of it");
});

test("anything else is not one", () => {
  for (const other of ["", "https://www.skiddle.com/whats-on/Leeds/x/1", `${APP_URL}/#/creator/events/0xabc`, `${APP_URL}/#/creator/sites`]) {
    assert.equal(preparedLinkIn(other), null, other);
  }
});

test("of two links in one message, the first is opened", () => {
  const event = `${APP_URL}/#${EVENT_LINK_ROUTE}?title=A`;
  const site = `${APP_URL}/#${SITE_LINK_ROUTE}?name=B`;
  assert.deepEqual(preparedLinkIn(`${event}\n${site}`), { to: `${EVENT_LINK_ROUTE}?title=A` });
  assert.deepEqual(preparedLinkIn(`${site}\n${event}`), { to: `${SITE_LINK_ROUTE}?name=B` });
});

test("a hostile paste takes no time", () => {
  for (const [before, after] of [["http(", ")"], ["](", "]("], [" http", " http"], ["&name", " &name"], [" ", " ("]] as const) {
    const pasted = ` ${before.repeat(200_000)}#${SITE_LINK_ROUTE}?${after.repeat(200_000)}`;
    // Processor time: on a busy machine the clock counts everybody else's work too.
    const quickest = Math.min(...[1, 2, 3].map(() => { const t = process.cpuUsage(); preparedLinkIn(pasted); return process.cpuUsage(t).user / 1000; }));
    assert.ok(quickest < 200, `${after}: ${quickest.toFixed(0)} ms`);
  }
});
