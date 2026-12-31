/**
 * Builds a website or an event page without the login code: every import of the login store gets
 * src/lib/auth/signed-out.ts instead. The build fails when something that ships asks for a part of
 * the account the stand-in does not have, or when the login store ships after all.
 */
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { auth } from "../src/lib/auth/signed-out";

const at = (path: string) => fileURLToPath(new URL(`../src/lib/auth/${path}`, import.meta.url));
const STORE = at("auth-store.svelte.ts");
const STAND_IN = at("signed-out.ts");

export function signedOut(): Plugin {
  return {
    name: "woco-signed-out",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!importer || !/\/auth-store\.svelte(\.[jt]s)?$/.test(source)) return null;
      const found = await this.resolve(source, importer, { skipSelf: true });
      return found?.id === STORE ? STAND_IN : null;
    },
    generateBundle(_options, bundle) {
      const missing = new Set<string>();
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const [id, { renderedLength }] of Object.entries(chunk.modules)) {
          if (!renderedLength) continue;
          if (id === STORE) this.error(`${chunk.fileName} carries the login store`);
          const info = this.getModuleInfo(id);
          if (!info?.importedIds.includes(STAND_IN)) continue;
          for (const [, name] of (info.code ?? "").matchAll(/\bauth\.(\w+)/g)) {
            if (!(name in auth)) missing.add(`auth.${name} (${id.split("/src/").pop()})`);
          }
        }
      }
      if (missing.size) this.error(`src/lib/auth/signed-out.ts lacks what a website uses: ${[...missing].join(", ")}`);
    },
  };
}
