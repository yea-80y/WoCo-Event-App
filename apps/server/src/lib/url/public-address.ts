/**
 * Whether an IP address is on the public internet.
 *
 * For an address the server is about to CONNECT to on a caller's behalf. Judge the
 * resolved address, never the name: `bee-node`, `localhost.` and any public name
 * whose DNS answers 127.0.0.1 all read as harmless text.
 */
import { BlockList, isIPv4, isIPv6 } from "node:net";

/** IPv4 ranges with no public host (IANA special-purpose registry), plus multicast and reserved. */
const NOT_PUBLIC_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local: cloud metadata lives here
  ["172.16.0.0", 12], // docker networks
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/** Inside 2000::/3 but not a plain public host: protocol, documentation and 6to4 (which embeds any IPv4). */
const NOT_PUBLIC_V6: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
];

const v4Refused = new BlockList();
for (const [net, prefix] of NOT_PUBLIC_V4) v4Refused.addSubnet(net, prefix, "ipv4");

// IPv6 is an allowlist: 2000::/3 is all the public space there is, so loopback, link-local,
// unique-local, NAT64 and IPv4-mapped (::ffff:127.0.0.1) are refused without being named.
const v6Global = new BlockList();
v6Global.addSubnet("2000::", 3, "ipv6");
const v6Refused = new BlockList();
for (const [net, prefix] of NOT_PUBLIC_V6) v6Refused.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !v4Refused.check(address, "ipv4");
  if (isIPv6(address)) return v6Global.check(address, "ipv6") && !v6Refused.check(address, "ipv6");
  return false;
}
