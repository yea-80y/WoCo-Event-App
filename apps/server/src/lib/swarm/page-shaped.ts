/**
 * Whether bee would serve these bytes as a website at `/bzz/{their address}`.
 *
 * A route that stores arbitrary bytes and whitelists them on our gateway must refuse these:
 * the gateway serves `/bzz` for any whitelisted root and checks only the root, so a "picture"
 * shaped as a manifest becomes a page on the gateway's shared origin, beside other people's.
 * One exception, in the signed-chunk relay: the root of a page this server built itself
 * (`builtPageOf`, storage-ledger.ts), which its owner signs to finish publishing.
 *
 * Bee 2.8.3 (`pkg/manifest/mantaray/marshal.go`, UnmarshalBinary) loads a manifest node as a
 * whole file: at least 64 bytes; bytes 0-31 are a key; every later 32-byte block is XORed with
 * it; the node is one when bytes 32-62 then equal the first 31 bytes of keccak256("mantaray:0.1")
 * or keccak256("mantaray:0.2"). Nothing is checked before that, and an upload stored as plain
 * bytes has the same address as the same bytes would as a manifest root.
 */

import { hexToBytes } from "@noble/hashes/utils.js";

const VERSION_HASHES = [
  hexToBytes("025184789d63635766d78c41900196b57d7400875ebe4d9b5d1e76bd9652a9"), // mantaray:0.1
  hexToBytes("5768b3b6a7db56d21d1abff40d41cebfc83448fed8d7e9b06ec0d3b073f28f"), // mantaray:0.2
];

/** True when bee would read `data` as a manifest node. */
export function servesAsPage(data: Uint8Array): boolean {
  if (data.length < 64) return false;
  return VERSION_HASHES.some((hash) => hash.every((b, i) => (data[32 + i]! ^ data[i]!) === b));
}
