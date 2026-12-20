import { ToolPermanentError } from '@homelab/tool-sdk';

/**
 * Refuses a URL that must not be handed to a third party to fetch.
 *
 * `ctx.http` guards the requests this lab makes. It cannot guard a request a
 * *service* makes on our behalf — and that is exactly what the Web Reader does
 * when it passes a URL to `r.jina.ai`. Without this check, a node whose URL
 * comes from a webhook payload becomes a way to ask a third party to read
 * `169.254.169.254` and hand back the result.
 *
 * The rules are deliberately duplicated from `packages/http-client` rather than
 * imported, for the same reason `tools/browser-capture/src/url-policy.ts`
 * duplicates them: **a tool may not depend on infrastructure** (CLAUDE.md).
 * Both copies are pinned by their own tests.
 *
 * This checks only what can be known without DNS. A hostname that *resolves* to
 * a private address is not caught here — the same limitation the browser nodes
 * document, and for the same reason: the resolution happens somewhere this
 * process cannot intercept.
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

export function assertPublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolPermanentError(`"${raw}" is not a valid URL.`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolPermanentError(`Only http and https URLs can be read, not "${url.protocol}".`);
  }

  // `https://evil.com@169.254.169.254/` reads as evil.com to a person and
  // resolves to the metadata endpoint. Refusing the form removes the ambiguity
  // rather than trying to out-parse it.
  if (url.username || url.password) {
    throw new ToolPermanentError('A URL with credentials in it cannot be read.', undefined, {
      remediation: 'Remove the `user:password@` part of the URL.',
    });
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new ToolPermanentError(`"${hostname}" is not reachable from outside this machine.`);
  }

  if (isPrivateAddress(hostname)) {
    throw new ToolPermanentError(
      `${hostname} is a private address, and this node asks a third-party service to fetch the URL.`,
      undefined,
      { remediation: 'Use the HTTP Request node for an internal address, with HTTP_ALLOWED_HOSTS set.' },
    );
  }

  return url;
}

/**
 * Whether a literal address is one the internet cannot reach.
 *
 * A hostname that is not an IP returns false: it may still resolve to a private
 * address, and nothing here can know that. See the note above.
 */
export function isPrivateAddress(hostname: string): boolean {
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) return true;
    const [a, b] = octets as [number, number, number, number];

    return (
      a === 0 || // "this network"
      a === 10 || // private
      a === 127 || // loopback
      (a === 169 && b === 254) || // link-local — cloud metadata lives here
      (a === 172 && b >= 16 && b <= 31) || // private
      (a === 192 && b === 168) || // private
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 192 && b === 0) || // IETF protocol assignments / test-net-1
      (a === 198 && b === 51) || // test-net-2
      (a === 203 && b === 0) || // test-net-3
      a >= 224 // multicast and reserved, up to 255.255.255.255
    );
  }

  if (!hostname.includes(':')) return false;

  const address = hostname.toLowerCase();
  if (address === '::1' || address === '::') return true;

  // The wrappers that reach a private address by another name.
  const mapped = /^::ffff:(.+)$/.exec(address);
  if (mapped) {
    const inner = mapped[1]!;
    if (inner.includes('.')) return isPrivateAddress(inner);
    // Hex form: ::ffff:7f00:1 is 127.0.0.1.
    const parts = inner.split(':');
    if (parts.length === 2) {
      const high = Number.parseInt(parts[0]!, 16);
      const low = Number.parseInt(parts[1]!, 16);
      if (Number.isFinite(high) && Number.isFinite(low)) {
        return isPrivateAddress(
          `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`,
        );
      }
    }
    return true;
  }

  // 6to4 (2002::/16) embeds an IPv4 address; NAT64 (64:ff9b::/96) tunnels one.
  if (address.startsWith('2002:') || address.startsWith('64:ff9b:')) return true;

  // Unique-local, link-local, multicast.
  return /^(f[cd]|fe[89ab]|ff)/.test(address);
}
