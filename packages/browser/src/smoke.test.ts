import { describe, expect, it } from 'vitest';
import { findExecutable, NoBrowserError, requireExecutable } from './executable.js';
import { browserState, closeBrowser, withPage } from './pool.js';

describe('findExecutable', () => {
  it('prefers an explicitly configured path', () => {
    expect(findExecutable({ BROWSER_EXECUTABLE_PATH: '/usr/bin/chromium' } as NodeJS.ProcessEnv)).toBe(
      '/usr/bin/chromium',
    );
  });

  it('returns null for a configured path that is not there', () => {
    // Null rather than falling back: someone who named a binary meant that
    // binary, and silently using a different one would be worse than failing.
    expect(findExecutable({ BROWSER_EXECUTABLE_PATH: '/nope/chromium' } as NodeJS.ProcessEnv)).toBeNull();
  });

  it('explains what to do when there is no browser at all', () => {
    expect(() => requireExecutable({ BROWSER_EXECUTABLE_PATH: '/nope' } as NodeJS.ProcessEnv)).toThrow(
      NoBrowserError,
    );
    expect(() => requireExecutable({ BROWSER_EXECUTABLE_PATH: '/nope' } as NodeJS.ProcessEnv)).toThrow(
      /BROWSER_EXECUTABLE_PATH/,
    );
  });
});

/**
 * These drive a real Chromium, so they run only where one exists. A lab
 * without a browser installed still gets a green suite — the same convention
 * the Redis and MinIO suites already use.
 */
const chromium = findExecutable();
const describeBrowser = chromium ? describe : describe.skip;

describeBrowser(`the pool (requires Chromium — found ${chromium ?? 'none'})`, () => {
  it('renders a page and returns what the work asked for', async () => {
    const title = await withPage({ viewportWidth: 800, viewportHeight: 600 }, async (page) => {
      await page.setContent('<title>Hello</title><h1>Rendered</h1>');
      return page.title();
    });

    expect(title).toBe('Hello');
  }, 60_000);

  it('honours the viewport it is given', async () => {
    const size = await withPage({ viewportWidth: 1024, viewportHeight: 768 }, async (page) => {
      await page.setContent('<p>x</p>');
      return page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    });

    expect(size).toEqual({ w: 1024, h: 768 });
  }, 60_000);

  it('gives each job its own context, which is what isolates state', async () => {
    // Two workflows must not see each other's cookies, storage or cache.
    // Playwright guarantees that between *contexts*, so the property to assert
    // is that no two jobs share one — asserting through localStorage would
    // need a real origin, since `setContent` runs on about:blank where storage
    // access is denied.
    const contexts: unknown[] = [];
    const cookies: unknown[][] = [];

    for (const _ of [0, 1]) {
      await withPage({ viewportWidth: 400, viewportHeight: 300 }, async (page) => {
        await page.setContent('<p>x</p>');
        contexts.push(page.context());
        cookies.push(await page.context().cookies());
      });
    }

    expect(contexts[0]).not.toBe(contexts[1]);
    // And each starts empty rather than inheriting the previous job's state.
    expect(cookies[0]).toEqual([]);
    expect(cookies[1]).toEqual([]);
  }, 60_000);

  it('closes the context even when the work throws', async () => {
    // A leaked context is a leaked renderer process, and a handful of those
    // exhaust a lab's memory faster than the browser itself does.
    await expect(
      withPage({ viewportWidth: 400, viewportHeight: 300 }, async () => {
        throw new Error('work failed');
      }),
    ).rejects.toThrow('work failed');

    expect(browserState().inFlight).toBe(0);
  }, 60_000);

  it('reuses one browser across calls rather than launching each time', async () => {
    await withPage({ viewportWidth: 200, viewportHeight: 200 }, async (page) => {
      await page.setContent('<p>a</p>');
    });
    const first = browserState().open;

    await withPage({ viewportWidth: 200, viewportHeight: 200 }, async (page) => {
      await page.setContent('<p>b</p>');
    });

    expect(first).toBe(true);
    expect(browserState().open).toBe(true);
    await closeBrowser();
    expect(browserState().open).toBe(false);
  }, 60_000);
});
