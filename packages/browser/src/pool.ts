import type { Browser, BrowserContext, Page } from 'playwright-core';
import { requireExecutable } from './executable.js';

/**
 * One browser for the process, launched on first use and closed when idle.
 *
 * Three constraints shape this, and they pull against each other:
 *
 * - **Launching is slow.** A cold Chromium costs a second or two, which is a
 *   large fraction of a screenshot's total time.
 * - **A browser is expensive to keep.** Idle Chromium holds hundreds of
 *   megabytes, and this lab rations memory through the resource scheduler.
 * - **Browsers leak.** A long-lived one accumulates memory across pages.
 *
 * So: one shared browser, reused while work keeps arriving, closed after a
 * period of quiet, and given a fresh *context* per job rather than a fresh
 * browser. A context is cheap, and it isolates cookies, storage and cache —
 * which matters because two workflows must not see each other's sessions.
 */

/** How long the browser survives with nothing to do. */
const IDLE_SHUTDOWN_MS = Number(process.env['BROWSER_IDLE_MS'] ?? 60_000);

/** Refuse to keep one browser alive indefinitely, however busy it is. */
const MAX_LIFETIME_MS = Number(process.env['BROWSER_MAX_LIFETIME_MS'] ?? 30 * 60_000);

export interface PageOptions {
  viewportWidth: number;
  viewportHeight: number;
  deviceScaleFactor?: number;
  userAgent?: string | undefined;
}

let browser: Browser | null = null;
let launchedAt = 0;
let inFlight = 0;
let idleTimer: NodeJS.Timeout | null = null;
/** Serialises concurrent launches so two jobs cannot start two browsers. */
let launching: Promise<Browser> | null = null;

async function launch(): Promise<Browser> {
  // Imported here, not at module load. `playwright-core` is a sizeable
  // dependency and a lab that never takes a screenshot should not pay to load
  // it at worker startup (spec §17).
  const { chromium } = await import('playwright-core');

  return chromium.launch({
    executablePath: requireExecutable(),
    args: [
      // The worker often runs as root in a container, where the sandbox cannot
      // initialise. The pages opened here are already untrusted content, which
      // is why every job gets its own context and why the SSRF policy applies
      // to the URL before the browser ever sees it.
      '--no-sandbox',
      '--disable-dev-shm-usage',
      // /dev/shm is small in most containers, and Chromium crashes rather than
      // degrading when it fills.
      '--disable-gpu',
      '--hide-scrollbars',
      '--mute-audio',
    ],
  });
}

async function acquire(): Promise<Browser> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  // Recycle a browser that has been alive too long, but only while nothing is
  // using it — closing one mid-screenshot would fail a job to save memory.
  if (browser && inFlight === 0 && Date.now() - launchedAt > MAX_LIFETIME_MS) {
    const stale = browser;
    browser = null;
    await stale.close().catch(() => undefined);
  }

  if (browser?.isConnected()) return browser;

  // A crashed browser leaves a disconnected handle behind.
  browser = null;
  launching ??= launch().then((launched) => {
    browser = launched;
    launchedAt = Date.now();
    launching = null;
    return launched;
  });

  try {
    return await launching;
  } catch (error) {
    launching = null;
    throw error;
  }
}

function scheduleIdleShutdown(): void {
  if (inFlight > 0 || idleTimer) return;

  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (inFlight > 0) return;
    const idle = browser;
    browser = null;
    void idle?.close().catch(() => undefined);
  }, IDLE_SHUTDOWN_MS);

  // Never hold the process open for the sake of an idle browser.
  idleTimer.unref();
}

/**
 * Runs `work` with a fresh page in its own context, then disposes of both.
 *
 * The context is always closed, including on failure — a leaked context is a
 * leaked renderer process, and a handful of those exhaust a lab's memory far
 * faster than the browser itself does.
 */
export async function withPage<T>(
  options: PageOptions,
  work: (page: Page) => Promise<T>,
): Promise<T> {
  const active = await acquire();
  inFlight += 1;

  let context: BrowserContext | null = null;
  try {
    context = await active.newContext({
      viewport: { width: options.viewportWidth, height: options.viewportHeight },
      deviceScaleFactor: options.deviceScaleFactor ?? 1,
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
      // Untrusted pages: no permissions, no stored state carried in or out.
      permissions: [],
timezoneId: 'UTC',
    });

    const page = await context.newPage();
    return await work(page);
  } finally {
    await context?.close().catch(() => undefined);
    inFlight -= 1;
    scheduleIdleShutdown();
  }
}

/** Closes the browser now. Called on worker shutdown. */
export async function closeBrowser(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const open = browser;
  browser = null;
  await open?.close().catch(() => undefined);
}

/** For tests and the health check. */
export function browserState(): { open: boolean; inFlight: number } {
  return { open: Boolean(browser?.isConnected()), inFlight };
}
