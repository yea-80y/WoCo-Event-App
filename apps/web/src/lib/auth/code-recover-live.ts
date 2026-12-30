/**
 * The live half of `code-recover.ts` (two doors PR 4): Base, the gateway, and WoCo's server through the code's own short
 * session. Loaded on the tap, and only under Safe. Nothing of the code is stored, and nothing here signs anyone in
 * (`code-door-pins.test.ts`).
 */
import { credentialTagOf, type ApiResponse } from "@woco/shared";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { get, post } from "../api/http.js";
import { safeOpApi } from "../api/safe-op.js";
import { registerDeviceGrantInTime, revokeDeviceGrant } from "../api/device-grants.js";
import { ShownError } from "../shown-error.js";
import { memberOf, storeKeyRing } from "../keyring/members.js";
import { fetchKeyRing } from "../keyring/ring-read.js";
import { chainLogRpcs } from "../chain/read-rpc.js";
import { signDeviceGrant, signDeviceGrantRevoke } from "./device-grant-sign.js";
import type { CodeDoor } from "./code-door.js";
import { openCodeSession, type CodeSession } from "./code-session.js";
import { RECOVER_CLOSED_MESSAGE, type PutPasskeyIo } from "./code-recover.js";
import { readDoorKind, writeDoorKind } from "./door-kinds.js";
import type { PasskeyKeyMaterial } from "./passkey-account.js";
import { credentialIdBytes } from "./passkey-record.js";
import { addRecordCanGo, SafeOpLockedError, type SafeAccountEnv, type SafeOwnerSigner } from "./safe-account.js";
import { liveSafeAccountEnv } from "./safe-account-env.js";
import { addCoOwnerWithRecord } from "./safe-co-owner-flows.js";
import type { SafeOpApi } from "./safe-op-transport.js";
import { readSafePortability, writeSafePortability } from "./safe-portability.js";
import type { SafeStandingReader } from "./safe-signin.js";
import { safeReadRpcs, safeSignInReader, safeUnlockSigner } from "./safe-store.js";

/** The passkey a recovery puts on the account: its keys and which credential it is. */
export type RecoveryPasskey = PasskeyKeyMaterial & { credentialId: string };

const keyHex = (b: Uint8Array) => {
  let s = "0x";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
};

function must<T>(res: ApiResponse<T>, fallback: string): void {
  if (!res.ok) throw new Error(res.error ?? fallback);
}

export interface CodeRecoverLiveOpts {
  /** False once the recovery is closed and the code's keys are gone: nothing is signed after that. */
  open(): boolean;
  /** Tests: another chain than Base, and a signer for its addresses. */
  chain?: {
    read: SafeStandingReader;
    env(api: SafeOpApi): SafeAccountEnv;
    signer(ownerKey: Uint8Array, account: string): SafeOwnerSigner;
  };
}

export function liveCodeRecoverIo(o: CodeRecoverLiveOpts): PutPasskeyIo<RecoveryPasskey> {
  let session: CodeSession | null = null;
  const send = async <T>(path: string, body: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<ApiResponse<T>> => {
    if (!session || !o.open()) throw new ShownError(RECOVER_CLOSED_MESSAGE);
    const res = await session.post<T>(path, body, opts);
    // An account that was never unlocked: the ring and the device record are refused before the sponsor is asked. The
    // same words as its refusal; the ring's names it only in `error`.
    if (!res.ok && (res.code === "ticket_required" || res.error === "ticket_required")) throw new SafeOpLockedError();
    return res;
  };
  const relay = async (body: object) => must(await send("/api/swarm/soc", { ...body }), "the relay refused the record");
  const ownerKey = (door: CodeDoor) => {
    if (!o.open()) throw new ShownError(RECOVER_CLOSED_MESSAGE);
    return keyHex(door.keys.ownerKey);
  };
  return {
    readEnvelope: (door) => readSafePortability({ portability: door.keys }),
    read: o.chain?.read ?? safeSignInReader(),
    fetchRing: (ref) => fetchKeyRing(ref),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    async begin(door, account) {
      session = await openCodeSession({ account, ownerKey: ownerKey(door), address: door.address });
    },
    async heal(door, account) {
      // Its own copy: a recovery that stops zeroes the door's keys, and must not wait for this to do it.
      const copy = door.keys.ownerKey.slice();
      try {
        if ((await readDoorKind(account, door.address, { fresh: true })) === "code") return;
        await writeDoorKind({ ownerKey: copy, account, post: relay });
      } finally {
        copy.fill(0);
      }
    },
    member: (account, p) => memberOf(account, { address: p.address, privateKey: p.privateKey, boxSeed: p.keys.boxSeed }),
    storeRing: (ring) => storeKeyRing(ring, undefined, send),
    async ringOpens(account, ref, p) {
      const [{ openKeyRing }, { passkeyBoxKeypairFromSeed }] = await Promise.all([
        import("@woco/shared/keyring/ring"),
        import("@woco/shared/keyring/account-secret"),
      ]);
      const box = passkeyBoxKeypairFromSeed(p.keys.boxSeed);
      try {
        const opened = await openKeyRing(await fetchKeyRing(ref), { expectedParent: account, coOwner: p.address.toLowerCase(), boxSecretKey: box.secretKey });
        opened.secret.fill(0);
        for (const s of opened.prior) s?.fill(0);
        return true;
      } finally {
        box.secretKey.fill(0);
      }
    },
    async add(door, account, key, ring, record, revoke) {
      // The change is paid for on the code's session; the send and the receipt carry none, as for anyone.
      const api = safeOpApi({
        authPost: send,
        post: (path, body, timeoutMs) => post(path, body, undefined, { timeoutMs }),
        get: (path, timeoutMs) => get(path, undefined, { timeoutMs }),
      });
      // No unlock sheet and no offer to pay: nobody is signed in to do either. Those refusals are said in words.
      const env =
        o.chain?.env(api) ??
        liveSafeAccountEnv({ readRpcs: safeReadRpcs(), logRpcs: chainLogRpcs(SAFE_ACCOUNT_CHAIN_ID)?.urls ?? [], payer: "sponsor", api });
      const signer = o.chain?.signer(door.keys.ownerKey, account) ?? safeUnlockSigner(door.keys.ownerKey, account, o.open);
      return addCoOwnerWithRecord(
        { account: () => account, signer: () => signer, lockedMessage: () => RECOVER_CLOSED_MESSAGE, env: async () => env },
        key,
        record,
        ring,
        revoke,
        { recovery: true },
      );
    },
    async grant(door, account, p, plannedAt) {
      const { grant, grantSig } = await signDeviceGrant(ownerKey(door), account, p.address, credentialTagOf(credentialIdBytes(p.credentialId)));
      must(await registerDeviceGrantInTime(grant, grantSig, plannedAt, send), "the device record was refused");
      return grant;
    },
    async revoke(door, account, p, grantNonce) {
      const { revoke, revokeSig } = await signDeviceGrantRevoke(ownerKey(door), account, p.address.toLowerCase());
      must(await revokeDeviceGrant(revoke, revokeSig, { grantNonce }, send), "the device record was not taken back");
    },
    envelope: (account, seed, p) =>
      writeSafePortability({ portability: p.keys, account, identitySeed: seed, firstWrite: true, transport: relay }),
    certainlyOff: (e, key) => addRecordCanGo(e, key),
  };
}
