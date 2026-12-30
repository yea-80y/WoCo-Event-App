/**
 * `GET /api/verdict?event=|site=|account=` - has WoCo taken this down?
 *
 * The app and the websites read events and profiles from Swarm themselves, where nothing can be
 * removed, and ask this beside that read. From memory, so it costs a read of nothing. A caller that
 * gets no answer, or `unknown`, shows what it has (`@woco/shared` `takedown/verdict.ts`).
 */

import { Hono } from "hono";
import type { ContentVerdict } from "@woco/shared";
import { accountVerdict, eventVerdict, siteVerdict } from "../lib/takedown/gate.js";
import { canonicalId } from "../lib/takedown/store.js";
import { publisherOf } from "../lib/sub-ens/name-targets.js";
import type { AppEnv } from "../types.js";

const ASK = { event: eventVerdict, site: (id: string) => siteVerdict(id, publisherOf("site", id)), account: accountVerdict } as const;

export const verdictRoute = new Hono<AppEnv>();

verdictRoute.get("/", (c) => {
  // Nothing may keep an answer: one kept from before a takedown would show it, one from before an undo would hide it.
  c.header("Cache-Control", "no-store");
  const asked = (Object.keys(ASK) as Array<keyof typeof ASK>).filter((k) => c.req.query(k) !== undefined);
  const id = asked.length === 1 ? canonicalId(asked[0], c.req.query(asked[0])!) : null;
  if (id === null) return c.json({ ok: false, error: "Ask about one `event`, `site` or `account`" }, 400);
  const verdict: ContentVerdict = ASK[asked[0]](id);
  return c.json({ ok: true, data: { verdict } });
});
