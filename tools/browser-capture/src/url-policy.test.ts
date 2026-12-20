import { describe, expect, it } from 'vitest';
import { ToolPermanentError } from '@homelab/tool-sdk';
import { blockedReason, checkUrlAllowed } from './url-policy.js';

/**
 * The browser nodes open their own sockets, so they do not benefit from the
 * guard on `ctx.http`. These cases mirror the ones in `@homelab/http-client`
 * on purpose — the duplication is deliberate and both copies are pinned.
 */
describe('blockedReason', () => {
  it('blocks loopback, private ranges and the metadata endpoint', () => {
    expect(blockedReason('127.0.0.1')).toBe('loopback');
    expect(blockedReason('127.1.2.3')).toBe('loopback');
    expect(blockedReason('10.0.0.1')).toBe('private network');
    expect(blockedReason('192.168.1.1')).toBe('private network');
    expect(blockedReason('172.20.0.1')).toBe('private network');
    expect(blockedReason('169.254.169.254')).toBe('link-local (cloud metadata)');
  });

  it('gets the edges of 172.16/12 right', () => {
    expect(blockedReason('172.15.255.255')).toBeNull();
    expect(blockedReason('172.16.0.0')).toBe('private network');
    expect(blockedReason('172.31.255.255')).toBe('private network');
    expect(blockedReason('172.32.0.0')).toBeNull();
  });

  it('blocks IPv6 loopback, ULA and link-local', () => {
    expect(blockedReason('::1')).toBe('loopback');
    expect(blockedReason('fd00:ec2::254')).toBe('unique local address');
    expect(blockedReason('fe80::1')).toBe('link-local');
    expect(blockedReason('::ffff:127.0.0.1')).toBe('loopback');
  });

  it('allows public addresses and ordinary hostnames', () => {
    expect(blockedReason('8.8.8.8')).toBeNull();
    expect(blockedReason('example.com')).toBeNull();
  });
});

describe('checkUrlAllowed', () => {
  const clean = {} as NodeJS.ProcessEnv;

  it('allows an ordinary public URL', () => {
    expect(() => checkUrlAllowed('https://example.com/page', clean)).not.toThrow();
  });

  it('refuses a literal private or loopback address', () => {
    // A browser pointed at the metadata endpoint renders it into a PNG, which
    // is a slower but entirely effective way to exfiltrate it.
    for (const url of [
      'http://127.0.0.1:3001/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.1.2.3/admin',
      'http://[::1]/',
    ]) {
      expect(() => checkUrlAllowed(url, clean)).toThrow(ToolPermanentError);
    }
  });

  it('refuses a non-http scheme', () => {
    // file:// in a browser reads a local file and renders it, which is the
    // same disclosure as an arbitrary file read.
    expect(() => checkUrlAllowed('file:///etc/passwd', clean)).toThrow(/scheme cannot be loaded/);
  });

  it('refuses something that is not a URL', () => {
    expect(() => checkUrlAllowed('not a url', clean)).toThrow(/not a valid URL/);
  });

  it('honours an explicit host allowlist without opening the whole range', () => {
    const env = { HTTP_ALLOWED_HOSTS: 'grafana.lan' } as NodeJS.ProcessEnv;
    expect(() => checkUrlAllowed('http://grafana.lan/d/abc', env)).not.toThrow();
    expect(() => checkUrlAllowed('http://10.0.0.5/', env)).toThrow();
  });

  it('honours a wildcard without lifting the block on addresses', () => {
    // Worth being precise about what the allowlist does here: it exempts a
    // *named* host, and the only thing it can exempt it from is the
    // literal-address check. A hostname is never blocked by this function in
    // the first place — Chromium resolves it, and this cannot intercept that.
    // So the property to assert is that adding a wildcard does not
    // accidentally start permitting blocked addresses.
    const env = { HTTP_ALLOWED_HOSTS: '*.internal.lan' } as NodeJS.ProcessEnv;

    expect(() => checkUrlAllowed('http://a.internal.lan/', env)).not.toThrow();
    expect(() => checkUrlAllowed('http://deep.a.internal.lan/', env)).not.toThrow();
    expect(() => checkUrlAllowed('http://127.0.0.1/', env)).toThrow();
    expect(() => checkUrlAllowed('http://169.254.169.254/', env)).toThrow();
  });

  it('cannot guard a hostname that resolves to a private address', () => {
    // A documented limitation rather than an oversight. The HTTP node checks
    // addresses at connect time through its own dispatcher; the browser opens
    // its own sockets and there is no equivalent hook, so a hostile DNS record
    // pointed at 127.0.0.1 would be loaded. Stated in docs/http-safety.md.
    expect(() => checkUrlAllowed('http://localtest.me/', {} as NodeJS.ProcessEnv)).not.toThrow();
  });

  it('opens everything only for the exact string "true"', () => {
    expect(() =>
      checkUrlAllowed('http://127.0.0.1/', { HTTP_ALLOW_PRIVATE_NETWORKS: 'true' } as NodeJS.ProcessEnv),
    ).not.toThrow();
    expect(() =>
      checkUrlAllowed('http://127.0.0.1/', { HTTP_ALLOW_PRIVATE_NETWORKS: '1' } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});
