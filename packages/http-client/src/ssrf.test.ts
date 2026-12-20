import { describe, expect, it } from 'vitest';
import { blockedAddresses, blockedReason, checkUrl, isAllowedHost } from './ssrf.js';

describe('blockedReason — IPv4', () => {
  it('blocks loopback across the whole /8', () => {
    // Not just 127.0.0.1: the entire range routes to the local host, and
    // 127.1 / 127.0.0.2 are the usual ways people slip past a string check.
    for (const address of ['127.0.0.1', '127.0.0.2', '127.1.2.3', '127.255.255.254']) {
      expect(blockedReason(address)).toBe('loopback');
    }
  });

  it('blocks the cloud metadata endpoint', () => {
    // The single most exploited SSRF target: it serves instance credentials
    // to anything that asks, with no authentication.
    expect(blockedReason('169.254.169.254')).toBe('link-local (cloud metadata)');
    expect(blockedReason('169.254.0.1')).toBe('link-local (cloud metadata)');
  });

  it('blocks every private range', () => {
    expect(blockedReason('10.0.0.1')).toBe('private network');
    expect(blockedReason('10.255.255.255')).toBe('private network');
    expect(blockedReason('172.16.0.1')).toBe('private network');
    expect(blockedReason('172.31.255.255')).toBe('private network');
    expect(blockedReason('192.168.1.1')).toBe('private network');
  });

  it('gets the edges of 172.16/12 right', () => {
    // The range most often mis-implemented as 172.16-172.31 by string prefix,
    // which wrongly blocks 172.32 and wrongly allows 172.15.
    expect(blockedReason('172.15.255.255')).toBeNull();
    expect(blockedReason('172.16.0.0')).toBe('private network');
    expect(blockedReason('172.31.255.255')).toBe('private network');
    expect(blockedReason('172.32.0.0')).toBeNull();
  });

  it('blocks 0.0.0.0/8, CGNAT, multicast, reserved and broadcast', () => {
    expect(blockedReason('0.0.0.0')).toBe('this-network');
    expect(blockedReason('100.64.0.1')).toBe('carrier-grade NAT');
    expect(blockedReason('224.0.0.1')).toBe('multicast');
    expect(blockedReason('240.0.0.1')).toBe('reserved');
    expect(blockedReason('255.255.255.255')).toBe('reserved');
  });

  it('allows ordinary public addresses', () => {
    for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.217.16.142']) {
      expect(blockedReason(address)).toBeNull();
    }
  });
});

describe('blockedReason — IPv6', () => {
  it('blocks loopback and unspecified', () => {
    expect(blockedReason('::1')).toBe('loopback');
    expect(blockedReason('::')).toBe('unspecified');
  });

  it('unwraps IPv4-mapped addresses instead of waving them through', () => {
    // ::ffff:127.0.0.1 reaches loopback exactly as 127.0.0.1 does. Treating it
    // as an unfamiliar v6 address is the classic bypass.
    expect(blockedReason('::ffff:127.0.0.1')).toBe('loopback');
    expect(blockedReason('::ffff:169.254.169.254')).toBe('link-local (cloud metadata)');
    expect(blockedReason('::ffff:10.0.0.1')).toBe('private network');
    expect(blockedReason('::ffff:8.8.8.8')).toBeNull();
  });

  it('unwraps the hex form of an IPv4-mapped address', () => {
    // ::ffff:7f00:1 is 127.0.0.1 written the other way.
    expect(blockedReason('::ffff:7f00:1')).toBe('loopback');
    expect(blockedReason('::ffff:a9fe:a9fe')).toBe('link-local (cloud metadata)');
  });

  it('blocks unique-local, link-local and multicast', () => {
    expect(blockedReason('fc00::1')).toBe('unique local address');
    expect(blockedReason('fd12:3456::1')).toBe('unique local address');
    expect(blockedReason('fe80::1')).toBe('link-local');
    expect(blockedReason('ff02::1')).toBe('multicast');
  });

  it('follows 6to4 and NAT64 through to the address they embed', () => {
    // 2002:7f00:0001:: carries 127.0.0.1 and routes to it.
    expect(blockedReason('2002:7f00:1::')).toBe('loopback');
    expect(blockedReason('2002:a9fe:a9fe::')).toBe('link-local (cloud metadata)');
    // 64:ff9b::a9fe:a9fe is the metadata endpoint over NAT64.
    expect(blockedReason('64:ff9b::a9fe:a9fe')).toBe('link-local (cloud metadata)');
  });

  it("blocks AWS's IPv6 metadata endpoint, which sits in no blocked range", () => {
    expect(blockedReason('fd00:ec2::254')).toBe('unique local address');
  });

  it('ignores a zone index rather than failing open', () => {
    expect(blockedReason('fe80::1%eth0')).toBe('link-local');
  });

  it('allows ordinary public IPv6', () => {
    expect(blockedReason('2606:4700:4700::1111')).toBeNull();
    expect(blockedReason('2001:4860:4860::8888')).toBeNull();
  });
});

describe('blockedReason — inputs that are not addresses', () => {
  it('refuses a hostname rather than allowing it', () => {
    // Passing a name here is a programming error; failing open would make it
    // a silent security hole instead of a visible bug.
    expect(blockedReason('example.com')).toBe('not an IP address');
    expect(blockedReason('')).toBe('not an IP address');
    expect(blockedReason('999.999.999.999')).toBe('not an IP address');
  });
});

describe('checkUrl', () => {
  it('accepts ordinary http and https URLs', () => {
    const result = checkUrl('https://example.com/path?q=1');
    expect('url' in result && result.url.hostname).toBe('example.com');
  });

  it('refuses every scheme but http and https', () => {
    // file: in particular would turn an HTTP node into an arbitrary file reader.
    for (const url of [
      'file:///etc/passwd',
      'gopher://example.com',
      'ftp://example.com',
      'data:text/plain,hello',
    ]) {
      const result = checkUrl(url);
      expect('reason' in result && result.reason).toMatch(/scheme is not allowed/);
    }
  });

  it('refuses credentials embedded in the URL', () => {
    // https://evil.com@internal/ reads as evil.com and resolves to internal.
    // Removing the ambiguity beats trying to out-parse it.
    const result = checkUrl('https://evil.com@169.254.169.254/');
    expect('reason' in result && result.reason).toMatch(/credentials in the URL/);
  });

  it('refuses something that is not a URL at all', () => {
    expect('reason' in checkUrl('not a url')).toBe(true);
    expect('reason' in checkUrl('')).toBe(true);
  });
});

describe('isAllowedHost', () => {
  it('matches exactly, case-insensitively, ignoring a trailing dot', () => {
    expect(isAllowedHost('internal.lan', ['internal.lan'])).toBe(true);
    expect(isAllowedHost('INTERNAL.LAN', ['internal.lan'])).toBe(true);
    // "internal.lan." and "internal.lan" are the same host to DNS; treating
    // them differently would be a bypass in one direction or the other.
    expect(isAllowedHost('internal.lan.', ['internal.lan'])).toBe(true);
    expect(isAllowedHost('other.lan', ['internal.lan'])).toBe(false);
  });

  it('matches a wildcard only on a real subdomain', () => {
    expect(isAllowedHost('api.example.com', ['*.example.com'])).toBe(true);
    expect(isAllowedHost('deep.api.example.com', ['*.example.com'])).toBe(true);
    // The bare domain is not a subdomain of itself, and — the one that
    // matters — a suffix match must not let "evilexample.com" through.
    expect(isAllowedHost('example.com', ['*.example.com'])).toBe(false);
    expect(isAllowedHost('evilexample.com', ['*.example.com'])).toBe(false);
  });

  it('ignores empty entries', () => {
    expect(isAllowedHost('example.com', ['', '  '])).toBe(false);
  });
});

describe('blockedAddresses', () => {
  it('reports every blocked address a name resolved to, not just the first', () => {
    // A hostname that resolves to one public and one private address is the
    // shape of a deliberate bypass; the whole set has to be clean.
    expect(blockedAddresses(['8.8.8.8', '127.0.0.1', '10.0.0.5'])).toEqual([
      { address: '127.0.0.1', reason: 'loopback' },
      { address: '10.0.0.5', reason: 'private network' },
    ]);
  });

  it('is empty when every address is fine', () => {
    expect(blockedAddresses(['8.8.8.8', '1.1.1.1'])).toEqual([]);
  });
});
