import { domainToASCII } from "node:url";

/**
 * One plain address (`name@example.com`) that the mail provider will take, or null. For an address taken from an
 * organiser's own site settings (or a visitor) and handed over as a recipient or Reply-To: those settings are written
 * past every route's checks (the owner's own Swarm feed), and SES answers an address it cannot use with
 * BadRequestException, which `ses-provider.ts` treats as permanent - a typo there would abandon every ticket email
 * for that site. So an ALLOWLIST of what SES takes: an ASCII dot-atom local part (SES does not take SMTPUTF8 local
 * parts), and a domain of letter-digit-hyphen labels, an internationalised one converted to its ASCII form.
 * No display name, list, quotes, comments or whitespace.
 */
const LOCAL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** RFC 5321's limits: local part, domain, and a whole forward path. */
const MAX_LOCAL = 64;
const MAX_DOMAIN = 253;
const MAX_ADDRESS = 254;

export function plainAddressOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0 || at !== trimmed.lastIndexOf("@")) return null;
  const local = trimmed.slice(0, at);
  if (local.length > MAX_LOCAL || !LOCAL_RE.test(local)) return null;
  const rawDomain = trimmed.slice(at + 1);
  // `domainToASCII` is the URL host parser: it would REPAIR what it is given (cut at `/ ? # \`, drop tabs and line
  // breaks, percent-decode), so `a@x.example/b` would become `a@x.example`. Any ASCII but letters, digits, `.` and `-`
  // is refused first; only non-ASCII (an internationalised name) is left for it to convert.
  if (/[\x00-\x2c\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]/.test(rawDomain)) return null;
  // IDNA: an internationalised domain becomes its xn-- form (an ASCII one lower case); '' when it is not a domain.
  const domain = domainToASCII(rawDomain);
  const labels = domain.split(".");
  if (!domain || domain.length > MAX_DOMAIN || labels.length < 2 || !labels.every((l) => LABEL_RE.test(l))) return null;
  // A top-level label is never all digits: that is an IP address, not a mail domain.
  if (!/[a-z]/i.test(labels[labels.length - 1]!)) return null;
  const address = `${local}@${domain}`;
  return address.length <= MAX_ADDRESS ? address : null;
}
