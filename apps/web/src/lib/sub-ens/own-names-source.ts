/**
 * "Your domains": the ONE place the app asks which names this account holds (Fable 12-15, Q6). Every
 * screen that lists names goes through here.
 *
 * Under the Kernel stack the answer is the server's (`GET /api/sub-ens/owned`, which scans Arbitrum).
 * Under the Safe stack no server is asked: the account's own list (`names-record-io.ts`) and the label
 * in its own profile, then ONE chain read of all of them (`readNameRecords`), and only names the chain
 * says this account holds are rows (`ownNameRows`).
 *
 * The answer cannot read as empty when it is not (Q5): a list or profile that could not be read, a
 * head from an inconclusive scan, a chain that could not be read, or no signer address on this device
 * is "unknown" - a screen says "couldn't check", and nothing acts on it. "ok" with no rows means the
 * list and the profile were read and name nothing this account holds.
 */

import { SUB_ENS_DEPLOYMENTS, type SubEnsChainId } from "@woco/shared";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";
import { namesRecordTopic, parseNamesRecord } from "@woco/shared/sub-ens/names-record";
import type { ApiResponse } from "@woco/shared";
import type { OwnedSubEnsName } from "../api/sub-ens.js";
import { readNameRecords, type NameRead } from "./name-records.js";
import { liveNamesFeedIO, type NamesFeedIO } from "./names-record-io.js";
import { ownNameRows, type OwnNameRow, type OwnProfileLabel } from "./own-names.js";
import { SUB_ENS_CHAIN_ID } from "./rpc.js";

export type OwnNamesResult = { status: "ok"; rows: OwnNameRow[] } | { status: "unknown" };

export interface OwnNamesDeps {
  safe: boolean;
  chainId: SubEnsChainId;
  registry: string;
  /** The account that holds the names, or null when signed out. */
  account(): Promise<string | null>;
  /** The content-feed signer's address, never prompting; null when this device has none yet. */
  signerAddress(): Promise<string | null>;
  io: Pick<NamesFeedIO, "readBase">;
  /** The label in the account's own profile (`readOwnProfileLabel`): "unknown" unless read conclusively. */
  readProfileLabel(account: string, signer: string): Promise<OwnProfileLabel>;
  readChain(labels: readonly string[]): Promise<NameRead | null>;
  /** The server's list, Kernel stack only. */
  server(): Promise<ApiResponse<{ names: OwnedSubEnsName[] }>>;
}

const UNKNOWN: OwnNamesResult = { status: "unknown" };

export async function ownNames(deps: OwnNamesDeps = liveOwnNamesDeps()): Promise<OwnNamesResult> {
  if (!deps.safe) {
    const res = await deps.server().catch(() => null);
    if (!res?.ok || !res.data) return UNKNOWN;
    // A row from a server older than #484 carries no role; screens have always read that as bindable.
    return { status: "ok", rows: res.data.names.map((n) => ({ ...n, role: n.role ?? "free" })) };
  }

  const account = (await deps.account())?.toLowerCase();
  const signer = await deps.signerAddress();
  if (!account || !signer) return UNKNOWN;

  const [base, profile] = await Promise.all([
    deps.io.readBase(signer, namesRecordTopic(deps.chainId, deps.registry, account)).catch(() => null),
    deps.readProfileLabel(account, signer).catch(() => UNKNOWN),
  ]);
  if (!base || profile.status !== "found") return UNKNOWN;
  const read = base.read;
  let listed: string[];
  if (read.status === "absent") listed = [];
  else if (read.status === "found" && read.scanClean) {
    const entries = parseNamesRecord(read.value);
    if (entries === null) return UNKNOWN;
    listed = entries.map((e) => e.label);
  } else return UNKNOWN;

  const labels = [...new Set([...listed, ...(profile.label ? [profile.label] : [])])];
  if (labels.length === 0) return { status: "ok", rows: [] };
  const chain = await deps.readChain(labels);
  if (!chain) return UNKNOWN;
  return { status: "ok", rows: ownNameRows({ account, records: chain.records, profileLabel: profile.label }) };
}

export function liveOwnNamesDeps(): OwnNamesDeps {
  const auth = async () => (await import("../auth/auth-store.svelte.js")).auth;
  return {
    safe: ACCOUNT_STACK === "safe",
    chainId: SUB_ENS_CHAIN_ID,
    registry: SUB_ENS_DEPLOYMENTS[SUB_ENS_CHAIN_ID].registry,
    account: async () => (await auth()).parent ?? null,
    signerAddress: async () => (await auth()).getContentFeedSignerAddress(),
    io: liveNamesFeedIO,
    readProfileLabel: async (account, signer) => (await import("../api/profiles.js")).readOwnProfileLabel(account, signer),
    readChain: (labels) => readNameRecords(labels),
    server: async () => (await import("../api/sub-ens.js")).getOwnedSubEns(),
  };
}
