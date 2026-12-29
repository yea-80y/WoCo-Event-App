/** Production wiring for "your domain is live" (live-notice.ts). */

import { getFromAddress } from "../email/client.js";
import { sendEmail } from "../email/send.js";
import { getStripeAccount } from "../stripe/accounts.js";
import { getStripe } from "../stripe/client.js";
import { createLiveNotifier } from "./live-notice.js";
import { getPartnersOf, setDomainLiveNotifier } from "./service.js";

/** The organiser's Stripe account email, read now and kept nowhere. */
async function organiserEmail(ownerAddress: string): Promise<string | null> {
  const account = getStripeAccount(ownerAddress);
  if (!account?.stripeAccountId) return null;
  return (await getStripe().accounts.retrieve(account.stripeAccountId)).email ?? null;
}

let started = false;

/** Once, at boot. */
export function startDomainLiveNotices(): void {
  if (started) return;
  started = true;
  setDomainLiveNotifier(
    createLiveNotifier(
      {
        organiserEmail,
        send: (msg, context) =>
          sendEmail({ from: getFromAddress(), to: [msg.to], subject: msg.subject, html: msg.html, text: msg.text }, { context }),
      },
      async (hostname) => (await getPartnersOf(hostname))[0]?.hostname ?? null,
    ),
  );
}
