import './lib/components/site/shared-origin-storage.js' // first: before anything touches storage
import { mount } from 'svelte'
import './multi-site.css'
import MultiSiteApp from './MultiSiteApp.svelte'
import { hasPageAddresses } from './lib/components/site/site-links.js'
import { styled } from './lib/components/site/styled.js'
import { startOwnNode } from './lib/swarm/own-node.js'

startOwnNode()
void styled().then(() => {
  if (hasPageAddresses() && !window.SITE_CONFIG?.site) {
    // The file with the site's design did not load. The page still says what it is about.
    document.documentElement.classList.remove('js')
    return
  }
  const target = document.getElementById('app')!
  target.replaceChildren() // the page's plain words, there for readers that run no script
  mount(MultiSiteApp, { target })
})
