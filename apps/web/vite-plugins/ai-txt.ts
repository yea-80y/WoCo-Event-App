import type { Plugin } from "vite";
// By path: Vite bundles a relative import into its config, but leaves a package for Node to load,
// and Node cannot follow the .js names inside our TypeScript source.
import { EMAIL_TXT } from "../../../packages/shared/src/ai/email-instructions.js";
import { AI_TXT } from "../../../packages/shared/src/ai/instructions.js";
import { PASSKEY_HELP_TXT } from "../../../packages/shared/src/ai/passkey-help.js";

/**
 * Serves WoCo's instructions for AI assistants at `/ai.txt`, written from the code that reads
 * what an assistant makes, and again at `/llms.txt`, where some look by themselves. `/passkey.txt` is
 * what it reads when somebody is stuck signing in, `/email.txt` to write to their contacts. Not files in `public/`: the website and event-page
 * builds copy that folder too, so every organiser's own site would carry them.
 */
const PAGES = { "ai.txt": AI_TXT, "llms.txt": AI_TXT, "passkey.txt": PASSKEY_HELP_TXT, "email.txt": EMAIL_TXT };

export function aiTxt(): Plugin {
  return {
    name: "woco:ai-txt",
    configureServer(server) {
      for (const [name, source] of Object.entries(PAGES)) {
        server.middlewares.use(`/${name}`, (_req, res) => {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end(source);
        });
      }
    },
    generateBundle() {
      for (const [fileName, source] of Object.entries(PAGES)) this.emitFile({ type: "asset", fileName, source });
    },
  };
}
