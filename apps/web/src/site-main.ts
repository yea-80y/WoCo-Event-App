import './lib/components/site/shared-origin-storage.js' // first: before anything touches storage
import { mount } from 'svelte'
import './app.css'
import SiteApp from './SiteApp.svelte'
import { startOwnNode } from './lib/swarm/own-node.js'

/**
 * The stylesheet link sits below the event's words (vite-plugins/words-first.ts). Chromium and
 * Firefox hold this script back until it is loaded; WebKit (Safari) runs it at once (measured
 * 2026-12-30, WebKitGTK 2.54), and the page must never be drawn without its look. The words stay
 * readable meanwhile; the limit is for a stylesheet that neither loads nor fails.
 */
async function styled(): Promise<void> {
  const link = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')
  if (!link || link.sheet) return
  await new Promise((done) => {
    link.addEventListener('load', done, { once: true })
    link.addEventListener('error', done, { once: true })
    setTimeout(done, 15_000)
  })
}

startOwnNode()
void styled().then(() => {
  const target = document.getElementById('app')!
  target.replaceChildren() // the event's words, there until the page could draw itself
  mount(SiteApp, { target })
})
