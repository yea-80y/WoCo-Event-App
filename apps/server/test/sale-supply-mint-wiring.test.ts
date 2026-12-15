/**
 * The shared supply read (lib/chain/sale-supply.ts) is exact for this server's own sales
 * only because EVERY mint records its slots (`noteMintedSlots`). Pinned here, from the
 * source (a real mint needs a signed transaction and a receipt, 12-07 sign-off finding 4):
 *  - each exported mint wrapper in sponsor-wallet.ts records the slots it returns;
 *  - the contract-level mint functions are called from sponsor-wallet.ts only, so no
 *    path can mint around the wrappers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const WALLET = join(SRC, "lib", "chain", "sponsor-wallet.ts");
const wallet = readFileSync(WALLET, "utf8");

function body(name: string): string {
  const start = wallet.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0, `${name} is exported`);
  const end = wallet.indexOf("\n}\n", start);
  return wallet.slice(start, end);
}

test("every exported mint wrapper records the slots it minted", () => {
  assert.match(body("claimForOnChain"), /noteMintedSlots\(target, onChainEventId, \[slot\]\)/);
  assert.match(body("batchClaimForOnChain"), /noteMintedSlots\(target, onChainEventId, slots\)/);
  assert.match(body("batchClaimSeatsOnChain"), /noteMintedSlots\(target, onChainEventId, minted\.map\(\(m\) => m\.slot\)\)/);
  // The helpers they wrap stay private, so a caller cannot skip the record.
  assert.doesNotMatch(wallet, /export (async )?function (mintOne|mintBatch)\b/);
});

test("the contract-level mints are called from sponsor-wallet.ts only", () => {
  const MINTS = /\b(claimForLedger|batchClaimForLedger|batchClaimBearerLedger2|batchClaimSeatsBearerLedger2|claimForV2|batchClaimForV2)\(/;
  const callers: string[] = [];
  for (const rel of readdirSync(SRC, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts")) continue;
    const file = join(SRC, rel);
    if (file === WALLET) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!MINTS.test(line)) continue;
      if (/^\s*(export\s+)?(async\s+)?function\s/.test(line)) continue; // its own definition
      if (/^\s*(\/\/|\*)/.test(line)) continue; // a comment naming it
      callers.push(`${rel}: ${line.trim()}`);
    }
  }
  assert.deepEqual(callers, []);
});
