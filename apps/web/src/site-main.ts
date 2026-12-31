import './lib/components/site/shared-origin-storage.js' // first: before anything touches storage
import { mount } from 'svelte'
import './app.css'
import SiteApp from './SiteApp.svelte'
import { styled } from './lib/components/site/styled.js'
import { startOwnNode } from './lib/swarm/own-node.js'

startOwnNode()
void styled().then(() => {
  const target = document.getElementById('app')!
  target.replaceChildren() // the event's words, there until the page could draw itself
  mount(SiteApp, { target })
})
