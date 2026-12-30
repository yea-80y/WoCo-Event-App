import './lib/components/site/shared-origin-storage.js' // first: before anything touches storage
import { mount } from 'svelte'
import './multi-site.css'
import MultiSiteApp from './MultiSiteApp.svelte'
import { watchOwnNodePictures } from './lib/components/site/site-image-url.svelte.js'

const target = document.getElementById('app')!
target.replaceChildren() // the page's plain words, there for readers that run no script

watchOwnNodePictures()

const app = mount(MultiSiteApp, {
  target,
})

export default app
