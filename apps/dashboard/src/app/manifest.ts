import type { MetadataRoute } from 'next';
import { DEFAULT_THEME_ID, themeById } from '@homelab/shared';

/*
 * "Add to Home screen" opens the lab standalone, without the browser's bars,
 * so a phone that runs it from its launcher sees what the Expo app shows.
 * The colours are the default theme's ink — a manifest cannot follow the
 * operator's choice, and the page paints its own the moment it loads.
 */
export default function manifest(): MetadataRoute.Manifest {
  const ink = themeById(DEFAULT_THEME_ID)?.tokens.ink ?? '#0a0e14';
  return {
    name: 'Nova — Home Lab',
    short_name: 'Nova',
    description: 'Job orchestration and machine monitoring for a self-hosted AI lab.',
    start_url: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: ink,
    theme_color: ink,
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
  };
}
