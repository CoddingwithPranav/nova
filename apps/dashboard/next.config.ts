import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  // The shared Zod contracts are consumed as workspace TypeScript sources.
  transpilePackages: ['@homelab/shared', '@homelab/timeline', '@homelab/tool-editor-render'],
  // A public demo build sends the pages that manage accounts and keys home.
  // The API refuses them anyway (apps/api/src/demo) to everyone but the
  // operator; this keeps a visitor from landing on a page of errors. A browser
  // holding the `nova_operator` cookie is let through — it changes navigation
  // only, never what the API allows.
  async redirects() {
    if (process.env.NEXT_PUBLIC_DEMO_MODE !== 'true') return [];
    const missing = [{ type: 'cookie' as const, key: 'nova_operator' }];
    return ['settings', 'antigravity', 'coding-agents', 'remote-viewer', 'mcp'].flatMap((page) => [
      { source: `/${page}`, destination: '/', permanent: false, missing },
      { source: `/${page}/:path*`, destination: '/', permanent: false, missing },
    ]);
  },
};

export default config;
