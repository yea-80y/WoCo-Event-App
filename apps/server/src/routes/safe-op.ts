/**
 * Gas for Safe account changes on Base (Phase 4): the server side of the client's `SafeOpTransport`.
 *
 *   POST /sponsor            session-signed: the paymaster's answer for one op, all gas numbers chosen here
 *   POST /send               the owner's signature for an op this server sponsored; forwarded once
 *   GET  /receipt/:userOpHash where that op landed, from our own Base read
 *
 * Mounted only under the Safe stack (index.ts, `ACCOUNT_STACK`), so dark until the Phase 5 flip;
 * without PIMLICO_API_KEY every sponsor answers 503. Policy and rules: `lib/safe-gas/policy.ts`.
 */

import { Hono } from "hono";
import type { AccountStack } from "@woco/shared/account/stack";
import { SAFE_CALL_PINS } from "@woco/shared/safe/calls";
import type { AppEnv } from "../types.js";
import { requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { jsonBodyLimit } from "../lib/http/body-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { checkAttendeeGate, type GateStatus } from "../lib/gate/check.js";
import { safeAccountUnlockedOnce } from "../lib/auth/safe-accounts.js";
import { noteSafeAccountSponsored } from "../lib/auth/safe-signer.js";
import { baseChain } from "../lib/safe-gas/base-chain.js";
import { BundlerError } from "../lib/safe-gas/bundler.js";
import { PimlicoBundler } from "../lib/safe-gas/pimlico.js";
import { liveMonthlyChanges, SafeSponsorError, SafeSponsorPolicy } from "../lib/safe-gas/policy.js";

/** The env cap, honoured only below the shared one (rule 20). A bad value is ignored, never fatal. */
function envMaxOpCost(): bigint | undefined {
  const raw = process.env.SAFE_SPONSOR_MAX_OP_COST_WEI?.trim();
  if (!raw || !/^[0-9]{1,30}$/.test(raw)) return undefined;
  return BigInt(raw);
}

/** Rule 13: the gate switched off (`via: "disabled"`) is not an unlock; only a real one is. */
export function gateUnlocks(g: GateStatus): boolean {
  return g.gated && g.via !== undefined && g.via !== "disabled";
}

/**
 * Rule 30 at boot, on EITHER stack (Fable 12-03 4c): config validity does not depend on the mount,
 * so a key without a valid sponsorship policy id refuses to start whichever accounts this build
 * runs. A key on a Kernel-stack boot is a loud line, not a refusal: nothing can reach it, and a
 * refusal mid-cutover would cost more than the rule buys. Never echoes either value.
 */
export function assertSafeSponsorConfig(stack: AccountStack): void {
  const key = process.env.PIMLICO_API_KEY?.trim();
  if (!key) return;
  try {
    new PimlicoBundler(key, process.env.PIMLICO_SPONSORSHIP_POLICY_ID?.trim() ?? "");
  } catch (e) {
    if (e instanceof BundlerError && /POLICY_ID/.test(e.message)) {
      throw new Error("PIMLICO_API_KEY is set without a valid PIMLICO_SPONSORSHIP_POLICY_ID: refusing to start (rule 30)");
    }
    console.error("[safe-gas] PIMLICO_API_KEY is set but is not a key: sponsorship stays off");
    return;
  }
  if (stack !== "safe") console.warn("[safe-gas] PIMLICO_API_KEY is set, but this build runs Kernel accounts: Safe sponsorship is not mounted");
}

/**
 * The live policy from env. No key = dark: health unknown, every sponsor 503. A key without our
 * sponsorship policy id THROWS, so boot refuses (rule 30): the key alone sponsors anything Pimlico
 * will take, and only the named policy holds the chain allowlist and the per-op limit.
 */
export function createSafeSponsorPolicy(opts: { requireConfigured?: boolean } = {}): SafeSponsorPolicy {
  const key = process.env.PIMLICO_API_KEY?.trim();
  let bundler: PimlicoBundler | null = null;
  if (key) {
    const policyId = process.env.PIMLICO_SPONSORSHIP_POLICY_ID?.trim() ?? "";
    try {
      bundler = new PimlicoBundler(key, policyId);
    } catch (e) {
      // Never echo either value: a bad key may be a real key with a stray character.
      if (e instanceof BundlerError && /POLICY_ID/.test(e.message)) {
        throw new Error("PIMLICO_API_KEY is set without a valid PIMLICO_SPONSORSHIP_POLICY_ID: refusing to start (rule 30)");
      }
      console.error("[safe-gas] PIMLICO_API_KEY is set but is not a key: sponsorship stays off");
    }
  }
  return new SafeSponsorPolicy({
    chain: baseChain(),
    bundler,
    requireConfigured: opts.requireConfigured === true,
    isUnlocked: async (account) => gateUnlocks(await checkAttendeeGate(account)),
    wasUnlocked: safeAccountUnlockedOnce,
    noteSponsored: noteSafeAccountSponsored,
    monthly: liveMonthlyChanges(),
    pins: SAFE_CALL_PINS,
    maxOpCostWei: envMaxOpCost(),
  });
}

function refusal(c: { json: (body: unknown, status: number) => Response }, e: unknown): Response {
  if (e instanceof SafeSponsorError) return c.json({ ok: false, error: e.message, code: e.code }, e.status);
  console.error("[safe-gas] unexpected:", e instanceof Error ? e.name : "error");
  return c.json({ ok: false, error: "Could not prepare this change", code: "unavailable" }, 503);
}

export function safeOpRoutes(policy: SafeSponsorPolicy): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.post("/sponsor", jsonBodyLimit(40 * 1024), requireAuthEvenIfBlocked, async (c) => {
    try {
      const data = await policy.sponsor(c.get("body"), {
        parentAddress: c.get("parentAddress"),
        delegationSigner: c.get("delegationSigner"),
        ip: clientIp(c),
      });
      return c.json({ ok: true, data });
    } catch (e) {
      return refusal(c, e);
    }
  });

  r.post("/send", jsonBodyLimit(2 * 1024), async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Not JSON", code: "bad_request" }, 400);
    }
    try {
      return c.json({ ok: true, data: await policy.send(body, clientIp(c)) });
    } catch (e) {
      return refusal(c, e);
    }
  });

  r.get("/receipt/:userOpHash", async (c) => {
    try {
      return c.json({ ok: true, data: await policy.receipt(c.req.param("userOpHash"), clientIp(c)) });
    } catch (e) {
      return refusal(c, e);
    }
  });

  return r;
}
