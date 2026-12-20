import { ToolPermanentError } from '@homelab/tool-sdk';

/**
 * The SSRF policy, applied to a URL a browser is about to load.
 *
 * The browser nodes do not go through `ctx.http` — Chromium opens its own
 * sockets — so the guard has to be applied here as well. A browser pointed at
 * `169.254.169.254` renders the cloud metadata endpoint into a PNG, which is a
 * slower but entirely effective way to exfiltrate it.
 *
 * This is a deliberate duplicate of the address rules in `@homelab/http-client`
 * rather than an import, because a tool may not depend on infrastructure
 * (CLAUDE.md). It is kept small and its cases are pinned by tests in both
 * places; if it grows, the right move is to put the check on `ToolContext`
 * beside `ctx.http` rather than to widen what a tool may import.
 */

const BLOCKED_V4: Array<[string, number, string]> = [
  ['0.0.0.0', 8, 'this-network'],
  ['10.0.0.0', 8, 'private network'],
  ['100.64.0.0', 10, 'carrier-grade NAT'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local (cloud metadata)'],
  ['172.16.0.0', 12, 'private network'],
  ['192.168.0.0', 16, 'private network'],
  ['198.18.0.0', 15, 'benchmarking range'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved'],
];

export function checkUrlAllowed(raw: string, env: NodeJS.ProcessEnv = process.env): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolPermanentError(`"${raw}" is not a valid URL`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolPermanentError(
      `The "${url.protocol.replace(':', '')}" scheme cannot be loaded`,
      undefined,
      // file:// in a browser reads local files and renders them, which is the
      // same disclosure as an arbitrary file read.
      { remediation: 'Only http:// and https:// pages can be captured.' },
    );
  }

  if (env['HTTP_ALLOW_PRIVATE_NETWORKS'] === 'true') return;

  const allowed = (env['HTTP_ALLOWED_HOSTS'] ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    allowed.some((pattern) =>
      pattern.startsWith('*.')
        ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
        : host === pattern,
    )
  ) {
    return;
  }

  const reason = blockedReason(host);
  if (reason) {
    throw new ToolPermanentError(`Refused to load ${host}: the address is ${reason}`, undefined, {
      remediation:
        'This lab refuses to load private and loopback addresses. Set HTTP_ALLOWED_HOSTS if this host is meant to be reachable.',
    });
  }
}

/**
 * Why a literal address is refused, or null.
 *
 * Only literals: a hostname is resolved by Chromium itself, which this cannot
 * intercept. That is a real limitation and it is stated in docs/http-safety.md
 * — the browser nodes are guarded against the direct case, not against a
 * hostile DNS record.
 */
export function blockedReason(host: string): string | null {
  const bare = host.startsWith('[') ? host.slice(1, -1) : host;

  if (bare === '::1') return 'loopback';
  if (/^::ffff:(\d+\.\d+\.\d+\.\d+)$/.test(bare)) {
    return blockedReason(/^::ffff:(.+)$/.exec(bare)![1]!);
  }
  if (/^(fc|fd)/i.test(bare) && bare.includes(':')) return 'unique local address';
  if (/^fe80:/i.test(bare)) return 'link-local';

  if (!/^\d+\.\d+\.\d+\.\d+$/.test(bare)) return null;

  const octets = bare.split('.').map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  const value = octets.reduce((total, octet) => ((total << 8) | octet) >>> 0, 0);

  for (const [base, bits, reason] of BLOCKED_V4) {
    const network = base.split('.').reduce((total, octet) => ((total << 8) | Number(octet)) >>> 0, 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((value & mask) >>> 0 === network) return reason;
  }
  return null;
}
