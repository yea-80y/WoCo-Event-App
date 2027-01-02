/**
 * The safety desk: an app of its own on a port of its own, never a part of the main one. The main
 * app lets any page call it and answers on organisers' own domains; what is said here is for one
 * person. Its first step is the lock, so there is no path beside it.
 */

import { readFileSync } from "node:fs";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { JWTVerifyGetKey } from "jose";
import { moderationRoutes } from "../../routes/moderation.js";
import { HANDLED_KINDS, REPORT_OUTCOMES } from "../report/store.js";
import { TAKEDOWN_REASONS } from "../takedown/actions.js";
import { deskGuard, type DeskConfig, type DeskEnv } from "./access.js";
import { changeAtDesk, hideAtDesk, lookAtDesk, putBackAtDesk, readAtDesk, withoutFiles } from "./rules.js";
import { lastChanges, noteChange } from "./trail.js";

const MAX_BODY_BYTES = 64 * 1024;

/** On every answer, refusals included. No picture can load, not even by mistake: `img-src` falls to `none`. */
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex",
};

const page = (name: string): string => readFileSync(new URL(`./page/${name}`, import.meta.url), "utf-8");

const by = (c: Context<DeskEnv>): string => `desk:${c.get("deskPerson")}`;

export function deskApp(config: DeskConfig, keys: JWTVerifyGetKey): Hono<DeskEnv> {
  const desk = new Hono<DeskEnv>();
  desk.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(HEADERS)) c.res.headers.set(name, value);
  });
  desk.use("*", deskGuard(config, keys));
  desk.use("*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ ok: false, error: "That is too long." }, 413) }));

  /** Who is signed in. The page asks this first, and sends one harmless change to learn whether this browser will do. */
  desk.get("/api/me", (c) => c.json({ ok: true, data: { person: c.get("deskPerson") } }));
  desk.post("/api/me", (c) => c.json({ ok: true, data: { person: c.get("deskPerson") } }));

  /** The words the page offers, so it never holds a list of its own that could fall behind. */
  desk.get("/api/words", (c) => c.json({ ok: true, data: { kinds: HANDLED_KINDS, outcomes: REPORT_OUTCOMES, reasons: TAKEDOWN_REASONS } }));
  desk.get("/api/changes", (c) => c.json({ ok: true, data: { changes: lastChanges() } }));

  // These come first: they refuse, or leave something out. What happens in between is the same as for a command.
  desk.use("/api/takedowns/*", withoutFiles);
  desk.post("/api/content-reports/:id/*", changeAtDesk);
  desk.get("/api/content-reports/:id", readAtDesk);
  desk.post("/api/takedowns/preview", lookAtDesk);
  desk.post("/api/takedowns", hideAtDesk);
  desk.post("/api/takedowns/restore", putBackAtDesk);
  desk.route("/api", moderationRoutes<DeskEnv>(by, noteChange));

  const [html, script, style] = [page("index.html"), page("desk.js"), page("desk.css")];
  desk.get("/", (c) => c.html(html));
  desk.get("/desk.js", (c) => c.body(script, 200, { "Content-Type": "text/javascript; charset=utf-8" }));
  desk.get("/desk.css", (c) => c.body(style, 200, { "Content-Type": "text/css; charset=utf-8" }));

  desk.notFound((c) => c.json({ ok: false, error: "Not found" }, 404));
  desk.onError((err, c) => {
    console.error("[desk] a request failed:", err);
    return c.json({ ok: false, error: "Something went wrong, and nothing here says whether it was done. Look before you press again." }, 500);
  });
  return desk;
}
