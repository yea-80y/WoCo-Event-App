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

export function assertAccountChainConfig(): void {
  const raw = process.env.SUB_ENS_CHAIN_ID;
  if (raw === undefined) return; // the shared default, pinned equal to the accounts' chain
  const id = /^[0-9]{1,12}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (id !== ACCOUNT_CHAIN_ID) {
    throw new Error(
      `SUB_ENS_CHAIN_ID=${JSON.stringify(raw)}, but ${ACCOUNT_STACK} accounts live on chain ${ACCOUNT_CHAIN_ID}: ` +
        `names must be on the accounts' chain. Set it to ${ACCOUNT_CHAIN_ID}, or unset it.`,
    );
  }
}
