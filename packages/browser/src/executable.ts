import { existsSync } from 'node:fs';

/**
 * Finding a Chromium to drive.
 *
 * `playwright-core` is used rather than `playwright` deliberately: the full
 * package downloads its own browser bundle on install, roughly 450 MB per
 * platform. A home lab that already has Chromium installed should not carry a
 * second copy, and on a machine that is short of disk it is the difference
 * between the feature working and the install failing.
 *
 * The cost is that the browser is now the machine's, not a version this repo
 * pins — so a Chromium that is much older than the Playwright client can
 * mismatch on the DevTools protocol. `BROWSER_EXECUTABLE_PATH` is the way out
 * of that, and the health check reports which binary is actually in use.
 */

/** Where Chromium usually lives, in the order worth trying. */
const CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/microsoft-edge',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

export class NoBrowserError extends Error {
  constructor() {
    super(
      'No Chromium was found for the browser nodes. Install one (for example `chromium` from your package manager) ' +
        'or set BROWSER_EXECUTABLE_PATH to a Chromium-based binary.',
    );
    this.name = 'NoBrowserError';
  }
}

/**
 * The browser to launch, or null when there is none.
 *
 * Returns null rather than throwing so a health check can report the absence
 * as a status instead of an exception — a lab with no browser installed should
 * see one unhealthy tool, not a crash.
 */
export function findExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env['BROWSER_EXECUTABLE_PATH']?.trim();
  if (configured) return existsSync(configured) ? configured : null;

  return CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;
}

export function requireExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const found = findExecutable(env);
  if (!found) throw new NoBrowserError();
  return found;
}
