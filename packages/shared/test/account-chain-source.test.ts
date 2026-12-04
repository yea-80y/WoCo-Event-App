/**
 * `KERNEL_CHAIN_ID` only in the files that already name it (Phase 5, Fable consult 12-03, 1c).
 *
 * After the reset the accounts' chain is `ACCOUNT_CHAIN_ID`, derived from the selector. A new
 * reader of `KERNEL_CHAIN_ID` would keep reading Arbitrum after the flip, silently. Every file
 * listed here is either Kernel-only (deleted with the Kernel code after the go) or means "the
 * accounts' chain" and moves to `ACCOUNT_CHAIN_ID` in its slice. The list only shrinks: a listed
 * file that no longer names the constant fails too, so the entry is removed with the change.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SELF = relative(REPO, fileURLToPath(import.meta.url)).split(sep).join("/");

const ROOTS = [
  "apps/web/src",
  "apps/web/test",
  "apps/web/scripts",
  "apps/server/src",
  "apps/server/scripts",
  "apps/server/test",
  "packages/shared/src",
  "packages/shared/test",
  "packages/embed/src",
  "packages/embed/test",
  "apps/registry/src",
];

const ALLOWED = new Set([
  // where it is defined, and the test that pins the Kernel and its names to one chain
  "packages/shared/src/kernel/chain.ts",
  "packages/shared/test/kernel/chain.test.ts",
  "packages/shared/test/account-stack.test.ts",
  "packages/shared/src/account/stack.ts",
  "packages/shared/src/sub-ens/addresses.ts",
  // server: Kernel-only
  "apps/server/src/lib/auth/kernel-deployed.ts",
  "apps/server/src/lib/auth/kernel-owner.ts",
  "apps/server/src/lib/auth/smart-wallet-client.ts",
  "apps/server/src/lib/health/probes.ts",
  "apps/server/src/routes/zerodev-policy.ts",
  "apps/server/test/health-alarms.test.ts",
  "apps/server/test/kernel-deployed-chain.test.ts",
  "apps/server/test/kernel-owner-rotation.test.ts",
  "apps/server/test/zerodev-policy.test.ts",
  // client: Kernel-only, or the accounts' chain (5b moves those to ACCOUNT_CHAIN_ID)
  "apps/web/src/lib/auth/auth-store.svelte.ts",
  "apps/web/src/lib/auth/guardian-address.ts",
  "apps/web/src/lib/auth/kernel-account.ts",
  "apps/web/src/lib/auth/owned-accounts-scan.ts",
  "apps/web/src/lib/creator/dashboard/Dashboard.svelte",
  "apps/web/src/lib/creator/seating/SeatsPanel.svelte",
  "apps/web/src/lib/keyring/organiser-event-scan.ts",
  "apps/web/src/lib/ledger2/organiser-changes-live.ts",
  "apps/web/src/lib/seating/seat-map-source.ts",
  "apps/web/src/lib/sub-ens/discard-availability.ts",
  "apps/web/src/lib/sub-ens/release-rails.ts",
  "apps/web/test/guardian-address.test.ts",
  "apps/web/test/sub-ens-release-rails.test.ts",
  "apps/web/test/sub-ens-release-typed-data.test.ts",
  "packages/embed/src/seatframe/SeatFrame.svelte",
]);

function* walk(dir: string): Generator<string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (n === "node_modules" || n.startsWith("dist")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(ts|mts|cts|js|mjs|svelte)$/.test(n)) yield p;
  }
}

test("KERNEL_CHAIN_ID is named only by the listed files, and every listed file still names it", () => {
  const found = new Set<string>();
  for (const root of ROOTS) {
    for (const file of walk(join(REPO, root))) {
      const rel = relative(REPO, file).split(sep).join("/");
      if (rel === SELF) continue;
      if (/\bKERNEL_CHAIN_ID\b/.test(readFileSync(file, "utf8"))) found.add(rel);
    }
  }
  const extra = [...found].filter((f) => !ALLOWED.has(f));
  assert.deepEqual(extra, [], "read ACCOUNT_CHAIN_ID (@woco/shared/account/stack) for the accounts' chain");
  const gone = [...ALLOWED].filter((f) => !found.has(f));
  assert.deepEqual(gone, [], "no longer names KERNEL_CHAIN_ID: remove it from ALLOWED");
});
