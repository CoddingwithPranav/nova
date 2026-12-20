import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import { DEFAULT_THEME_ID, themeBootScript, themesCss } from '@homelab/shared';
import { AppShell } from '@/components/app-shell';
import { Providers } from '@/components/providers';
import './globals.css';

/*
 * The phone's type (apps/mobile/src/theme/typography.ts): Sora for display,
 * Plus Jakarta Sans for everything read. Plex Mono is kept for code alone —
 * JSON, logs, a prompt's raw text — never as the voice of a label.
 *
 * Bundled, not `next/font/google`: since 2026-11 Google answers nova's build
 * with `/l/font?kit=…&skey=…` links, which Next's loader cannot parse
 * ("next/font/google queries have exactly one entry"), and the dashboard
 * stopped building there. The Latin subset of each, as Google served it.
 */
const jakarta = localFont({
  src: './fonts/plus-jakarta-sans-latin.woff2',
  weight: '400 700',
  variable: '--font-jakarta',
});

const plexMono = localFont({
  src: [
    { path: './fonts/ibm-plex-mono-latin-400.woff2', weight: '400' },
    { path: './fonts/ibm-plex-mono-latin-500.woff2', weight: '500' },
  ],
  variable: '--font-plex-mono',
});

const sora = localFont({
  src: './fonts/sora-latin.woff2',
  weight: '500 700',
  variable: '--font-sora',
});

export const metadata: Metadata = {
  title: 'Home Lab — Operations',
  description: 'Job orchestration and machine monitoring for a self-hosted AI lab.',
  // Launched from a phone's home screen it runs standalone, like the app.
  appleWebApp: { capable: true, title: 'Nova', statusBarStyle: 'black-translucent' },
};

/*
 * `cover` lets the page reach under a phone's notch and home bar, so the top
 * bar and the drawer can pad themselves with `env(safe-area-inset-*)` the way
 * the Expo app pads with its insets.
 */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

/*
 * The palettes, and the script that picks one.
 *
 * Both are constants built from `packages/shared/src/themes.ts`, so the token
 * values, the storage key and the default id exist in exactly one place and
 * are covered by that package's tests — the dashboard has no test runner.
 *
 * The script blocks the first paint on purpose. Every other stored preference
 * here is restored in a mount effect, because reading localStorage during
 * render makes the server and client markup disagree; an effect runs after
 * paint, which for a theme means the dark palette flashes on the way to a
 * light one. Writing the attribute before React hydrates is why `<html>`
 * carries `suppressHydrationWarning`.
 */
const THEME_CSS = themesCss();
const THEME_BOOT = themeBootScript();

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      data-theme={DEFAULT_THEME_ID}
      suppressHydrationWarning
      className={`${jakarta.variable} ${plexMono.variable} ${sora.variable}`}
    >
      <head>
        <style dangerouslySetInnerHTML={{ __html: THEME_CSS }} />
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
      </head>
      <body>
        <Providers>
          <AppShell>{children}</AppShell>
          {process.env.NEXT_PUBLIC_DEMO_MODE === 'true' ? (
            <div className="pointer-events-none fixed bottom-3 left-1/2 z-[60] -translate-x-1/2 rounded-full border border-line-bright/40 bg-panel-raised/90 px-3 py-1 text-[11px] text-text-dim shadow-sm backdrop-blur">
              Public demo · sample data, resets nightly · runs are rate limited
            </div>
          ) : null}
        </Providers>
      </body>
    </html>
  );
}
