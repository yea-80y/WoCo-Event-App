import type { Plugin } from 'vite'

const STYLESHEET = /\s*<link rel="stylesheet"[^>]*>/g
const APP_ROOT = '<div id="app"></div>'

/**
 * Puts the stylesheet links after the place the page draws itself. In the head they hold back
 * everything, and a published event page has its event there as plain words with a look of their
 * own (`@woco/shared/site/event-page-details`): below them, those show at once. The page's script
 * still waits for the stylesheet, so the page itself is never drawn without it.
 */
export function wordsFirst(): Plugin {
  return {
    name: 'words-first',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const links = html.match(STYLESHEET) ?? []
        if (!html.includes(APP_ROOT) || !links.length) throw new Error('words-first: no page root or no stylesheet in the built page')
        return html.replace(STYLESHEET, '').replace(APP_ROOT, () => `${APP_ROOT}${links.map((l) => `\n    ${l.trim()}`).join('')}`)
      },
    },
  }
}
