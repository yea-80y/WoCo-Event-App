/**
 * The account's ledger v2 events, from the chain (`@woco/shared/ticket/ledger2-scan`):
 * the browser's wiring of that scan to the ledger's chain's log endpoints
 * (`organiserChainRpcs`: on the Kernel's chain the owner scan's, the ZeroDev RPC first),
 * in the page size they serve. A page is tried on each endpoint in turn; one that fails
 * on all of them marks the scan incomplete, never empty. Loaded on the removal path only.
 */
import type { OrganiserEventScan, OrganiserEventScanIO } from "@woco/shared/ticket/ledger2-scan";
import type { Ledger2Deployment, OrganiserKeyEventState } from "@woco/shared/ticket/ledger2";

/** The two calls the scan makes of a client: viem's `getBlockNumber` and `getLogs`. */
export interface ScanClient {
  getBlockNumber(): Promise<bigint>;
  getLogs(args: {
    address: `0x${string}`;
    event: unknown;
    args?: Record<string, unknown>;
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<Array<{ args: Record<string, unknown> }>>;
}

/** The scan's IO over `clients` in order, for the ledger at `ledger`. */
export async function organiserEventScanIO(ledger: string, clients: readonly ScanClient[]): Promise<OrganiserEventScanIO> {
  const [{ parseAbiItem }, { LEDGER2_REGISTERED_EVENT, LEDGER2_SPONSOR_ADDED_EVENT }] = await Promise.all([
    import("viem"),
    import("@woco/shared/ticket/ledger2"),
  ]);
  const address = ledger as `0x${string}`;
  const registered = parseAbiItem(LEDGER2_REGISTERED_EVENT);
  const sponsorAdded = parseAbiItem(LEDGER2_SPONSOR_ADDED_EVENT);

  // The highest head each endpoint has shown: an endpoint behind `to` is asked again,
  // never trusted for the page.
  const seen = new Map<ScanClient, bigint>();

  /**
   * One page from the first endpoint that has reached `to` and answers. Checked BEFORE
   * the read: a node behind the page's end serves the logs it has with no error, and a
   * short page would read as a whole one (Fable sign-off 2026-11-02).
   */
  async function page<T>(to: number, read: (c: ScanClient) => Promise<T>): Promise<T> {
    let lastErr: unknown = new Error(`no endpoint has reached block ${to}`);
    for (const c of clients) {
      try {
        if ((seen.get(c) ?? -1n) < BigInt(to)) {
          const head = await c.getBlockNumber();
          seen.set(c, head);
          if (head < BigInt(to)) {
            lastErr = new Error(`endpoint at block ${head}, page ends at ${to}`);
            continue;
          }
        }
        return await read(c);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  return {
    sponsorsAdded: (from, to) =>
      page(to, async (c) => {
        const logs = await c.getLogs({ address, event: sponsorAdded, fromBlock: BigInt(from), toBlock: BigInt(to) });
        return logs.map((l) => String(l.args.sponsor ?? ""));
      }),
    registered: (organiser, registrants, from, to) =>
      page(to, async (c) => {
        const logs = await c.getLogs({
          address,
          event: registered,
          args: { organiser, registrant: [...registrants] },
          fromBlock: BigInt(from),
          toBlock: BigInt(to),
        });
        return logs.map((l) => String(l.args.eventId ?? ""));
      }),
  };
}

/**
 * The head every page of one scan stops at, from the first endpoint that answers. Not
 * the lowest head of all of them (offered 2026-11-02, to save a retry): an endpoint hours
 * behind would end the scan before the flip, and events registered since would be missed
 * by a scan that reads as complete. A lagging endpoint is skipped per page instead.
 */
async function headOf(clients: readonly ScanClient[]): Promise<number> {
  let lastErr: unknown = new Error("no endpoint for the ledger's chain");
  for (const c of clients) {
    try {
      return Number(await c.getBlockNumber());
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Every event `organiser` has on `deployment` (on the ledger's chain), in pages of `window`
 * blocks. Incomplete (never thrown) when the chain cannot be read at all, so a caller that
 * may proceed on a partial list can. `clients` + `window` replace the chain's own endpoints.
 */
export async function scanOwnLedger2Events(
  organiser: string,
  deployment: Ledger2Deployment,
  clients?: readonly ScanClient[],
  window?: number,
): Promise<OrganiserEventScan> {
  const { scanOrganiserEvents } = await import("@woco/shared/ticket/ledger2-scan");
  try {
    const src = clients ? { clients, window } : await defaultClients();
    const head = await headOf(src.clients);
    return await scanOrganiserEvents(await organiserEventScanIO(deployment.address, src.clients), organiser, deployment.deployBlock, head, src.window);
  } catch (e) {
    console.warn("[keyring] could not read your events onchain:", e);
    return { ids: [], complete: false };
  }
}

/**
 * The ledger v2 this build moves organiser keys on: the shared table, else - where it is
 * empty (dev, sandbox) - the ledger this build's server registers on, as `address` or
 * `address:deployBlock` in VITE_WOCO_LEDGER2_ADDRESS (`parseLedger2Override`).
 */
export async function ownLedger2Deployment(): Promise<Ledger2Deployment | null> {
  const [{ ticketLedger2Deployment, parseLedger2Override }, { LEDGER_CHAIN_ID }] = await Promise.all([
    import("@woco/shared/ticket/ledger2"),
    import("../chain/read-rpc.js"),
  ]);
  return (
    ticketLedger2Deployment(LEDGER_CHAIN_ID) ??
    parseLedger2Override(import.meta.env.VITE_WOCO_LEDGER2_ADDRESS as string | undefined)
  );
}

/**
 * The same ledger, when a changed organiser key has to be moved event by event. Null on one that
 * keeps a single key per account: the key ring's own operation changes that one, for every event.
 */
export const ledgerWithEventKeys = (ours = ownLedger2Deployment) => ownLedgerKeyed("per-event", ours);

/** The same ledger, when it keeps one organiser key per account; null on any other. */
export const ledgerWithAccountKeys = (ours = ownLedger2Deployment) => ownLedgerKeyed("per-account", ours);

async function ownLedgerKeyed(
  how: "per-event" | "per-account",
  ours: () => Promise<Ledger2Deployment | null>,
): Promise<Ledger2Deployment | null> {
  const [own, { ledgerTraits }] = await Promise.all([ours(), import("@woco/shared/ticket/ledger-traits")]);
  return own && ledgerTraits(own.version).organiserKey === how ? own : null;
}

/** The two reads `organiserKeysDue` makes - the live ones, or a test's. */
export interface OrganiserKeysDueIO {
  scan(organiser: string, deployment: Ledger2Deployment): Promise<OrganiserEventScan>;
  states(ledger: string, ids: string[]): Promise<OrganiserKeyEventState[] | "error">;
}

const liveDueIO: OrganiserKeysDueIO = {
  scan: (organiser, deployment) => scanOwnLedger2Events(organiser, deployment),
  states: async (ledger, ids) => (await import("../auth/kernel-account.js")).readOrganiserKeyStates(ledger, ids),
};

/**
 * The account's events on `deployment` not yet on `key`, in the order to move them:
 * found from the chain (plus `extraIds`, which only add), each re-read live, and
 * `planOrganiserKeyMoves` decides.
 *
 * POLARITY. `strict` false (before a removal's flip): nothing here stops the removal - an
 * unreadable chain carries what was found, or nothing, since refusing would leave the
 * removed passkey in charge of the whole account. `strict` true (every later catch-up):
 * throws unless the WHOLE chain was read, so the work is never counted done on a partial
 * read.
 */
export async function organiserKeysDue(
  parent: string,
  key: string,
  deployment: Ledger2Deployment,
  opts: { strict: boolean; extraIds?: readonly string[] },
  io: OrganiserKeysDueIO = liveDueIO,
): Promise<{ ledger: string; ids: string[] }> {
  const scan = await io.scan(parent, deployment);
  if (opts.strict && !scan.complete) throw new Error("Couldn't read all of your events onchain - will retry.");
  const ids = new Set([...scan.ids, ...(opts.extraIds ?? [])]);
  const states = await io.states(deployment.address, [...ids]);
  if (states === "error") {
    if (opts.strict) throw new Error("Couldn't read your events onchain - will retry.");
    return { ledger: deployment.address, ids: [] };
  }
  const { planOrganiserKeyMoves } = await import("@woco/shared/ticket/ledger2");
  return { ledger: deployment.address, ids: planOrganiserKeyMoves(states, parent, key, Date.now() / 1000) };
}

/** The ledger's chain's log endpoints and the page size they serve (none: the scan reads incomplete). */
async function defaultClients(): Promise<{ clients: ScanClient[]; window: number | undefined }> {
  const [{ createPublicClient, http }, { LEDGER_CHAIN_ID, organiserChainRpcs, viemChain }] = await Promise.all([
    import("viem"),
    import("../chain/read-rpc.js"),
  ]);
  const { logs } = await organiserChainRpcs(LEDGER_CHAIN_ID);
  if (!logs || logs.urls.length === 0) return { clients: [], window: undefined };
  const chain = await viemChain(LEDGER_CHAIN_ID);
  return {
    clients: logs.urls.map((url) => createPublicClient({ chain, transport: http(url, { timeout: 60_000 }) }) as unknown as ScanClient),
    window: logs.window,
  };
}
