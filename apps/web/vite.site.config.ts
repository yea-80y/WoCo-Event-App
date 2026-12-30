import { defineConfig, loadEnv, type UserConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { noEnvObject } from './vite-plugins/no-env-object'
import { wordsFirst } from './vite-plugins/words-first'
import { CHAIN_RPC_ENV_VAR, parseChainRpcOverride } from './src/lib/chain/rpc-override'

/**
 * Vite config for generating the site-builder output.
 * Entry: site.html → src/site-main.ts → SiteApp.svelte
 * Output: dist-site/ (uploaded to Swarm by the organiser)
 *
 * Env vars read from apps/web/.env.site (not .env):
 *   VITE_API_URL       — organiser's self-hosted backend URL
 *   VITE_GATEWAY_URL   — Swarm gateway for image/asset serving
 *   VITE_EVENT_ID      — the specific event to display
 *   VITE_CHAIN_RPC     — the build's own chain RPCs (seat maps); a malformed value stops the build
 */
const config: UserConfig = {
  base: './',
  envDir: '.',
  envPrefix: 'VITE_',
  plugins: [
    nodePolyfills({ globals: { Buffer: true, process: true } }),
    svelte(),
    noEnvObject(),
    wordsFirst(),
  ],
  // Same as vite.config.ts: this bundle reaches the dashboard's order-opening worker
  // (#965), and only an ES-module worker can split chunks - with the default 'iife'
  // the build fails outright ("UMD and IIFE output formats are not supported").
  worker: { format: 'es' },
  build: {
    outDir: 'dist-site',
    rollupOptions: {
      input: 'site.html',
    },
  },
}

export default defineConfig(({ mode }) => {
  parseChainRpcOverride(loadEnv(mode, process.cwd(), '')[CHAIN_RPC_ENV_VAR])
  return config
})
