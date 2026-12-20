import { describe, expect, it } from 'vitest';
import { APP_STORAGE_MESSAGE, appStateFrom, isMiniApp, withAppStorage } from './saved-apps.js';

describe('isMiniApp', () => {
  it('is a file Build Mini App made, and nothing else', () => {
    expect(isMiniApp({ metadata: { role: 'mini-app' }, mimeType: 'text/html; charset=utf-8' })).toBe(true);
    expect(isMiniApp({ metadata: { role: 'cover' }, mimeType: 'text/html' })).toBe(false);
    expect(isMiniApp({ metadata: null, mimeType: 'text/html' })).toBe(false);
    expect(isMiniApp({ metadata: { role: 'mini-app' }, mimeType: 'application/pdf' })).toBe(false);
  });
});

describe('withAppStorage', () => {
  it('puts the shim first in <head>, before any of the app runs', () => {
    const page = withAppStorage('<!doctype html><html><head><title>A</title><script>app()</script></head></html>', {});
    const shim = page.indexOf("defineProperty(window,'localStorage'");
    expect(shim).toBeGreaterThan(0);
    expect(shim).toBeLessThan(page.indexOf('<title>'));
    expect(shim).toBeLessThan(page.indexOf('app()'));
  });

  it('seeds the saved state and cannot be closed early by a stored value', () => {
    const page = withAppStorage('<html><head></head></html>', { notes: '</script><script>alert(1)</script>' });
    expect(page).not.toContain('</script><script>alert(1)');
    expect(page).toContain('\\u003c/script>');
  });

  it('works on a page with no head, and with none at all', () => {
    expect(withAppStorage('<html><body>x</body></html>', {})).toMatch(/^<html><head><script>/);
    expect(withAppStorage('<p>x</p>', {})).toMatch(/^<script>/);
  });

  it('behaves as a Storage when run', () => {
    const posted: unknown[] = [];
    const page = withAppStorage('<p>x</p>', { a: '1' });
    const script = page.slice('<script>'.length, page.indexOf('</script>'));
    const listeners: Record<string, () => void> = {};
    const window: Record<string, unknown> = {};
    const timers: (() => void)[] = [];
    new Function('window', 'parent', 'setTimeout', 'clearTimeout', 'addEventListener', script)(
      window,
      { postMessage: (message: unknown) => posted.push(message) },
      (fn: () => void) => timers.push(fn),
      () => undefined,
      (name: string, fn: () => void) => (listeners[name] = fn),
    );
    const storage = window['localStorage'] as Storage;
    expect(storage.getItem('a')).toBe('1');
    storage.setItem('b', 2 as unknown as string);
    expect(storage.length).toBe(2);
    expect(storage.key(1)).toBe('b');
    timers.shift()?.();
    expect(posted).toEqual([{ type: APP_STORAGE_MESSAGE, state: { a: '1', b: '2' } }]);
  });
});

describe('appStateFrom', () => {
  it('keeps string values from our message, and refuses anything else', () => {
    expect(appStateFrom({ type: APP_STORAGE_MESSAGE, state: { a: 'x', b: 3 } })).toEqual({ a: 'x' });
    expect(appStateFrom({ type: 'other', state: {} })).toBeNull();
    expect(appStateFrom('nope')).toBeNull();
    expect(appStateFrom({ type: APP_STORAGE_MESSAGE, state: { big: 'x'.repeat(1_000_001) } })).toBeNull();
  });
});
