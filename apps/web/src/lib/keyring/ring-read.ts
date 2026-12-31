/**
 * Read an account's key ring by the reference its anchor names (#186): every chunk is
 * fetched from the gateway and checked against the address its parent names, so the
 * bytes are exactly the ring the chain points at, whoever served them.
 *
 * Lazy: loads the ring parser (the lattice code comes with it).
 */
import { WOCO_GATEWAY_URL } from "../swarm/gateways.js";
import { swarmFetch } from "../swarm/own-node.js";

/**
 * The longest a whole ring read may take (every chunk of it). Sign-in, the doors read and an email sign-in's key
 * check wait on it, and the doors read keeps its promise for the tab: a read that never answers must end as an
 * error, never hang (Fable PR 1 sign-off, PR 2 entry condition).
 */
export const RING_READ_TIMEOUT_MS = 20_000;

export async function fetchKeyRing(ref: string, timeoutMs: number = RING_READ_TIMEOUT_MS) {
  const [{ readBytesTree }, { parseKeyRing, MAX_KEY_RING_BYTES }] = await Promise.all([
    import("@woco/shared/swarm/bytes-tree"),
    import("@woco/shared/keyring/ring"),
  ]);
  const signal = AbortSignal.timeout(timeoutMs);
  const bytes = await readBytesTree(
    ref,
    async (address) => {
      const res = await swarmFetch(`${WOCO_GATEWAY_URL}/chunks/${address}`, { signal });
      if (!res.ok) throw new Error(`gateway HTTP ${res.status} for ring chunk ${address}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    MAX_KEY_RING_BYTES,
  );
  return parseKeyRing(bytes);
}
