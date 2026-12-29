import type { Plugin } from "vite";
// By path: Vite bundles a relative import into its config, but leaves a package for Node to load,
// and Node cannot follow the .js names inside our TypeScript source.
import { AI_TXT } from "../../../packages/shared/src/ai/instructions.js";

/**
 * Serves WoCo's instructions for AI assistants at `/ai.txt`, written from the code that reads
 * what an assistant makes. Not a file in `public/`: the website and event-page builds copy that
 * folder too, so every organiser's own site would carry it.
 */
export function aiTxt(): Plugin {
  return {
    name: "woco:ai-txt",
    configureServer(server) {
      server.middlewares.use("/ai.txt", (_req, res) => {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end(AI_TXT);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "ai.txt", source: AI_TXT });
    },
  };
}
