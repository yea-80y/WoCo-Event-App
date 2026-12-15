import { verifyMessage, verifyTypedData, getAddress, type TypedDataField } from "ethers";
import {
  SESSION_DOMAIN,
  SESSION_TYPES,
  AuthErrorCode,
  FEATURES,
  SESSION_EXPIRY_MS,
  type SessionDelegation,
  type VerifyDelegationResult,
  type SessionRank,
} from "@woco/shared";
import { ACCOUNT_STACK, type AccountStack } from "@woco/shared/account/stack";
import { isSessionRevoked } from "./revocation.js";
import { isSafeSigner, safeKeyLeftAt, safeKeyRemovedAt } from "./safe-signer.js";
import { verifySmartWalletTypedData } from "./smart-wallet-client.js";
import { accountSignerKind, cachedSignerIs, readKernelOwner, type OwnerReadOptions } from "./kernel-owner.js";
import { coOwnerRemovedBlock, getKernelWeightedRecord, isKernelKnownDeployedOnAnyChain } from "./kernel-deployed.js";
import { decideSmartWalletPath } from "./smart-wallet-gate.js";
import { deviceGrantsReadable, lookupDeviceGrant, type DeviceGrantState } from "./device-grants.js";

/**
 * Seam for the two authorities the smart-wallet gate consults (#209).
 *
 * Injected rather than imported at the call site so the gate can be tested
 * without a live chain or a live verifier — including the property that most
 * matters, that a verifier which WOULD accept is never reached for a gated
 * account. Production passes nothing and gets the real implementations.
 */
export interface DelegationVerifyDeps {
  /**
   * ANY chain, deliberately — the smart-wallet gate is the one consumer, and a
   * 6492 wrapper replays against the original deployment on every chain the
   * account is not deployed on, the Kernel's own chain included the day after a
   * move (#489). The current-chain predicate would open the gate exactly then.
   */
  isKernelKnownDeployedOnAnyChain: (address: string) => boolean;
  readKernelOwner: (address: string, opts?: OwnerReadOptions) => Promise<string | null | "error">;
  verifySmartWalletTypedData: typeof verifySmartWalletTypedData;
  /**
   * Per-client budget for UNCACHED owner chain reads (#163, #210). Supplied by
   * the auth middleware from the request's client address; consulted by the
   * kernel-owner read path only at the moment a read would reach the chain.
   * Absent = unrestricted. See owner-read-budget.ts.
   */
  chainReadAllowed?: () => boolean;
  /**
   * Where device grants are read from (#746). The server registry today; an
   * onchain registry would answer the same question, which is why it is a seam.
   */
  lookupDeviceGrant: (
    parent: string,
    grantee: string,
  ) => DeviceGrantState | undefined | Promise<DeviceGrantState | undefined>;
  /** False = the registry cannot be read, so its "no grant" means "unknown" (the Safe rule asks). */
  deviceGrantsReadable: () => boolean;
}

const SESSION_LIFETIME_SLACK_MS = 60_000;

const DEFAULT_DEPS: DelegationVerifyDeps = {
  isKernelKnownDeployedOnAnyChain,
  readKernelOwner,
  verifySmartWalletTypedData,
  lookupDeviceGrant,
  deviceGrantsReadable,
};

/**
 * Verify a session delegation bundle.
 *
 * Checks:
 * 1. Message and signature are present
 * 2. Not expired
 * 3. Not future-dated (1 min clock skew allowed), and no longer-lived than a
 *    session our client mints
 * 4. Host matches allowed list (if provided)
 * 5. Claimed session address matches delegation
 * 6. EIP-712 signature is valid for the claimed parent — one of:
 *    a. EOA (local ecrecover, recovered == parent);
 *    b. Kernel-owner EOA (local ecrecover, recovered OWNS the parent Kernel —
 *       deterministic counterfactual match, or live on-chain owner for rotated
 *       /recovered accounts; see kernel-owner.ts). This is the passkey/web3auth
 *       path since the 2026-07 split-brain fix: the raw owner key signs,
 *       message.parent stays the Kernel identity. For an account whose passkeys
 *       are co-owners (#746), recovered is on its weighted list, and a device
 *       record that was removed refuses it at once (DEVICE_REMOVED);
 *    c. Granted device (#746): recovered is a key the Kernel's CURRENT owner
 *       granted (device-grants.ts), the grant not removed, and the delegation
 *       newer than the device's last removal. Session rank "device";
 *    d. ERC-1271 (deployed smart account) or ERC-6492 (counterfactual smart
 *       account) via RPC — smart wallets (CSW) and pre-fix Kernel-signed
 *       delegations. Feature-flagged with FEATURES.coinbaseLoginAllowed
 *       (#173): while CSW login is off, this path is not offered at all.
 * 7. sessionProof was signed by the claimed session key
 * 8. Session not revoked
 *
 * Under the Safe stack (Phase 5) step 6 is the EOA check and {@link safeSignIn} only: b-d
 * are not offered, and a signature that does not recover is refused with no chain read.
 */
export async function verifyDelegation(
  delegation: SessionDelegation,
  claimedSession: string,
  allowedHosts?: string[],
  depsIn: Partial<DelegationVerifyDeps> = {},
): Promise<VerifyDelegationResult> {
  return verifyDelegationOn(ACCOUNT_STACK, delegation, claimedSession, allowedHosts, depsIn);
}

const DEVICE_REMOVED_RESULT: VerifyDelegationResult = {
  valid: false,
  error: "This device was removed from the account",
  code: AuthErrorCode.DEVICE_REMOVED,
};

/**
 * Who may sign in for a Safe account (Phase 5; Fable consult 12-03, answer 2). Every passkey is
 * an owner, so the chain's owner set alone admits; a device record never does. "Removed"
 * (DEVICE_REMOVED, on which the client forgets the device) is said only on EVIDENCE: a revoked
 * record, or - for a key with NO record, like the first passkey - its removal on record. An
 * ACTIVE record never earns it: written before an add lands, it says the key is coming back.
 * Every other refusal carries no code, and the client mints a new delegation once.
 *
 * The record is read twice (Fable 5a sign-off, change 1): before the owner read, so a revoked
 * device costs no read, and AFTER it, so a revoke that lands while the read is in flight is not
 * missed. An unreadable registry (change 5) is "unknown", never "no record": the owner set alone
 * decides admission (the chain is the authority; `deviceGrants` pages) and no code is said.
 */
async function safeSignIn(
  key: string,
  parent: string,
  issuedAt: number,
  deps: DelegationVerifyDeps,
  readOpts: OwnerReadOptions,
): Promise<"admit" | VerifyDelegationResult> {
  const recordOf = async (): Promise<DeviceGrantState | undefined | "unknown"> =>
    deps.deviceGrantsReadable() ? deps.lookupDeviceGrant(parent, key) : "unknown";
  const early = await recordOf();
  if (early !== "unknown" && early && !early.active) return DEVICE_REMOVED_RESULT;
  const owner = await isSafeSigner(key, parent, readOpts);
  const record = await recordOf();
  if (record !== "unknown" && record && !record.active) return DEVICE_REMOVED_RESULT;
  if (!owner) {
    if (record === undefined && safeKeyRemovedAt(parent, key) !== undefined) return DEVICE_REMOVED_RESULT;
    return { valid: false, error: "Not an owner of this account" };
  }
  // Device clock against server time, as for the Kernel's notBefore below.
  if (record !== "unknown" && record && issuedAt <= (record.notBefore ?? -Infinity)) {
    return { valid: false, error: "This delegation predates the device's last removal" };
  }
  if (issuedAt <= (safeKeyLeftAt(parent, key) ?? -Infinity)) {
    return { valid: false, error: "This delegation predates the key's last removal from the account" };
  }
  return "admit";
}

/**
 * {@link verifyDelegation} with the stack as a parameter, so tests run both sides while one is
 * dark. Only `verifyDelegation` binds it (a source test pins that): no request chooses a stack.
 */
export async function verifyDelegationOn(
  stack: AccountStack,
  delegation: SessionDelegation,
  claimedSession: string,
  allowedHosts?: string[],
  depsIn: Partial<DelegationVerifyDeps> = {},
): Promise<VerifyDelegationResult> {
  const deps: DelegationVerifyDeps = { ...DEFAULT_DEPS, ...depsIn };
  const readOpts: OwnerReadOptions = { chainReadAllowed: deps.chainReadAllowed };
  try {
    if (!delegation?.message || !delegation?.parentSig) {
      return { valid: false, error: "Missing delegation message or signature" };
    }

    const { message, parentSig } = delegation;

    // Expiration
    const expiresAt = new Date(message.expiresAt).getTime();
    if (isNaN(expiresAt) || Date.now() > expiresAt) {
      return { valid: false, error: "Session delegation has expired" };
    }

    // Not future-dated. A device clock 61s–300s FAST is the interesting case:
    // it slips through the ±5min request-timestamp window in the middleware,
    // but stamps every freshly minted delegation with issuedAt > server+60s and
    // lands here. That is a clock fault, not a bad delegation — minting another
    // one reproduces it exactly, so it must NOT be reported as SESSION_INVALID
    // or the client's recovery would re-prompt the user for a signature on
    // every action, forever. Classify it as skew and let the client say so.
    const issuedAt = new Date(message.issuedAt).getTime();
    if (isNaN(issuedAt)) {
      return { valid: false, error: "Delegation issuedAt is not a valid date" };
    }
    const futureBy = issuedAt - Date.now();
    if (futureBy > 60_000) {
      return {
        valid: false,
        error: `Delegation issuedAt is ${Math.round(futureBy / 1000)}s in the future — device clock is ahead of server time`,
        code: AuthErrorCode.SESSION_CLOCK_SKEW,
      };
    }

    // Lifetime cap (#186). Our client mints exactly SESSION_EXPIRY_MS, so a longer
    // delegation was not made by it, and with no cap one phished signature would
    // outlive every rotation. The slack covers the client's two clock reads.
    // SESSION_INVALID (the default), so a refused client simply mints a new one.
    if (expiresAt - issuedAt > SESSION_EXPIRY_MS + SESSION_LIFETIME_SLACK_MS) {
      return { valid: false, error: "Delegation lifetime is longer than a session may be" };
    }

    // Host check
    if (allowedHosts?.length && !allowedHosts.includes(message.host)) {
      return { valid: false, error: `Invalid host: ${message.host}` };
    }

    // Session address match
    if (message.session.toLowerCase() !== claimedSession.toLowerCase()) {
      return {
        valid: false,
        error: `Session address mismatch: delegation has ${message.session}, request claims ${claimedSession}`,
      };
    }

    // EIP-712 signature verification, cheapest-first:
    //  (1) EOA-shaped sig (65 bytes) → local ecrecover. Valid when the
    //      recovered address IS the parent (plain EOA logins), or when it OWNS
    //      the parent Kernel (passkey/web3auth since the 2026-07 fix — raw
    //      owner key signs, parent stays the Kernel; deterministic
    //      counterfactual match is RPC-free, rotated/recovered accounts fall
    //      back to a live owner read).
    //  (2) Anything else (or an ecrecover miss) → viem universal verify:
    //      ERC-1271 (deployed smart account) / ERC-6492 (counterfactual),
    //      eth_call via RPC — CSW and pre-fix Kernel-signed delegations.
    let validSig = false;
    let rank: SessionRank = "owner";
    // Set by the branch that proved the signature; a success path that forgets to
    // classify leaves it unset, and every gate on it then refuses (Fable sign-off).
    let parentKind: VerifyDelegationResult["parentKind"];
    let delegationSigner: string | undefined;
    if (parentSig.length === 132) {
      let recovered: string | null = null;
      try {
        recovered = verifyTypedData(
          SESSION_DOMAIN,
          SESSION_TYPES as unknown as Record<string, TypedDataField[]>,
          message,
          parentSig,
        ).toLowerCase();
      } catch {
        recovered = null; // not ecrecover-able — fall through to (2)
      }
      const parent = message.parent.toLowerCase();
      if (recovered === parent) {
        // A wallet login: the parent EOA signed its own delegation. Off for launch
        // (#186) - the authoritative half of the flag, since a published event page
        // keeps the bundle, and the wallet sign-in, it was published with.
        if (!FEATURES.walletLoginAllowed) {
          console.warn(`[auth] wallet delegation refused for ${message.parent}: walletLoginAllowed is off (#186)`);
          return { valid: false, error: "Wallet sign-in is not available", code: AuthErrorCode.SESSION_INVALID };
        }
        validSig = true;
        parentKind = "eoa";
      } else if (recovered && stack === "safe") {
        const decided = await safeSignIn(recovered, parent, issuedAt, deps, readOpts);
        if (decided !== "admit") return decided;
        validSig = true;
        parentKind = "safe";
      } else if (recovered) {
        // Whichever check runs first must be a cached CONFIRMATION: a cached
        // denial is re-read from the chain (#273), so asking "does this device
        // own the Kernel?" first would cost every device request an RPC call, and
        // asking about the grant first would cost the same to a device made the
        // main one while its old grant stands. So: the signer path when the cache
        // already names this key, else the grant. The owner check records the
        // account with the owner as the presenting key either way (#200/#210).
        // Device clock against server time, as revokeAllBefore (revocation.ts)
        // compares. A slow device re-added within its skew of a removal is
        // refused until wall time passes notBefore + skew; a fast one keeps at
        // most the 60 s the future-date bound above allows.
        const afterRemoval = (g: DeviceGrantState) => issuedAt > (g.notBefore ?? -Infinity);
        const viaGrant = async (g: DeviceGrantState | undefined) =>
          g?.active && afterRemoval(g) && (await accountSignerKind(g.signer, parent, readOpts)) ? "granted" : null;
        let grant: DeviceGrantState | undefined;
        let signer: "granted" | "owner" | "co-owner" | null;
        if (getKernelWeightedRecord(parent)) {
          // A co-owned account: every passkey signs as itself, so its rank never
          // depends on which cache is warm (Fable sign-off MUST-1) - and ONLY the list
          // admits. A grant no longer does: a key taken off the list whose record
          // removal never arrived would otherwise keep signing in through it
          // (background commit review). "Removed" is said only on EVIDENCE - a removed
          // record, or a removal on record - because the client forgets the device on it:
          // a list it could not read (an outage, a spent read budget) or a replica behind
          // a fresh add is refused WITHOUT the code, and nothing is forgotten (re-check MUST).
          signer = await accountSignerKind(recovered, parent, readOpts);
          if (!signer) {
            grant = await deps.lookupDeviceGrant(parent, recovered);
            if (grant && (!grant.active || !afterRemoval(grant) || coOwnerRemovedBlock(parent, recovered) !== undefined)) {
              return {
                valid: false,
                error: "This device was removed from the account",
                code: AuthErrorCode.DEVICE_REMOVED,
              };
            }
          }
        } else {
          grant = cachedSignerIs(parent, recovered) ? undefined : await deps.lookupDeviceGrant(parent, recovered);
          signer = (await viaGrant(grant)) ?? (await accountSignerKind(recovered, parent, readOpts));
        }
        if (signer === "granted") {
          validSig = true;
          rank = "device";
          parentKind = "kernel";
        } else if (signer === "co-owner") {
          // Removing a passkey takes it off the list onchain AND removes its device
          // record. The chain answer can be a minute old (kernel-owner.ts); the
          // record is what makes the removal immediate (#746).
          const record = grant ?? (await deps.lookupDeviceGrant(parent, recovered));
          if (record && (!record.active || !afterRemoval(record))) {
            return {
              valid: false,
              error: "This device was removed from the account",
              code: AuthErrorCode.DEVICE_REMOVED,
            };
          }
          validSig = true;
          parentKind = "kernel";
        } else if (signer === "owner") {
          // A device made the main one still has its old grant: it is the owner now.
          validSig = true;
          parentKind = "kernel";
        } else if (grant && !grant.active) {
          // Only an explicit removal earns this code. A grant whose signer failed
          // the owner check may be an RPC outage, and telling a device it was
          // removed during one is a wrong diagnosis it cannot recover from.
          return {
            valid: false,
            error: "This device was removed from the account",
            code: AuthErrorCode.DEVICE_REMOVED,
          };
        }
      }
      if (validSig && recovered) delegationSigner = recovered;
    }
    if (!validSig && stack === "safe") {
      // Never offered for Safe accounts, whatever the coinbase flag says: a Safe's own 1271
      // would skip the record and threshold rules, and an undeployed account is admitted by
      // its first owner's CREATE2 match, never by simulating a deployment (6492).
      return { valid: false, error: "Invalid signature" };
    }
    if (!validSig) {
      // Feature gate first (#173): while CSW login is off, the 1271/6492 path
      // has no intended client, so it is not offered at all — before any
      // chain read. This is the server half of the flag: without it, an old
      // client (or a crafted request) could still authenticate a CSW
      // delegation past the missing button.
      if (!FEATURES.coinbaseLoginAllowed) {
        console.warn(
          `[auth] smart-wallet (1271/6492) verification not offered for ${message.parent}: coinbaseLoginAllowed is off (#173)`,
        );
        return { valid: false, error: "Invalid signature", code: AuthErrorCode.SESSION_INVALID };
      }
      // Both verification paths answer "is this the parent's signature", but not
      // with the same authority — and only this one can be satisfied by
      // simulating a deployment that has since been superseded. Once we can
      // identify the account as one with an on-chain owner, that owner is the
      // only authority that applies, so this path is not offered at all (#209).
      const knownDeployed = deps.isKernelKnownDeployedOnAnyChain(message.parent);
      // Short-circuit: the store's memory alone settles it, at no chain cost.
      const liveOwner = knownDeployed ? null : await deps.readKernelOwner(message.parent, readOpts);
      const gate = decideSmartWalletPath({ knownDeployed, liveOwner });
      if (!gate.attempt) {
        // The only trace a wedged pre-fix client would otherwise leave is an
        // opaque 403 — exactly the diagnosability problem #107 exists to fix.
        console.warn(
          `[auth] smart-wallet verification not offered for ${message.parent}: ${gate.reason}`,
        );
        return { valid: false, error: "Invalid signature", code: AuthErrorCode.SESSION_INVALID };
      }
      parentKind = "smart-wallet";
      try {
        validSig = await deps.verifySmartWalletTypedData({
          address: message.parent as `0x${string}`,
          domain: SESSION_DOMAIN,
          types: SESSION_TYPES,
          primaryType: "AuthorizeSession",
          message: message as unknown as Record<string, unknown>,
          signature: parentSig as `0x${string}`,
        });
      } catch {
        return { valid: false, error: "Signature verification failed" };
      }
    }
    if (!validSig) {
      return { valid: false, error: "Invalid signature" };
    }

    // Verify sessionProof: the session key signed "${host}:${nonce}"
    // Always required — reject delegations without a valid proof-of-possession.
    if (!message.sessionProof) {
      return { valid: false, error: "Missing session proof" };
    }
    try {
      const proofMessage = `${message.host}:${message.nonce}`;
      const proofSigner = verifyMessage(proofMessage, message.sessionProof);
      if (proofSigner.toLowerCase() !== message.session.toLowerCase()) {
        return {
          valid: false,
          error: "Session proof does not match session address",
        };
      }
    } catch {
      return { valid: false, error: "Invalid session proof signature" };
    }

    // Check server-side revocation. Verification proved message.parent signed,
    // so we use it as the authoritative parent address (no separate recovered
    // value — that pattern only existed for the EOA-only ethers flow).
    if (isSessionRevoked(message.nonce, message.parent, message.issuedAt)) {
      return { valid: false, error: "Session has been revoked", code: AuthErrorCode.SESSION_REVOKED };
    }

    return {
      valid: true,
      parentAddress: getAddress(message.parent),
      sessionAddress: getAddress(message.session),
      rank,
      parentKind,
      delegationSigner,
    };
  } catch {
    return { valid: false, error: "Verification failed" };
  }
}

/**
 * Extract delegation from the X-Session-Delegation header (base64-encoded JSON).
 *
 * As of auth v2 (2026-04-09), delegation is header-only — the legacy
 * `body.delegation` path has been removed to keep the signed-challenge
 * surface clean (auth never pollutes request bodies).
 */
export function extractDelegation(req: Request): SessionDelegation | null {
  const header = req.headers.get("x-session-delegation");
  if (!header) return null;
  try {
    const decoded = JSON.parse(
      Buffer.from(header, "base64").toString("utf-8"),
    );
    if (decoded?.message && decoded?.parentSig) return decoded as SessionDelegation;
  } catch {
    // invalid header
  }
  return null;
}
