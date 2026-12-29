/**
 * What a checkout tells the server about the page it started on, so that Stripe can send the buyer
 * back there (server `lib/stripe/checkout-urls.ts`). Every checkout on a WoCo page uses this one.
 */
export function checkoutReturn(): { siteId?: string; returnUrl?: string; cancelUrl?: string } {
  if (typeof window === "undefined") return {};
  // On an organiser's website: the server themes the ticket email and card with its brand.
  const siteId = (window as typeof window & { SITE_CONFIG?: { site?: { siteId?: string } } }).SITE_CONFIG?.site?.siteId;
  const href = window.location.href;
  return {
    ...(siteId ? { siteId } : {}),
    // Named here because browsers drop the path from a cross-origin Referer.
    returnUrl: href.split("#")[0]!.split("?")[0]!,
    // In full, hash included, so Stripe's cancel button returns to exactly this page.
    cancelUrl: href,
  };
}
