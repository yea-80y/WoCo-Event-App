// First, and imports nothing: the install manifest link is in place before any
// other boot code runs (see the module for why it is not static HTML).
import './lib/pwa/manifest-link'
// Also imports nothing: Chromium fires `beforeinstallprompt` once, early, before
// the lazily loaded install banner exists to hear it.
import './lib/pwa/install-capture'
import { mount } from 'svelte'
import './app.css'
import App from './App.svelte'
import { auth } from './lib/auth/auth-store.svelte.js'
import { startOwnNode } from './lib/swarm/own-node.js'

// The email -> passkey upgrade (#746) is loaded from here, not by the store: the
// deployed-site builds share the store, and their files are baked into every site.
auth.registerUpgradeFlow(() =>
  Promise.all([import('./lib/auth/upgrade-to-passkey.js'), import('./lib/auth/upgrade-to-passkey-live.js')]),
)
// The same for the automatic collection of signed-in ticket receipts (spec-receipt-note 5.1).
auth.registerReceiptCollector(() => import('./lib/holding/collect-live.js'))

startOwnNode()

// The page holds a few words for readers that never run it; Svelte adds beside them.
const target = document.getElementById('app')!
target.replaceChildren()
const app = mount(App, { target })

// Dev-only console hook for verifying cross-device feed-signer determinism —
// exposes only public addresses (never private keys). Not shipped to prod builds.
if (import.meta.env.DEV) {
  import('./lib/auth/auth-store.svelte.js').then(({ auth }) => {
    (window as unknown as { wocoDebug: unknown }).wocoDebug = {
      getContentFeedSignerAddress: () => auth.getContentFeedSignerAddress(),
      parent: () => auth.parent,
      seedAddress: () => auth.seedAddress,
    };
  });
}

export default app
