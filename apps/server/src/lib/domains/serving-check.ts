/**
 * Is a custom domain really working: does a visitor reach this server's page over HTTPS?
 *
 * The check connects to OUR OWN address, never to wherever the domain's DNS points, and asks for the domain by name
 * (SNI and Host), refusing any certificate not issued for that name (Node checks it against `servername`: measured
 * 2026-12-28, a certificate for another name fails ERR_TLS_CERT_ALTNAME_INVALID). Our TLS front issues a
 * domain's certificate only after the certificate authority reached it at that name, so a pass means the domain
 * led here at issuance and HTTPS works now - including through a proxy, like Cloudflare's, that DNS cannot see
 * through. A certificate outlives a DNS change, so the caller asks only when the records lead here too (check.ts).
 * Connecting only to our own address means a check can never be pointed at anyone else's server.
 *
 * The request carries a one-time token, and only this process answers it (custom-domain middleware), so a pass
 * cannot come from another server at that name.
 */

import https from "node:https";
import { randomBytes } from "node:crypto";

export const PROBE_PATH = "/.well-known/woco-domain/";
const TOKEN_TTL_MS = 60_000;
export const PROBE_TIMEOUT_MS = 20_000;

const pending = new Map<string, { hostname: string; expires: number }>();

export function issueProbeToken(hostname: string, now = Date.now()): string {
  for (const [t, p] of pending) if (p.expires <= now) pending.delete(t);
  const token = randomBytes(16).toString("hex");
  pending.set(token, { hostname, expires: now + TOKEN_TTL_MS });
  return token;
}

/** The middleware's answer: true once, for the token's own hostname, before it expires. */
export function answerProbe(hostname: string, token: string, now = Date.now()): boolean {
  const p = pending.get(token);
  if (!p || p.hostname !== hostname || p.expires <= now) return false;
  pending.delete(token);
  return true;
}

export type ProbeRequest = (opts: { ip: string; hostname: string; path: string; timeoutMs: number }) => Promise<{ status: number; body: string } | null>;

/**
 * Our own address only (never wherever the domain's DNS leads, so no request to a host a stranger picks), with the
 * domain as SNI and Host: Node then checks the certificate against the domain, so a pass means visitors get a
 * working secure connection for it.
 */
export function probeRequestOptions(ip: string, hostname: string, path: string, timeoutMs: number): https.RequestOptions {
  return { host: ip, port: 443, servername: hostname, path, method: "GET", headers: { Host: hostname }, timeout: timeoutMs };
}

const httpsGet: ProbeRequest = ({ ip, hostname, path, timeoutMs }) =>
  new Promise((resolve) => {
    const req = https.request(
      probeRequestOptions(ip, hostname, path, timeoutMs),
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => { if (body.length < 4096) body += d; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });

export async function probeServing(hostname: string, ip: string, request: ProbeRequest = httpsGet): Promise<boolean> {
  const token = issueProbeToken(hostname);
  const res = await request({ ip, hostname, path: PROBE_PATH + token, timeoutMs: PROBE_TIMEOUT_MS });
  if (!res || res.status !== 200) return false;
  try {
    const json = JSON.parse(res.body) as { ok?: unknown; hostname?: unknown };
    return json.ok === true && json.hostname === hostname;
  } catch {
    return false;
  }
}
