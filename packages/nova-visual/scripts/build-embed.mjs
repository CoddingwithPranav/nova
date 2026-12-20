// Bundles src/embed.ts — the orb and brain scenes with three.js — into one
// self-contained HTML document, exported as a string for the phone's WebView.
// The phone ships whatever the dashboard draws: one codebase, rebuilt by turbo.
import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const result = await build({
  entryPoints: [join(root, 'src/embed.ts')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome100'],
  minify: true,
  legalComments: 'none',
  write: false,
});
// `</script` inside the bundle would end the tag early.
const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

const html = `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>
html,body{margin:0;height:100%;overflow:hidden;background:#010603;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}
#stage{position:absolute;inset:0}
#reticle{position:absolute;left:0;top:0;opacity:0;pointer-events:none}
</style>
</head><body>
<div id="stage"></div><div id="reticle"></div>
<script>${script}</script>
</body></html>`;

const out = join(root, 'dist');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'embed-html.js'), `export const NOVA_VISUAL_HTML = ${JSON.stringify(html)};\n`);
writeFileSync(
  join(out, 'embed-html.d.ts'),
  '/** The orb and brain as one HTML document, for a WebView. */\nexport declare const NOVA_VISUAL_HTML: string;\n',
);
console.log(`nova-visual embed: ${Math.round(html.length / 1024)} KB`);
