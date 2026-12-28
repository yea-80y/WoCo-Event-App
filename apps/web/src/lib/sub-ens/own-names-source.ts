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
import { namesRecordTopic } from "@woco/shared/sub-ens/names-record";
import type { ApiResponse } from "@woco/shared";
import type { OwnedSubEnsName } from "../api/sub-ens.js";
import { readNameRecords, type NameRead } from "./name-records.js";
import { NamesListStuck, namesListOf } from "./names-list.js";
import { liveNamesFeedIO, type NamesFeedIO } from "./names-record-io.js";
import { ownNameRows, type OwnNameRow, type OwnProfileLabel } from "./own-names.js";
import { SUB_ENS_CHAIN_ID } from "./rpc.js";

/** `stuck`: the list's newest versions read as lost (`names-list.ts`): "Your domains" offers to start it again. */
export type OwnNamesResult = { status: "ok"; rows: OwnNameRow[] } | { status: "unknown"; stuck?: true };

export interface OwnNamesDeps {
  safe: boolean;
  chainId: SubEnsChainId;
  registry: string;
  /** The account that holds the names, or null when signed out. */
  account(): Promise<string | null>;
  /** The content-feed signer's address, never prompting; null when this device has none yet. */
  signerAddress(): Promise<string | null>;
  io: Pick<NamesFeedIO, "readBase" | "readAt">;
  /** The label in the account's own profile (`readOwnProfileLabel`): "unknown" unless read conclusively. */
  readProfileLabel(account: string, signer: string): Promise<OwnProfileLabel>;
  readChain(labels: readonly string[]): Promise<NameRead | null>;
  /** The server's list, Kernel stack only. */
  server(): Promise<ApiResponse<{ names: OwnedSubEnsName[] }>>;
}

const UNKNOWN = { status: "unknown" } as const;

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

  const topic = namesRecordTopic(deps.chainId, deps.registry, account);
  const [base, profile] = await Promise.all([
    deps.io.readBase(signer, topic).catch(() => null),
    deps.readProfileLabel(account, signer).catch(() => UNKNOWN),
  ]);
  if (!base || profile.status !== "found") return UNKNOWN;
  // A found head from an inconclusive scan may not be the newest: a name saved a moment ago could be missing.
  if (base.read.status === "found" && !base.read.scanClean) return UNKNOWN;
  let listed: string[];
  try {
    listed = (await namesListOf(base.read, signer, topic, deps.io)).map((e) => e.label);
  } catch (e) {
    return e instanceof NamesListStuck ? { status: "unknown", stuck: true } : UNKNOWN;
  }

  const labels = [...new Set([...listed, ...(profile.label ? [profile.label] : [])])];
  if (labels.length === 0) return { status: "ok", rows: [] };
  const chain = await deps.readChain(labels);
  if (!chain) return UNKNOWN;
  return { status: "ok", rows: ownNameRows({ account, records: chain.records, profileLabel: profile.label }) };
}

export type OwnProfileName = { status: "ok"; label: string | null } | { status: "unknown" };

/**
 * The account's profile name alone, for a screen that shows only that (the member home): under Safe the
 * label in its own profile and one chain read of that one name - no list read; null when it has none or
 * the chain says another account holds it. Under the Kernel, the server's row with the profile role.
 */
export async function ownProfileName(deps: OwnNamesDeps = liveOwnNamesDeps()): Promise<OwnProfileName> {
  if (!deps.safe) {
    const res = await deps.server().catch(() => null);
    if (!res?.ok || !res.data) return UNKNOWN;
    return { status: "ok", label: res.data.names.find((n) => n.role === "profile")?.label ?? null };
  }
  const account = (await deps.account())?.toLowerCase();
  const signer = await deps.signerAddress();
  if (!account || !signer) return UNKNOWN;
  const profile = await deps.readProfileLabel(account, signer).catch(() => UNKNOWN);
  if (profile.status !== "found") return UNKNOWN;
  if (!profile.label) return { status: "ok", label: null };
  const chain = await deps.readChain([profile.label]);
  if (!chain) return UNKNOWN;
  const rows = ownNameRows({ account, records: chain.records, profileLabel: profile.label });
  return { status: "ok", label: rows.find((r) => r.role === "profile")?.label ?? null };
}

export type OwnNamePointer = { status: "ok"; contentHash: string | null } | { status: "unknown" };

/**
 * The Swarm collection one of the account's names points at now, or null when it points at none or
 * this account does not hold it: the picker's "is the name updated yet?" poll (Fable 12-15, Q6.2).
 * Under Safe one chain read of that one name, no list; under the Kernel the server's list, as before.
 */
export async function ownNamePointer(label: string, deps: OwnNamesDeps = liveOwnNamesDeps()): Promise<OwnNamePointer> {
  const name = label.toLowerCase();
  if (!deps.safe) {
    const res = await deps.server().catch(() => null);
    if (!res?.ok || !res.data) return UNKNOWN;
    return { status: "ok", contentHash: res.data.names.find((n) => n.label.toLowerCase() === name)?.contentHash ?? null };
  }
  const account = (await deps.account())?.toLowerCase();
  if (!account) return UNKNOWN;
  const chain = await deps.readChain([name]);
  const record = chain?.records.find((r) => r.label === name);
  if (!record) return UNKNOWN;
  return { status: "ok", contentHash: record.owner === account ? record.swarmHash : null };
}

/** True when the list is the account's own (the Safe stack): only then may a screen offer "Add a name you hold". */
export const NAMES_LIST_IS_OWN: boolean = ACCOUNT_STACK === "safe";

export function liveOwnNamesDeps(): OwnNamesDeps {
  const auth = async () => (await import("../auth/auth-store.svelte.js")).auth;
  return {
    safe: NAMES_LIST_IS_OWN,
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
