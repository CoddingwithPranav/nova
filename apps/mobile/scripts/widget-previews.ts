// Renders the launcher's widget previews (assets/widgets/*.png) from the same
// SVG builders the widgets draw with, on the default theme, so a preview never
// drifts from the widget it advertises. Needs rsvg-convert.
//   node scripts/widget-previews.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_THEME_ID, themeById } from '@homelab/shared';

import { colorsOf } from '../src/theme/tokens.ts';
import { brainSvg, orbSvg, sparklineSvg } from '../src/widgets/draw.ts';

const colors = colorsOf(themeById(DEFAULT_THEME_ID)!);
const out = new URL('../assets/widgets/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });

const inner = (svg: string, x: number, y: number) =>
  svg.replace('<svg ', `<svg x="${x}" y="${y}" `);
const card = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
  `<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="36" fill="${colors.panel}" stroke="${colors.line}" stroke-width="2"/>${body}</svg>`;
const text = (x: number, y: number, size: number, fill: string, value: string, weight = 400) =>
  `<text x="${x}" y="${y}" font-family="sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${value}</text>`;

// A made-up memory, shaped like a real one: clusters around a few centres.
let seed = 7;
const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const nodes = Array.from({ length: 220 }, (_, index) => {
  const centre = [[-1, 0.2], [0.8, 0.5], [0.2, -0.6], [1.4, -0.3]][index % 4]!;
  return { x: centre[0]! + (random() - 0.5) * 0.9, y: centre[1]! + (random() - 0.5) * 0.7, kind: (['fact', 'tool', 'doc'] as const)[index % 3]! };
});
const edges = Array.from({ length: 260 }, () => [Math.floor(random() * 220), Math.floor(random() * 220)] as [number, number]);

const previews: Record<string, string> = {
  orb: card(330, 330, inner(orbSvg(colors, 'idle', 220), 55, 30) + text(112, 290, 30, colors.text, 'Tap to talk', 600)),
  brain: card(660, 330, text(30, 56, 28, colors.text, 'Nova’s brain', 600) +
    inner(brainSvg(colors, { nodes, edges, counts: { fact: 73, tool: 73, doc: 74 } }, 600, 200), 30, 76) +
    text(30, 306, 22, colors.textDim, '73 memories · 73 tools · 74 docs')),
  performance: card(660, 330, text(30, 56, 24, colors.textDim, 'Views · 7 days') + text(30, 118, 56, colors.text, '12.4K', 700) +
    text(210, 118, 26, colors.state.completed, '▲ 18%') +
    inner(sparklineSvg(colors, [3, 5, 4, 8, 7, 11, 14], 600, 90), 30, 150) +
    text(30, 300, 22, colors.textDim, 'YouTube 8.1K   Instagram 3.2K   Facebook 1.1K')),
};

for (const [name, svg] of Object.entries(previews)) {
  const source = join(tmpdir(), `nova-widget-${name}.svg`);
  writeFileSync(source, svg);
  execFileSync('rsvg-convert', ['-o', join(out, `${name}.png`), source]);
  console.log(`assets/widgets/${name}.png`);
}
