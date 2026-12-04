/**
 * The build's own RPC per chain (`VITE_CHAIN_RPC`), parsed in ONE place: the browser reads
 * through it (`read-rpc.ts`) and `vite.config.ts` refuses a malformed value and adds each
 * origin to the app's CSP, so a set override is never blocked by the page's own policy.
 *
 * Plain on purpose (no imports, no `import.meta.env`): Vite loads it in Node at config time.
 *
 * Format: `<chainId>=<https url>` entries, comma-separated, one per chain, e.g.
 * `8453=https://base.example/v2/<key>`. The URL ships in the bundle: only a key that its
 * provider limits to our origins belongs in it.
 */

export const CHAIN_RPC_ENV_VAR = "VITE_CHAIN_RPC";

export function parseChainRpcOverride(raw: string | undefined): Map<number, string> {
  const out = new Map<number, string>();
  for (const entry of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf("=");
    const id = eq > 0 ? entry.slice(0, eq).trim() : "";
    const url = eq > 0 ? entry.slice(eq + 1).trim() : "";
    if (!/^[1-9][0-9]*$/.test(id)) throw new Error(`${CHAIN_RPC_ENV_VAR}: "${entry}" does not start with a chain id and "="`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${CHAIN_RPC_ENV_VAR}: "${entry}" has no URL`);
    }
    if (parsed.protocol !== "https:") throw new Error(`${CHAIN_RPC_ENV_VAR}: "${entry}" is not https`);
    const chainId = Number(id);
    if (out.has(chainId)) throw new Error(`${CHAIN_RPC_ENV_VAR}: chain ${chainId} is named twice`);
    out.set(chainId, url);
  }
  return out;
}

/** Each override's origin, once: what the app's CSP must also allow. */
export function chainRpcOverrideOrigins(raw: string | undefined): string[] {
  return [...new Set([...parseChainRpcOverride(raw).values()].map((u) => new URL(u).origin))];
}
