/**
 * A passkey's device record, and taking one back (#746), signed raw by an owner key of the account: the store's own for
 * a passkey added or removed while signed in, a recovery code's while getting back in (two doors PR 4).
 */
import {
  DEVICE_GRANT_DOMAIN,
  DEVICE_GRANT_REVOKE_TYPES,
  DEVICE_GRANT_TYPES,
  type DeviceGrantMessage,
  type DeviceGrantRevokeMessage,
} from "@woco/shared";
import { createLocalSigner } from "./signers/local-signer.js";

type Types = Record<string, Array<{ name: string; type: string }>>;

/** 32 random bytes: every record and every revoke is a new one. */
function randomNonce(): string {
  return `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A grant with a fresh nonce: every add writes a new record, which a removal's bound revoke relies on (5b4b-2 2b). */
export async function signDeviceGrant(
  ownerKey: string,
  parent: string,
  grantee: string,
  credentialTag: string,
): Promise<{ grant: DeviceGrantMessage; grantSig: string }> {
  const grant: DeviceGrantMessage = {
    parent: parent.toLowerCase(),
    grantee: grantee.toLowerCase(),
    credentialTag,
    issuedAt: Math.floor(Date.now() / 1000),
    nonce: randomNonce(),
  };
  const grantSig = await createLocalSigner(ownerKey, async () => true)(
    { ...DEVICE_GRANT_DOMAIN },
    DEVICE_GRANT_TYPES as unknown as Types,
    grant as unknown as Record<string, unknown>,
  );
  return { grant, grantSig };
}

export async function signDeviceGrantRevoke(
  ownerKey: string,
  parent: string,
  grantee: string,
): Promise<{ revoke: DeviceGrantRevokeMessage; revokeSig: string }> {
  const revoke: DeviceGrantRevokeMessage = { parent, grantee, nonce: randomNonce() };
  const revokeSig = await createLocalSigner(ownerKey, async () => true)(
    { ...DEVICE_GRANT_DOMAIN },
    DEVICE_GRANT_REVOKE_TYPES as unknown as Types,
    revoke as unknown as Record<string, unknown>,
  );
  return { revoke, revokeSig };
}
