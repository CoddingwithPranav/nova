import type { Page } from '@homelab/browser';
import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';

/**
 * Loading a page, ready to capture.
 *
 * Shared by the screenshot and PDF nodes, because "navigate somewhere and wait
 * until it is actually finished" is the same problem for both and is where all
 * the subtlety is.
 */

export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle';

export interface LoadOptions {
  url: string;
  waitUntil: WaitUntil;
  timeoutMs: number;
  /** A selector that must appear before capturing. */
  waitForSelector?: string | undefined;
  /** A fixed settle time after loading, for animations. */
  settleMs?: number;
  /** CSS injected before capture — usually to hide cookie banners. */
  injectCss?: string | undefined;
}

export async function loadPage(page: Page, options: LoadOptions): Promise<{ status: number }> {
  let response;
  try {
    response = await page.goto(options.url, {
      // `networkidle` is the honest choice for a screenshot of a modern page —
      // `load` fires long before a client-rendered app has drawn anything — but
      // it never settles on a page with polling or a live connection, which is
      // why it is a choice rather than the only behaviour.
      waitUntil: options.waitUntil,
      timeout: options.timeoutMs,
    });
  } catch (cause) {
    throw asLoadError(cause, options.url);
  }

  if (options.waitForSelector) {
    try {
      await page.waitForSelector(options.waitForSelector, { timeout: options.timeoutMs });
    } catch {
      throw new ToolPermanentError(
        `The page loaded but "${options.waitForSelector}" never appeared`,
        undefined,
        {
          remediation:
            'Check the selector, or remove it and use a settle delay instead.',
        },
      );
    }
  }

  if (options.injectCss?.trim()) {
    // After load, so it wins over the page's own stylesheets without needing
    // !important on every rule.
    await page.addStyleTag({ content: options.injectCss }).catch(() => undefined);
  }

  if (options.settleMs && options.settleMs > 0) {
    await page.waitForTimeout(options.settleMs);
  }

  return { status: response?.status() ?? 0 };
}

/**
 * Navigation failures, split by whether trying again could help.
 *
 * A DNS failure or a refused connection will fail identically on a retry; a
 * timeout on a slow page may not.
 */
function asLoadError(cause: unknown, url: string): Error {
  const message = (cause as Error).message ?? String(cause);

  if (/ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_CERT/.test(message)) {
    return new ToolPermanentError(`Could not load ${url}: ${firstLine(message)}`, cause, {
      remediation: 'Check the URL is reachable from this machine.',
    });
  }
  if (/Timeout|timeout/.test(message)) {
    return new ToolTransientError(`${url} did not finish loading in time`, cause);
  }
  return new ToolTransientError(`Could not load ${url}: ${firstLine(message)}`, cause);
}

/** Playwright errors carry a long call log; the first line is the reason. */
function firstLine(message: string): string {
  return message.split('\n')[0]!.trim();
}
