/**
 * Env-side chains bound to the accounts' chain at boot (Phase 5, Fable consult 12-03, answer 1).
 *
 * `ACCOUNT_CHAIN_ID` comes from the build (`@woco/shared/account/stack`); `SUB_ENS_CHAIN_ID` comes
 * from env. A holder proves control of a name with an account that exists on one chain, so a
 * names chain that is not the accounts' chain is a release rail that refuses every holder, with
 * an error that reads like a bad signature. Refused at boot instead, beside the ledger2 check in
 * `assertEventContractConfig`: a Safe build cannot start on the Kernel env, nor the reverse.
 *
 * MUST be called outside any catch during startup.
 */

import { ACCOUNT_CHAIN_ID, ACCOUNT_STACK } from "@woco/shared/account/stack";
import { SAFE_HOLDER_PINS } from "@woco/shared/safe/message";

export function assertAccountChainConfig(): void {
  const raw = process.env.SUB_ENS_CHAIN_ID;
  if (raw !== undefined) {
    const id = /^[0-9]{1,12}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
    if (id !== ACCOUNT_CHAIN_ID) {
      throw new Error(
        `SUB_ENS_CHAIN_ID=${JSON.stringify(raw)}, but ${ACCOUNT_STACK} accounts live on chain ${ACCOUNT_CHAIN_ID}: ` +
          `names must be on the accounts' chain. Set it to ${ACCOUNT_CHAIN_ID}, or unset it.`,
      );
    }
  }
  if (ACCOUNT_STACK === "safe") assertSafeNamesPins(process.env);
}

/**
 * A Safe signs a name statement only for the registry and registrar compiled into the build
 * (`SAFE_HOLDER_PINS`, Phase 3 rule 16), so an address override that differs from them is a
 * server whose every release and pointer change the browser refuses to sign - and whose mints
 * and gateway answers come from another contract. The Kernel env sets both to the Arbitrum pair:
 * a Safe build refuses to boot on it rather than quietly reading Arbitrum's addresses on Base.
 * Exported for the test: the Kernel build never reaches it through the selector.
 */
export function assertSafeNamesPins(env: Record<string, string | undefined>): void {
  const pins = [
    ["SUB_ENS_REGISTRY_ADDRESS", SAFE_HOLDER_PINS.registry],
    ["SUB_ENS_REGISTRAR_ADDRESS", SAFE_HOLDER_PINS.registrar],
  ] as const;
  for (const [name, pinned] of pins) {
    const raw = env[name];
    if (raw === undefined || raw.trim().toLowerCase() === pinned.toLowerCase()) continue;
    throw new Error(`${name}=${JSON.stringify(raw)}, but Safe accounts sign names only for ${pinned}: unset it.`);
  }
  // The gateway's cutover window serves a second registry's names. It cannot bridge the move to Base (the
  // gateway refuses another chain first) and a later Base redeploy moves the compiled pins in the same release,
  // so on a Safe build it may only name the pinned registry - rather than log a window that is not open.
  const cutover = env.ENS_GATEWAY_REGISTRY_ADDRESSES;
  if (cutover !== undefined) {
    const listed = [...new Set(cutover.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0))];
    if (listed.length !== 1 || listed[0] !== SAFE_HOLDER_PINS.registry.toLowerCase()) {
      throw new Error(`ENS_GATEWAY_REGISTRY_ADDRESSES=${JSON.stringify(cutover)}, but Safe accounts' names are only at ${SAFE_HOLDER_PINS.registry}: unset it.`);
    }
  }
}
