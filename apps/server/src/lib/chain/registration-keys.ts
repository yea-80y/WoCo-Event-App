/**
 * The organiser keys our own registrations gave an account's events, read from the chain
 * (ledger v3, for `lib/event/account-key-rule.ts`).
 *
 * Every registration this server sends has an id made of (chain, ledger, sponsor, number),
 * and the ledger says how many there are, so they can be walked with no log scan. The server's
 * own `onchain-events.json` cannot answer this: it names no organiser, it can be lost, and a
 * registration that landed as the server stopped may not be in it. Events a stranger
 * registered naming our organiser are not walked: we never sell them.
 *
 * What is remembered is only what was read at a `safe` block, which cannot be reorganised
 * away; anything newer is read again each time. An event's own key never changes on v3, and
 * the caller asks only while the account has set no account key, which is when
 * `getOrganiserKey` answers with it.
 */

import { Contract, JsonRpcProvider } from "ethers";
import { contractKey, getChainRpcUrl, type EventContractTarget } from "./event-contract.js";
import { getSponsorAddress } from "./sponsor-wallet.js";

/**
 * Sponsor addresses that have registered events on ledger v3 and no longer do. Add the old
 * address in the same change that replaces the sponsor key: its events stay their organisers'.
 */
const PAST_SPONSORS: readonly string[] = [];

export interface RegistrationKeyReads {
  /** Block numbers: the newest that can no longer be reorganised away, and the newest. */
  heads(): Promise<{ safe: number; latest: number }>;
  /** How many events `sponsor` has registered, at `block`. */
  count(sponsor: string, block: number): Promise<number>;
  /** Registrations `from`..`to` (exclusive) of `sponsor`, at `block`, in order. */
  entries(sponsor: string, from: number, to: number, block: number): Promise<{ organiser: string; key: string }[]>;
}

const ABI = [
  "function registrantNonce(address) view returns (uint256)",
  "function getEvent(bytes32 eventId) view returns (uint64 totalSupply, uint64 nextSlot, address organiser, bytes32 manifestRef)",
  "function getOrganiserKey(bytes32 eventId) view returns (address)",
] as const;
const PAGE = 25;

const providers = new Map<number, JsonRpcProvider>();
function providerFor(chainId: number): JsonRpcProvider {
  let p = providers.get(chainId);
  if (!p) providers.set(chainId, (p = new JsonRpcProvider(getChainRpcUrl(chainId))));
  return p;
}

function liveReads(target: EventContractTarget): RegistrationKeyReads {
  const provider = providerFor(target.chainId);
  const c = new Contract(target.address, ABI, provider);
  return {
    heads: async () => {
      const [safe, latest] = await Promise.all([provider.getBlock("safe"), provider.getBlock("latest")]);
      if (!safe || !latest) throw new Error("no block heads from the events RPC");
      return { safe: safe.number, latest: latest.number };
    },
    count: async (sponsor, block) => Number(await c.registrantNonce(sponsor, { blockTag: block })),
    entries: async (sponsor, from, to, block) => {
      const { deriveEventId } = await import("../event/onchain-registry.js");
      const out: { organiser: string; key: string }[] = [];
      for (let at = from; at < to; at += PAGE) {
        const ids = Array.from({ length: Math.min(PAGE, to - at) }, (_, i) =>
          deriveEventId(target.version, sponsor, at + i, target.chainId, target.address));
        out.push(...(await Promise.all(ids.map(async (id) => {
          // ethers v6 reserves `Contract.getEvent` for event-fragment lookup.
          const [ev, key] = await Promise.all([
            c.getFunction("getEvent").staticCall(id, { blockTag: block }),
            c.getOrganiserKey(id, { blockTag: block }),
          ]);
          return { organiser: (ev.organiser as string).toLowerCase(), key: (key as string).toLowerCase() };
        }))));
      }
      return out;
    },
  };
}

/** `${contract}:${sponsor}` -> its registrations read at a safe block, in order from the first. */
const settled = new Map<string, { organiser: string; key: string }[]>();
/** One walk at a time per sponsor: two would append the same page twice. */
const walks = new Map<string, Promise<unknown>>();

async function walk(k: string, sponsor: string, reads: RegistrationKeyReads): Promise<{ organiser: string; key: string }[]> {
  const known = settled.get(k) ?? [];
  const { safe, latest } = await reads.heads();
  const [safeCount, count] = await Promise.all([reads.count(sponsor, safe), reads.count(sponsor, latest)]);
  // The count only rises. Fewer than were already settled is a node behind, or another
  // chain's: an answer from it would leave registrations out.
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(safeCount) || safeCount < known.length || count < safeCount) {
    throw new Error(`registration count went backwards (${known.length} known, ${safeCount} safe, ${count} latest)`);
  }
  const page = async (from: number, to: number, block: number) => {
    const got = from < to ? await reads.entries(sponsor, from, to, block) : [];
    if (got.length !== to - from) throw new Error("a registration read came back short");
    return got;
  };
  // Kept page by page: a walk that fails part-way goes on from there next time.
  let older = known;
  while (older.length < safeCount) {
    older = [...older, ...(await page(older.length, Math.min(older.length + PAGE, safeCount), safe))];
    settled.set(k, older);
  }
  return [...older, ...(await page(safeCount, count, latest))];
}

/**
 * The keys (lowercase, each once) that our registrations naming `organiser` gave their
 * events. Throws when the chain cannot give the whole answer: never a partial one.
 */
export async function registrationKeysOf(
  target: EventContractTarget,
  organiser: string,
  opts: { sponsors?: readonly string[]; reads?: RegistrationKeyReads } = {},
): Promise<string[]> {
  const who = organiser.toLowerCase();
  const sponsors = (opts.sponsors ?? [getSponsorAddress(), ...PAST_SPONSORS]).map((s) => s.toLowerCase());
  const reads = opts.reads ?? liveReads(target);
  const keys = new Set<string>();
  for (const sponsor of new Set(sponsors)) {
    const k = `${contractKey(target)}:${sponsor}`;
    const run = (walks.get(k) ?? Promise.resolve()).catch(() => {}).then(() => walk(k, sponsor, reads));
    walks.set(k, run);
    try {
      for (const e of await run) if (e.organiser === who) keys.add(e.key);
    } finally {
      if (walks.get(k) === run) walks.delete(k);
    }
  }
  return [...keys];
}

export function _resetRegistrationKeysForTests(): void {
  settled.clear();
  walks.clear();
}
