import { defineConfig, loadEnv, type UserConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { noEnvObject } from './vite-plugins/no-env-object'
import { wordsFirst } from './vite-plugins/words-first'
import { CHAIN_RPC_ENV_VAR, parseChainRpcOverride } from './src/lib/chain/rpc-override'

/**
 * Vite config for the multi-page site renderer.
 * Entry: multi-site.html → src/multi-site-main.ts → MultiSiteApp.svelte
 * Output: dist-multisite/ (uploaded to Swarm by the deploy step)
 *
 * In dev the app falls back to Black-Prince/site.json when window.SITE_CONFIG
 * is not set. No env file required to get a working preview.
 *
 * Env vars (optional — override defaults):
 *   VITE_API_URL       — backend API base URL (default: http://localhost:3001)
 *   VITE_GATEWAY_URL   — Swarm gateway for image/asset serving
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
  server: {
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist-multisite',
    rollupOptions: {
      input: 'multi-site.html',
    },
  },
}

export default defineConfig(({ mode }) => {
  parseChainRpcOverride(loadEnv(mode, process.cwd(), '')[CHAIN_RPC_ENV_VAR])
  return config
})
