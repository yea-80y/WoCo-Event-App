// Reads a dependency's shipped source for the tests that pin SDK behaviour.
//
// npm places a package under apps/web/node_modules or hoists it to the root as the
// lockfile shifts: the @web3auth/modal 11.4.2 -> 11.4.3 patch moved an unchanged
// @web3auth/auth 11.8.3 to the root (2026-11-02), and a fixed path then read nothing.
// Look the way Node resolves from apps/web: its own node_modules first, then the root.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOTS = ["../node_modules/", "../../../node_modules/"].map((r) => new URL(r, import.meta.url));

export function sdkPath(rel: string): URL {
  for (const root of ROOTS) {
    const url = new URL(rel, root);
    if (existsSync(url)) return url;
  }
  throw new Error(`not in apps/web or root node_modules: ${rel}`);
}

export const readSdk = (rel: string): string => readFileSync(sdkPath(rel), "utf8");

/**
 * The one shipped ESM file of `pkg` whose source contains `marker`.
 *
 * Found by what the code is, not where it sits: @web3auth/modal 11.5 (and
 * @web3auth/auth 12, base-controllers 11) bundle each package into chunks whose
 * names are their build's (`chunks/noModal.js`), and every one of the fixed paths
 * these tests read moved at once. Exactly one file must match, so a marker that is
 * not unique fails here rather than pinning the wrong copy.
 */
export function readSdkContaining(pkg: string, marker: string): string {
  const root = dirname(fileURLToPath(sdkPath(`${pkg}/package.json`)));
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".js") && readFileSync(path, "utf8").includes(marker)) hits.push(path);
    }
  };
  walk(join(root, "dist", "lib.esm"));
  if (hits.length !== 1) {
    const where = hits.map((h) => relative(root, h)).join(", ") || "none";
    throw new Error(`${pkg}: ${hits.length} shipped files contain ${JSON.stringify(marker)}, want exactly 1 (${where})`);
  }
  return readFileSync(hits[0], "utf8");
}

/**
 * One source module of a bundled chunk: from its `// src/<path>` banner to the next.
 *
 * A chunk such as @web3auth/modal's modalManager.js holds the whole UI; a check like
 * "the email box sets no autocapitalize" must look at that one component, not at
 * every component bundled beside it. Exactly one banner must match.
 */
export function sdkModule(chunk: string, sourcePath: string): string {
  const banner = `// ${sourcePath}\n`;
  const at = chunk.indexOf(banner);
  if (at < 0 || chunk.indexOf(banner, at + 1) >= 0) throw new Error(`want exactly one module banner ${JSON.stringify(banner.trim())}`);
  const next = chunk.indexOf("\n// src/", at + banner.length);
  return chunk.slice(at, next < 0 ? chunk.length : next);
}
