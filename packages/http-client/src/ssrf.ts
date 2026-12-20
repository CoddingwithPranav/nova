import { isIP } from 'node:net';

/**
 * Which addresses the lab may reach, as pure functions.
 *
 * Kept free of DNS, sockets and configuration so every range can be asserted
 * directly. The interesting failures here are ranges someone forgot, and a test
 * is the only thing that catches those before an attacker does.
 *
 * The threat is SSRF: a workflow node takes a URL from a webhook payload, an
 * upstream node's output, or a user typing into the editor, and fetches it. A
 * URL pointing at `169.254.169.254`, `127.0.0.1:6380` or a LAN host turns that
 * node into a proxy into the private network the lab lives on.
 */

export interface BlockedAddress {
  address: string;
  reason: string;
}

/**
 * IPv4 ranges that must never be reached from a user-supplied URL.
 *
 * `169.254.0.0/16` earns its own mention: it carries the cloud metadata
 * endpoints (`169.254.169.254` on AWS, GCP, Azure and DigitalOcean), which
 * serve instance credentials to anything that asks. It is the single most
 * exploited SSRF target there is.
 */
const IPV4_RULES: Array<{ cidr: string; reason: string }> = [
  { cidr: '0.0.0.0/8', reason: 'this-network' },
  { cidr: '10.0.0.0/8', reason: 'private network' },
  { cidr: '100.64.0.0/10', reason: 'carrier-grade NAT' },
  { cidr: '127.0.0.0/8', reason: 'loopback' },
  { cidr: '169.254.0.0/16', reason: 'link-local (cloud metadata)' },
  { cidr: '172.16.0.0/12', reason: 'private network' },
  { cidr: '192.0.0.0/24', reason: 'IETF protocol assignments' },
  { cidr: '192.0.2.0/24', reason: 'documentation range' },
  { cidr: '192.168.0.0/16', reason: 'private network' },
  { cidr: '198.18.0.0/15', reason: 'benchmarking range' },
  { cidr: '198.51.100.0/24', reason: 'documentation range' },
  { cidr: '203.0.113.0/24', reason: 'documentation range' },
  { cidr: '224.0.0.0/4', reason: 'multicast' },
  { cidr: '240.0.0.0/4', reason: 'reserved' },
];

const PARSED_IPV4 = IPV4_RULES.map(({ cidr, reason }) => {
  const [base, bits] = cidr.split('/');
  const prefix = Number(bits);
  return {
    reason,
    network: ipv4ToInt(base!),
    // A /0 mask would shift by 32, which is a no-op in JS — no rule here uses
    // one, but computing it this way means adding one later cannot go wrong.
    mask: prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0,
  };
});

function ipv4ToInt(address: string): number {
  return address
    .split('.')
    .reduce((total, octet) => ((total << 8) | Number(octet)) >>> 0, 0);
}

/**
 * Why this address is refused, or null if it is fine.
 *
 * Takes an already-parsed IP, never a hostname: resolving a name is the
 * caller's job, and doing it here would hide the fact that resolution has to
 * happen at *connect* time to be meaningful.
 */
export function blockedReason(address: string): string | null {
  const version = isIP(address);
  if (version === 4) return blockedIpv4(address);
  if (version === 6) return blockedIpv6(address);
  // Not an IP at all. The caller passed a hostname, which is a programming
  // error rather than a policy decision — say so instead of allowing it.
  return 'not an IP address';
}

function blockedIpv4(address: string): string | null {
  const value = ipv4ToInt(address);
  for (const rule of PARSED_IPV4) {
    if ((value & rule.mask) >>> 0 === rule.network) return rule.reason;
  }
  if (address === '255.255.255.255') return 'broadcast';
  return null;
}

function blockedIpv6(address: string): string | null {
  const normalised = address.toLowerCase().split('%')[0]!;

  // An IPv4-mapped address is an IPv4 address wearing a hat. `::ffff:127.0.0.1`
  // reaches loopback exactly as `127.0.0.1` does, so it has to be unwrapped
  // rather than treated as an unfamiliar v6 address and waved through.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalised);
  if (mapped) return blockedIpv4(mapped[1]!);

  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalised);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1]!, 16);
    const low = Number.parseInt(mappedHex[2]!, 16);
    return blockedIpv4(
      [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join('.'),
    );
  }

  if (normalised === '::1') return 'loopback';
  if (normalised === '::') return 'unspecified';

  const groups = expandIpv6(normalised);
  if (!groups) return 'unparseable IPv6 address';

  const first = groups[0]!;
  // fc00::/7 — unique local, the v6 equivalent of 10.0.0.0/8.
  if ((first & 0xfe00) === 0xfc00) return 'unique local address';
  // fe80::/10 — link-local.
  if ((first & 0xffc0) === 0xfe80) return 'link-local';
  // ff00::/8 — multicast.
  if ((first & 0xff00) === 0xff00) return 'multicast';
  // 2002::/16 — 6to4 embeds an IPv4 address in the next two groups, and
  // reaches whatever that address reaches.
  if (first === 0x2002) {
    const high = groups[1]!;
    const low = groups[2]!;
    return blockedIpv4(
      [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join('.'),
    );
  }
  // 64:ff9b::/96 — NAT64, which translates to an embedded IPv4 address.
  if (first === 0x0064 && groups[1] === 0xff9b) {
    const high = groups[6]!;
    const low = groups[7]!;
    return blockedIpv4(
      [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join('.'),
    );
  }
  // AWS's IMDSv6 endpoint. Inside no blocked range, and serving exactly what
  // 169.254.169.254 serves.
  if (normalised === 'fd00:ec2::254') return 'cloud metadata';

  return null;
}

/** The eight 16-bit groups of an IPv6 address, or null if it is malformed. */
function expandIpv6(address: string): number[] | null {
  const halves = address.split('::');
  if (halves.length > 2) return null;

  const parse = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16));

  const head = parse(halves[0] ?? '');
  const tail = halves.length === 2 ? parse(halves[1] ?? '') : [];

  if ([...head, ...tail].some((group) => Number.isNaN(group))) return null;

  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    return [...head, ...Array<number>(fill).fill(0), ...tail];
  }
  return head.length === 8 ? head : null;
}

// ─── URL-level policy ────────────────────────────────────────────────────────

export const ALLOWED_SCHEMES = ['http:', 'https:'] as const;

export interface SsrfPolicy {
  /**
   * Let requests reach private and loopback addresses.
   *
   * Off by default. An operator whose lab genuinely needs to call a service on
   * their own LAN turns it on knowingly, rather than discovering that every
   * node was a LAN proxy all along.
   */
  allowPrivateNetworks: boolean;
  /**
   * Hostnames that bypass the address check entirely, even when
   * `allowPrivateNetworks` is off. Exact match or a leading `*.` wildcard.
   *
   * This is the narrow escape hatch: reaching one named internal service is a
   * far smaller grant than opening the whole private range.
   */
  allowedHosts: string[];
}

export const DEFAULT_POLICY: SsrfPolicy = {
  allowPrivateNetworks: false,
  allowedHosts: [],
};

/**
 * Checks everything knowable from the URL alone.
 *
 * Takes no policy: the scheme rule and the no-credentials rule apply
 * unconditionally, including to hosts on the allowlist. Address checking is a
 * separate step that happens at connect time, because that is the only moment
 * DNS cannot change underneath the answer.
 */
export function checkUrl(raw: string): { url: URL } | { reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { reason: `"${raw}" is not a valid URL` };
  }

  if (!(ALLOWED_SCHEMES as readonly string[]).includes(url.protocol)) {
    // file:, gopher:, ftp:, data: and friends. `file:` in particular turns an
    // HTTP node into an arbitrary file reader.
    return { reason: `the "${url.protocol.replace(':', '')}" scheme is not allowed` };
  }

  if (url.username || url.password) {
    // `https://evil.com@internal-host/` reads as evil.com to a human and
    // resolves to internal-host. Refusing credentials-in-URL removes the
    // ambiguity rather than trying to out-parse it.
    return { reason: 'credentials in the URL are not allowed' };
  }

  if (!url.hostname) return { reason: 'the URL has no host' };

  return { url };
}

/** Whether a host is on the allowlist, matching `*.example.com` wildcards. */
export function isAllowedHost(hostname: string, allowedHosts: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (!pattern) return false;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    return host === pattern;
  });
}

/** Every blocked address among those a hostname resolved to, with its reason. */
export function blockedAddresses(addresses: string[]): BlockedAddress[] {
  return addresses
    .map((address) => ({ address, reason: blockedReason(address) }))
    .filter((entry): entry is BlockedAddress => entry.reason !== null);
}
