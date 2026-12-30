/** `/api/auth/device-grants` (#746): the signed statements; the browser checks them. */

import type { ApiResponse, DeviceGrantMessage, DeviceGrantRevokeMessage, SessionRank } from "@woco/shared";
import type { DeviceGrantRecordWire } from "../auth/device-grant-verify.js";

/** Whose session a write goes on: the signed-in account's, or a recovery's own (`code-session.ts`). */
export type GrantPost = (path: string, body: Record<string, unknown>) => Promise<ApiResponse<unknown>>;
// Loaded on use: a recovery sends these before anyone is signed in.
const signedIn: GrantPost = async (path, body) => (await import("./client.js")).authPost(path, body);

export async function listDeviceGrants(): Promise<
  ApiResponse<{ grants: DeviceGrantRecordWire[]; sessionRank: SessionRank; canAddDevices?: boolean }>
> {
  return (await import("./client.js")).authGet("/api/auth/device-grants");
}

/** `minBlock` (Safe): the block the add was planned on - the server reads the account at or above it first. */
export function registerDeviceGrant(grant: DeviceGrantMessage, grantSig: string, minBlock?: number, post: GrantPost = signedIn): Promise<ApiResponse<unknown>> {
  return post("/api/auth/device-grants", minBlock !== undefined ? { grant, grantSig, minBlock } : { grant, grantSig });
}

/** When a grant the server could not check yet is sent again: its read of the account is behind the add's (Safe only). */
export const GRANT_BEHIND_WAITS_MS = [1_500, 4_000] as const;

/** {@link registerDeviceGrant}, and only "the server's read is behind" is asked again - the same signed grant each time. */
export async function registerDeviceGrantInTime(
  grant: DeviceGrantMessage,
  grantSig: string,
  minBlock?: number,
  post?: GrantPost,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<ApiResponse<unknown>> {
  let res = await registerDeviceGrant(grant, grantSig, minBlock, post);
  for (const waitMs of minBlock === undefined ? [] : GRANT_BEHIND_WAITS_MS) {
    if (res.ok || res.code !== "chain_unavailable") break;
    await sleep(waitMs);
    res = await registerDeviceGrant(grant, grantSig, minBlock, post);
  }
  return res;
}

/** `bind` (Safe removals): the record the revoke was planned against; another there answers `record-changed`. */
export function revokeDeviceGrant(
  revoke: DeviceGrantRevokeMessage,
  revokeSig: string,
  bind?: { grantNonce: string | null },
  post: GrantPost = signedIn,
): Promise<ApiResponse<unknown>> {
  return post("/api/auth/device-grants/revoke", bind ? { revoke, revokeSig, grantNonce: bind.grantNonce } : { revoke, revokeSig });
}
