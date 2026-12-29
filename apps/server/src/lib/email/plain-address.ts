/**
 * One plain address (`name@example.com`), nothing else: no display name, no list, no angle brackets, no quotes, no
 * whitespace. For an address taken from an organiser's own site settings and handed to the mail provider as a
 * recipient or Reply-To: those settings are written past every route's checks (the owner's own Swarm feed), and SES
 * answers a malformed address with BadRequestException, which `ses-provider.ts` treats as permanent - a typo there
 * would abandon every ticket email for that site. Looser than RFC 5322 on purpose, as `MAILABLE_EMAIL_RE` is: a
 * real address delivers or bounces.
 */
const PLAIN_ADDRESS_RE = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/;

/** RFC 5321's limit on a forward path. */
const MAX_ADDRESS_LENGTH = 254;

export function plainAddressOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim();
  return address.length <= MAX_ADDRESS_LENGTH && PLAIN_ADDRESS_RE.test(address) ? address : null;
}
