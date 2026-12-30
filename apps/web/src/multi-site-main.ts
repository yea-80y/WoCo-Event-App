import './lib/components/site/shared-origin-storage.js' // first: before anything touches storage
import { mount } from 'svelte'
import './multi-site.css'
import MultiSiteApp from './MultiSiteApp.svelte'
import { startOwnNode } from './lib/swarm/own-node.js'

startOwnNode()

const target = document.getElementById('app')!
target.replaceChildren() // the page's plain words, there for readers that run no script

const app = mount(MultiSiteApp, {
  target,
})

export default app
