import './lib/components/site/shared-origin-storage.js' // first: before anything touches storage
import { mount } from 'svelte'
import './app.css'
import SiteApp from './SiteApp.svelte'

const target = document.getElementById('app')!
target.replaceChildren() // the event's words, there until the page could draw itself

const app = mount(SiteApp, {
  target,
})

export default app
