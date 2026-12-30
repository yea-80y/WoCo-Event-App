/**
 * Who is at the safety desk: the person Cloudflare Access signed in.
 *
 * Cloudflare stands in front of the desk's address, but being reached is never taken as proof of
 * that: this server answers on other addresses too, and a caller can write any Host header. So every
 * request must carry the token Cloudflare signed for this one application, and it is checked here.
 *
 * Not configured, or only half: there is no desk, and its address answers like any unknown one.
 */

import type { Context, MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface DeskConfig {
  host: string;
  /** Cloudflare's address for the account's sign-ins: who signs the tokens, and where its keys are. */
  issuer: string;
  /** The one application a token must have been made for. */
  audience: string;
  /** Checked here as well as in Cloudflare: a rule loosened there by mistake lets nobody new in. */
  people: ReadonlySet<string>;
}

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
  return { config: { host, issuer: `https://${team}.cloudflareaccess.com`, audience, people: new Set(people) } };
}

export const deskKeys = (config: DeskConfig): JWTVerifyGetKey => createRemoteJWKSet(new URL(`${config.issuer}/cdn-cgi/access/certs`));

/** The person's address, or null. A machine's token names no person, so it opens nothing. */
export async function personOf(token: string, config: DeskConfig, keys: JWTVerifyGetKey): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "email"],
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    return config.people.has(email) ? email : null;
  } catch {
    return null;
  }
}

const hostOf = (c: Context): string => (c.req.header("host") ?? "").split(":")[0]!.toLowerCase();

/**
 * The sign-in is a cookie the browser sends by itself, so a page anywhere could post here in the
 * person's name. A browser always says where such a request came from; one that does not is refused.
 */
const fromTheDesk = (c: Context, config: DeskConfig): boolean => c.req.header("origin") === `https://${config.host}`;

export function deskGuard(config: DeskConfig | null, keys: JWTVerifyGetKey | null): MiddlewareHandler<DeskEnv> {
  return async (c, next) => {
    if (!config || !keys || hostOf(c) !== config.host) return c.notFound();
    const person = await personOf(c.req.header("cf-access-jwt-assertion") ?? "", config, keys);
    if (!person) {
      console.warn("[desk] refused a request with no valid sign-in");
      return c.json({ ok: false, error: "Sign in again: reload this page." }, 401);
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && !fromTheDesk(c, config)) {
      console.warn("[desk] refused a request sent from another page");
      return c.json({ ok: false, error: "That did not come from this page." }, 403);
    }
    c.set("deskPerson", person);
    await next();
    c.res.headers.set("Cache-Control", "no-store");
  };
}
