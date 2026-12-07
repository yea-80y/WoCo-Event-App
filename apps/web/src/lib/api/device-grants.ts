/** `/api/auth/device-grants` (#746): the signed statements; the browser checks them. */

import type { ApiResponse, DeviceGrantMessage, DeviceGrantRevokeMessage, SessionRank } from "@woco/shared";
import { authGet, authPost } from "./client.js";
import type { DeviceGrantRecordWire } from "../auth/device-grant-verify.js";

export function listDeviceGrants(): Promise<
  ApiResponse<{ grants: DeviceGrantRecordWire[]; sessionRank: SessionRank; canAddDevices?: boolean }>
> {
  return authGet("/api/auth/device-grants");
}

export function registerDeviceGrant(grant: DeviceGrantMessage, grantSig: string): Promise<ApiResponse<unknown>> {
  return authPost("/api/auth/device-grants", { grant, grantSig });
}

/** `bind` (Safe removals): the record the revoke was planned against; another there answers `record-changed`. */
export function revokeDeviceGrant(
  revoke: DeviceGrantRevokeMessage,
  revokeSig: string,
  bind?: { grantNonce: string | null },
): Promise<ApiResponse<unknown>> {
  return authPost("/api/auth/device-grants/revoke", bind ? { revoke, revokeSig, grantNonce: bind.grantNonce } : { revoke, revokeSig });
}
