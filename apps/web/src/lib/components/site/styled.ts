/**
 * Done when the page has its look. The stylesheet link sits below the page's words
 * (vite-plugins/words-first.ts). Chromium and Firefox hold the page's script back until it is
 * loaded; WebKit (Safari) runs it at once (measured 2026-12-30, WebKitGTK 2.54), and the page must
 * never be drawn without its look. The words stay readable meanwhile; the limit is for a
 * stylesheet that neither loads nor fails.
 */
export async function styled(limitMs = 15_000): Promise<void> {
  const link = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
  if (!link || link.sheet) return;
  await new Promise((done) => {
    link.addEventListener("load", done, { once: true });
    link.addEventListener("error", done, { once: true });
    setTimeout(done, limitMs);
  });
}
