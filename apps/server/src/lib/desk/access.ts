/**
 * Who is at the safety desk: the person Cloudflare Access signed in.
 *
 * Cloudflare stands in front of the desk's address, but being reached is never taken as proof of
 * that: a caller can write any Host header. So every request must carry the token Cloudflare signed
 * for this one application, and it is checked here.
 *
 * Not configured, or only half: there is no desk, and its address answers like any unknown one.
 */

import type { Context, MiddlewareHandler } from "hono";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface DeskConfig {
  host: string;
  /** Cloudflare's address for the account's sign-ins: who signs the tokens, and where its keys are. */
  issuer: string;
  /** The one application a token must have been made for. */
  audience: string;
  /** Checked here as well as in Cloudflare: a rule loosened there by mistake lets nobody new in. */
  people: ReadonlySet<string>;
}

/** A session lasts a quarter of an hour at Cloudflare. Refused here past that, or a longer one set there by mistake would hold. */
const MAX_TOKEN_AGE_S = 20 * 60;
/** Two clocks are never quite the same, and a token a moment "in the future" would shut the person out. */
const CLOCK_SLACK_S = 30;

export type DeskEnv = { Variables: { deskPerson: string } };

const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const TEAM_RE = /^[a-z0-9-]+$/;
const AUDIENCE_RE = /^[0-9a-f]{64}$/;
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

const NAMES = ["DESK_HOST", "DESK_ACCESS_TEAM", "DESK_ACCESS_AUD", "DESK_PEOPLE"] as const;

/** `problem` names the value at fault, never what it holds. */
export function deskConfig(env: NodeJS.ProcessEnv = process.env): { config: DeskConfig | null; problem?: string } {
  const [host, team, audience, list] = NAMES.map((n) => (env[n] ?? "").trim().toLowerCase()) as [string, string, string, string];
  if (!host && !team && !audience && !list) return { config: null };
  const people = list.split(",").map((e) => e.trim()).filter(Boolean);
  const wrong = [
    HOST_RE.test(host), TEAM_RE.test(team), AUDIENCE_RE.test(audience), people.length > 0 && people.every((e) => EMAIL_RE.test(e)),
  ].indexOf(false);
  if (wrong >= 0) return { config: null, problem: `${NAMES[wrong]} is missing or not valid` };
  // The main address answers any page that asks: the desk must never be reached by it.
  if (URL.canParse(env.PUBLIC_API_BASE ?? "") && new URL(env.PUBLIC_API_BASE!).hostname === host) return { config: null, problem: "DESK_HOST is this server's own public address" };
  return { config: { host, issuer: `https://${team}.cloudflareaccess.com`, audience, people: new Set(people) } };
}

class KeysUnavailable extends Error {}

let failingSince: number | null = null;

/** Its keys could not be fetched, which says nothing about the token. A key it does not have does. */
export function watched(keys: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      const key = await keys(header, token);
      failingSince = null;
      return key;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ERR_JWKS_NO_MATCHING_KEY" || code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS") throw err;
      failingSince ??= Date.now();
      console.error("[desk] cannot check sign-ins, Cloudflare's keys were not read:", err instanceof Error ? err.message : err);
      throw new KeysUnavailable();
    }
  };
}

export const deskKeys = (config: DeskConfig): JWTVerifyGetKey => watched(createRemoteJWKSet(new URL(`${config.issuer}/cdn-cgi/access/certs`)));

export type SignIn = { person: string } | { refused: "sign-in" | "too-long" | "cannot-check" };

/** A machine's token names no person, so it opens nothing. */
export async function personOf(token: string, config: DeskConfig, keys: JWTVerifyGetKey): Promise<SignIn> {
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "email"],
      maxTokenAge: MAX_TOKEN_AGE_S,
      clockTolerance: CLOCK_SLACK_S,
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    return config.people.has(email) ? { person: email } : { refused: "sign-in" };
  } catch (err) {
    if (err instanceof KeysUnavailable) return { refused: "cannot-check" };
    // Still good by its own end, and too old by ours.
    return { refused: err instanceof errors.JWTExpired && err.claim === "iat" ? "too-long" : "sign-in" };
  }
}

const REFUSED = {
  "sign-in": [401, "Sign in again: reload this page."],
  "too-long": [401, "Your sign-in is set to last longer than the desk allows, and reloading will not change that. The session length in Cloudflare Access must be 15 minutes."],
  "cannot-check": [503, "Sign-ins cannot be checked just now. Try again in a minute."],
} as const;

const hostOf = (c: Context): string => (c.req.header("host") ?? "").split(":")[0]!.toLowerCase();

/** Counted, or a flood of them would bury the log. */
let refusals = 0, saidAt = 0;
function noteRefusal(why: string): void {
  refusals++;
  if (Date.now() - saidAt < 60_000) return;
  console.warn(`[desk] refused ${refusals} request(s) since the last line; the latest: ${why}`);
  saidAt = Date.now();
  refusals = 0;
}

/**
 * The sign-in is a cookie the browser sends by itself, also for a page elsewhere, and our other
 * addresses count as the same site. So everything the desk answers with is only for its own page:
 * the browser says where a request came from, and one that does not say is refused.
 */
function fromElsewhere(c: Context, config: DeskConfig): string | null {
  if (c.req.path.startsWith("/api/") && c.req.header("sec-fetch-site") !== "same-origin") return "a request from another page";
  if (c.req.method === "GET" || c.req.method === "HEAD") return null;
  if (c.req.header("origin") !== `https://${config.host}`) return "a change from another page";
  return (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase() === "application/json" ? null : "a change that is not JSON";
}

export function deskGuard(config: DeskConfig, keys: JWTVerifyGetKey): MiddlewareHandler<DeskEnv> {
  return async (c, next) => {
    if (hostOf(c) !== config.host) return c.json({ ok: false, error: "Not found" }, 404);
    const who = await personOf(c.req.header("cf-access-jwt-assertion") ?? "", config, keys);
    if ("refused" in who) {
      noteRefusal(who.refused);
      const [status, error] = REFUSED[who.refused];
      return c.json({ ok: false, error, code: who.refused }, status);
    }
    const wrong = fromElsewhere(c, config);
    if (wrong) {
      noteRefusal(wrong);
      return c.json({ ok: false, error: "That did not come from this page. If it did, this browser is too old for the desk." }, 403);
    }
    c.set("deskPerson", who.person);
    await next();
  };
}

/** Public, so never who may enter. `problem` names a setting, never its value. */
export function deskHealth(env: NodeJS.ProcessEnv = process.env, now = Date.now()) {
  const { config, problem } = deskConfig(env);
  const cannotCheck = failingSince !== null && now - failingSince >= 10 * 60_000;
  return { ok: !problem && !cannotCheck, configured: !!config, ...(problem ? { problem } : {}), cannotCheck };
}

export function _resetDeskForTest(): void {
  failingSince = null;
  refusals = 0;
  saidAt = 0;
}
