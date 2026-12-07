/** `/api/auth/device-grants` (#746): the signed statements; the browser checks them. */

import type { ApiResponse, DeviceGrantMessage, DeviceGrantRevokeMessage, SessionRank } from "@woco/shared";
import { authGet, authPost } from "./client.js";
import type { DeviceGrantRecordWire } from "../auth/device-grant-verify.js";

export function listDeviceGrants(): Promise<
  ApiResponse<{ grants: DeviceGrantRecordWire[]; sessionRank: SessionRank; canAddDevices?: boolean }>
> {
  return authGet("/api/auth/device-grants");
}

/** `minBlock` (Safe): the block the add was planned on - the server reads the account at or above it first. */
export function registerDeviceGrant(grant: DeviceGrantMessage, grantSig: string, minBlock?: number): Promise<ApiResponse<unknown>> {
  return authPost("/api/auth/device-grants", minBlock !== undefined ? { grant, grantSig, minBlock } : { grant, grantSig });
}

/** `bind` (Safe removals): the record the revoke was planned against; another there answers `record-changed`. */
export function revokeDeviceGrant(
  revoke: DeviceGrantRevokeMessage,
  revokeSig: string,
  bind?: { grantNonce: string | null },
): Promise<ApiResponse<unknown>> {
  return authPost("/api/auth/device-grants/revoke", bind ? { revoke, revokeSig, grantNonce: bind.grantNonce } : { revoke, revokeSig });
}
