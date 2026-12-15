/**
 * The build's own RPC per chain (`VITE_CHAIN_RPC`), parsed in ONE place: the browser reads
 * through it (`read-rpc.ts`), and every build config parses it so a malformed value stops the
 * build (`vite.config.ts` also adds each origin to the app's CSP, so a set override is never
 * blocked by the page's own policy).
 *
 * No `import.meta.env` here: Vite loads it in Node at config time.
 *
 * Format: `<chainId>=<https url>` entries, comma-separated, one per chain, e.g.
 * `8453=https://base.example/v2/<key>`. The chain must be one the public table knows.
 *
 * The URL ships in every bundle that reads a chain: the app, AND the websites and event pages
 * that run on organisers' own domains. A key limited to our origins is refused there: the
 * seat map falls through to the public endpoints, but name reads and the dashboard's order
 * reads take the first endpoint only, so they fail off our origins. An origin limit only stops other
 * websites: anyone can copy the key and send our `Origin` from a script. Cap its spend and
 * its methods at the provider. A key cannot be taken back out of a published site.
 */
import { chainName } from "@woco/shared/chain/public-rpc";

export const CHAIN_RPC_ENV_VAR = "VITE_CHAIN_RPC";

export function parseChainRpcOverride(raw: string | undefined): Map<number, string> {
  const out = new Map<number, string>();
  // Errors never print the entry: its URL may carry a key, and Vite prints the message.
  for (const [i, entry] of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean).entries()) {
    const eq = entry.indexOf("=");
    const id = eq > 0 ? entry.slice(0, eq).trim() : "";
    const url = eq > 0 ? entry.slice(eq + 1).trim() : "";
    if (!/^[1-9][0-9]*$/.test(id)) throw new Error(`${CHAIN_RPC_ENV_VAR}: entry ${i + 1} does not start with a chain id and "="`);
    const chainId = Number(id);
    if (chainName(chainId) === null) throw new Error(`${CHAIN_RPC_ENV_VAR}: chain ${chainId} is not one this build reads`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${CHAIN_RPC_ENV_VAR}: chain ${chainId} has no URL`);
    }
    if (parsed.protocol !== "https:") throw new Error(`${CHAIN_RPC_ENV_VAR}: chain ${chainId}'s URL is not https`);
    // A browser refuses to fetch a URL with credentials, and the origin goes into the CSP as written.
    if (parsed.username || parsed.password) throw new Error(`${CHAIN_RPC_ENV_VAR}: chain ${chainId}'s URL carries a user name or password`);
    if (!/^[a-z0-9.-]+$/.test(parsed.hostname)) throw new Error(`${CHAIN_RPC_ENV_VAR}: chain ${chainId}'s host is not a plain host name`);
    if (out.has(chainId)) throw new Error(`${CHAIN_RPC_ENV_VAR}: chain ${chainId} is named twice`);
    out.set(chainId, url);
  }
  return out;
}

/** Each override's origin, once: what the app's CSP must also allow. */
export function chainRpcOverrideOrigins(raw: string | undefined): string[] {
  return [...new Set([...parseChainRpcOverride(raw).values()].map((u) => new URL(u).origin))];
}
