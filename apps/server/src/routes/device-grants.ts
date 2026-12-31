/**
 * `/api/auth/device-grants` (#746 step 2): add and remove an account's passkeys.
 *
 * The signatures in the body are the authority, not the session: a grant must be
 * signed by the account's current owner, a removal by the owner or by the device
 * being removed (lib/auth/device-grants.ts). The session only ties the request to
 * an account for the rate limit, so these routes behave the same if the list
 * itself moves onchain.
 */

import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { AccountStack } from "@woco/shared/account/stack";
import type { AppEnv } from "../types.js";
import { requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { jsonBodyLimit } from "../lib/http/body-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { isAccountSigner, noteCoOwnerRemoved } from "../lib/auth/kernel-owner.js";
import { isSafeSigner, noteSafeOwnerRemoved, refreshSafeAccount } from "../lib/auth/safe-signer.js";
import { takeOwnerReadBudget } from "../lib/auth/owner-read-budget.js";
import { checkAttendeeGate } from "../lib/gate/check.js";
import { safeAccountUnlockedOnce } from "../lib/auth/safe-accounts.js";
import {
  listDeviceGrants,
  submitDeviceGrant,
  submitDeviceGrantRevoke,
  type DeviceGrantResult,
  type DeviceGrantRefusal,
  type OwnerCheck,
} from "../lib/auth/device-grants.js";
import { parseDeviceGrant, parseDeviceGrantRevoke } from "@woco/shared";

// Every write appends a nonce that is never pruned, so the per-account bound is
// also the store's growth bound. Adding a few devices in a sitting is a handful.
// It is charged ONLY for a write that landed: a device shares its account's
// bucket, and refused or no-op submissions charged there would let a device
// spend the owner's budget and block its own removal. Every attempt is charged
// per IP instead.
const WRITE_ACCOUNT = new SlidingWindowLimiter([
  { limit: 5, windowMs: 60_000 },
  { limit: 30, windowMs: 24 * 60 * 60_000 },
]);
const WRITE_IP = new SlidingWindowLimiter([{ limit: 30, windowMs: 60_000 }]);
// One statement and a 65-byte signature.
const MAX_BODY_BYTES = 4 * 1024;

const REFUSALS: Record<DeviceGrantRefusal, { status: 400 | 403 | 404 | 409 | 503; error: string }> = {
  malformed: { status: 400, error: "Malformed device grant" },
  "bad-signature": { status: 400, error: "Invalid signature" },
  "wrong-account": { status: 403, error: "This grant is for a different account" },
  "not-owner": { status: 403, error: "Only one of the account's passkeys can add a device" },
  "not-allowed": { status: 403, error: "Only one of the account's passkeys, or the device itself, can remove a device" },
  "nonce-used": { status: 409, error: "This statement was already submitted" },
  "cap-reached": { status: 409, error: "This account already has the maximum number of devices" },
  "not-found": { status: 404, error: "No such device on this account" },
  "record-changed": { status: 409, error: "That device's record changed since the removal was planned" },
  "store-unavailable": { status: 503, error: "Devices cannot be changed right now" },
};

function writeLimited(c: { req: { header: (n: string) => string | undefined } }, account: string): boolean {
  const ik = `ip:${clientIp(c)}`;
  if (!WRITE_ACCOUNT.peek(`a:${account}`) || !WRITE_IP.peek(ik)) return true;
  WRITE_IP.record(ik);
  return false;
}

function chargeAccount(account: string, result: DeviceGrantResult): void {
  if (result.ok && result.changed) WRITE_ACCOUNT.record(`a:${account}`);
}

/** Who may sign a record: the account's owner set on the stack (Safe: every passkey an owner). */
function ownerCheck(stack: AccountStack, c: { req: { header: (n: string) => string | undefined } }): OwnerCheck {
  const opts = { chainReadAllowed: () => takeOwnerReadBudget(clientIp(c)) };
  return stack === "safe" ? (signer, parent) => isSafeSigner(signer, parent, opts) : (signer, parent) => isAccountSigner(signer, parent, opts);
}

function answer(c: Context<AppEnv>, result: DeviceGrantResult) {
  if (result.ok) return c.json({ ok: true, data: result.record });
  const { status, error } = REFUSALS[result.refusal];
  return c.json({ ok: false, error, code: result.refusal }, status);
}

// More than one passkey needs an unlocked account (ticket, Stripe or a confirmed
// invite - lib/gate/check.ts; owner 10-02): each added device stamps storage, and
// moving the main passkey or letting a device recover the account spends sponsored
// gas, which nothing locked may do. An account that has a device record already
// passed, so it keeps managing its devices - an unlock that lapses mid-handover must
// not leave its devices signed out. Removal is never gated.
// A Safe account that was unlocked before passes too (owner 12-30): neither its first passkey nor its recovery code has
// a device record, so without this the code of an account that has locked again could put no passkey on it - the change
// the sponsor pays for (`lib/safe-gas/policy.ts`, whose monthly limit is what bounds it).
const LOCKED = "Linking another device unlocks once a ticket is in your account, or once you or someone you invited verifies with Stripe.";

async function mayAddDevices(stack: AccountStack, parent: string, records: readonly unknown[]): Promise<boolean> {
  if (records.length > 0 || (stack === "safe" && safeAccountUnlockedOnce(parent))) return true;
  return (await checkAttendeeGate(parent)).gated;
}

const CHAIN_UNAVAILABLE = "Couldn't read your account from the network - try again.";

/**
 * Under Safe, before a grant is kept (Fable 5b4b-2 2b sign-off, note 2): the account read FRESH, at or above the block
 * the client planned its add on - never the owner check's cached answer. A Safe add writes its record before its op, so
 * this read still shows a passkey being added back as OFF the account, and records it leaving (`leftAt`): the sessions
 * it delegated before its removal stay refused after it is back, even when nothing else read the account in between.
 * A refusal here keeps no grant and uses no nonce. Its owner list is the cap's count (Fable 3b consult Q3).
 */
async function freshSafeRead(
  c: Context<AppEnv>,
  account: string,
  body: { grant?: unknown; minBlock?: unknown },
): Promise<{ refused: Response } | { listed: readonly string[] }> {
  // Every Safe session is an owner key's (the sign-in rule): a tripwire, as on the refresh route.
  const presenter = c.get("delegationSigner");
  if (c.get("parentKind") !== "safe" || !presenter) return { refused: answer(c, { ok: false, refusal: "not-owner" }) };
  // A forced chain read is never spent on a body that cannot be a grant. Every Safe grant comes from an add planned
  // on a read (`addCoOwnerWithRecord`); pre-launch, no other shape.
  const { minBlock } = body;
  if (!parseDeviceGrant(body.grant) || typeof minBlock !== "number" || !Number.isSafeInteger(minBlock) || minBlock <= 0) {
    return { refused: answer(c, { ok: false, refusal: "malformed" }) };
  }
  const read = await refreshSafeAccount(account, presenter, { minBlock, chainReadAllowed: () => takeOwnerReadBudget(clientIp(c)) });
  if (read === "not-safe") return { refused: answer(c, { ok: false, refusal: "not-owner" }) };
  // Below the plan's block, or unread: the client asks again; its op has not been sent.
  if (read === "behind" || read === "error") {
    return { refused: c.json({ ok: false, error: CHAIN_UNAVAILABLE, code: "chain_unavailable" }, 503) };
  }
  // No code yet goes ON, unlike the refresh route's "behind": the account whose first op is this add. The owner
  // check's counterfactual rule decides, and nothing is listed.
  return { listed: read.deployed ? read.owners : [] };
}

/**
 * The routes for `stack`, mounted ONCE in index.ts with the build's constant (a source test pins
 * that). `auth` is the default there; a test passes a stand-in to reach the Safe side while the
 * selector is "kernel".
 */
export function deviceGrantRoutes(stack: AccountStack, auth: MiddlewareHandler<AppEnv> = requireAuthEvenIfBlocked): Hono<AppEnv> {
  const deviceGrants = new Hono<AppEnv>();

  deviceGrants.get("/", auth, async (c) => {
    const parent = c.get("parentAddress").toLowerCase();
    const records = listDeviceGrants(parent);
    if (!records) return c.json({ ok: false, error: REFUSALS["store-unavailable"].error }, 503);
    return c.json({
      ok: true,
      data: { grants: records, sessionRank: c.get("sessionRank"), canAddDevices: await mayAddDevices(stack, parent, records) },
    });
  });

  deviceGrants.post("/", jsonBodyLimit(MAX_BODY_BYTES), auth, async (c) => {
    const account = c.get("parentAddress").toLowerCase();
    if (writeLimited(c, account)) return c.json({ ok: false, error: "Rate limited" }, 429);
    const records = listDeviceGrants(account);
    if (!records) return answer(c, { ok: false, refusal: "store-unavailable" });
    if (!(await mayAddDevices(stack, account, records))) {
      return c.json({ ok: false, error: LOCKED, code: "ticket_required" }, 403);
    }
    const body = c.get("body") as { grant?: unknown; grantSig?: unknown; minBlock?: unknown };
    let listed: readonly string[] | undefined;
    if (stack === "safe") {
      const read = await freshSafeRead(c, account, body);
      if ("refused" in read) return read.refused;
      listed = read.listed;
    }
    const result = await submitDeviceGrant(account, body, ownerCheck(stack, c), undefined, { listed });
    chargeAccount(account, result);
    return answer(c, result);
  });

  deviceGrants.post("/revoke", jsonBodyLimit(MAX_BODY_BYTES), auth, async (c) => {
    const account = c.get("parentAddress").toLowerCase();
    if (writeLimited(c, account)) return c.json({ ok: false, error: "Rate limited" }, 429);
    const body = c.get("body") as { revoke?: unknown; revokeSig?: unknown; grantNonce?: unknown };
    const result = await submitDeviceGrantRevoke(account, body, ownerCheck(stack, c));
    chargeAccount(account, result);
    // A co-owned account (#746), and every Safe account: the removal is also kept as a durable
    // floor on the chain answer, so no older read brings the key back - and for the first
    // passkey, which has no device record, this is the whole removal. "not-found" is only
    // returned after the statement's signature and signer were accepted.
    if (result.ok || result.refusal === "not-found") {
      const grantee = result.ok ? result.record.grant.grantee : parseDeviceGrantRevoke(body.revoke)?.grantee;
      const chainReadAllowed = () => takeOwnerReadBudget(clientIp(c));
      const floored = !grantee
        ? false
        : stack === "safe"
          ? // The caller's OWNER key presents the read, so it may create the account's record.
            await noteSafeOwnerRemoved(grantee, account, { chainReadAllowed, knownDevice: result.ok, presenter: c.get("delegationSigner") })
          : await noteCoOwnerRemoved(grantee, account, { chainReadAllowed, knownDevice: result.ok });
      if (!result.ok && floored) return c.json({ ok: true, data: null });
    }
    return answer(c, result);
  });

  return deviceGrants;
}
