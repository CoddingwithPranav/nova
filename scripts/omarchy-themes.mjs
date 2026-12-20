#!/usr/bin/env node
/**
 * Turns the Omarchy desktop themes (~/.local/share/omarchy/themes/<name>/colors.toml)
 * into lab themes, written as data to packages/shared/src/omarchy-themes.ts.
 *
 * The ground, text and accent are Omarchy's own. Where a palette cannot meet the
 * readability bars `themes.test.ts` holds every theme to (text 7:1, a job state
 * 3:1, six states tellable apart), the colour is moved in lightness only — or,
 * for a monochrome theme whose ANSI colours are all one grey, a state takes the
 * lab's own hue at the theme's lightness. Re-run after Omarchy adds a theme:
 *
 *   node scripts/omarchy-themes.mjs [themes-dir]
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = process.argv[2] ?? join(homedir(), '.local/share/omarchy/themes');
const out = join(dirname(fileURLToPath(import.meta.url)), '../packages/shared/src/omarchy-themes.ts');

/* -------- colour maths (same formulas as themes.ts) -------- */
const ch = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb) => '#' + rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
const lin = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (hex) => { const [r, g, b] = ch(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
function lab(hex) {
  const [r, g, b] = ch(hex).map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, y = 0.2126 * r + 0.7152 * g + 0.0722 * b, z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (v) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
const dist = (a, b) => { const p = lab(a), q = lab(b); return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); };
const mix = (a, b, t) => { const p = ch(a), q = ch(b); return toHex(p.map((v, i) => v + (q[i] - v) * t)); };

/** Moves a colour toward white (dark ground) or black (light ground) until it clears `ratio` on every ground. */
function readable(hex, grounds, ratio, dark) {
  const target = dark ? '#ffffff' : '#000000';
  for (let t = 0; t <= 1.0001; t += 0.02) {
    const c = mix(hex, target, t);
    if (grounds.every((g) => contrast(c, g) >= ratio)) return c;
  }
  return target;
}

/** Moves a surface away from (or toward) the ground until it is visibly separate. */
function separate(hex, from, ratio, dark) {
  const target = dark ? '#ffffff' : '#000000';
  for (let t = 0; t <= 1.0001; t += 0.01) {
    const c = mix(hex, target, t);
    if (contrast(c, from) >= ratio) return c;
  }
  return target;
}

/* -------- the lab's own hues, for a theme whose palette is all one grey -------- */
const LAB_DARK = { blue: '#5aa8f0', green: '#52d9a0', red: '#ff6b6b', yellow: '#e0b04a', magenta: '#b48cfa', cyan: '#4cc9f0', pink: '#e07bb0' };
const LAB_LIGHT = { blue: '#1f63b8', green: '#2d7d50', red: '#c21e3a', yellow: '#9a6408', magenta: '#7046c4', cyan: '#1a7f9a', pink: '#a83c7c' };
const chroma = (hex) => { const [, a, b] = lab(hex); return Math.hypot(a, b); };

function parse(file) {
  const c = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([a-z_]+)\s*=\s*"([^"]*)"/);
    if (m) c[m[1]] = m[2].startsWith('#') ? m[2].toLowerCase() : m[2];
  }
  return c;
}

const NAMES = {
  'catppuccin': 'Catppuccin Mocha', 'catppuccin-latte': 'Catppuccin Latte', 'flexoki-light': 'Flexoki Light',
  'osaka-jade': 'Osaka Jade', 'retro-82': 'Retro 82', 'rose-pine': 'Rosé Pine Dawn', 'tokyo-night': 'Tokyo Night',
  'matte-black': 'Matte Black', 'last-horizon': 'Last Horizon',
};
const title = (id) => NAMES[id] ?? id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

function build(id, c) {
  const dark = c.mode !== 'light';
  const bg = c.background;
  // Dark: the page is the window colour and panels step lighter. Light: panels
  // are the paper and the page sits one shade darker, as the lab's light themes do.
  const ink = dark ? bg : c.dark_background ?? mix(bg, '#000000', 0.05);
  let panel = dark ? mix(bg, c.lighter_background ?? mix(bg, '#ffffff', 0.08), 0.45) : bg;
  panel = separate(panel, ink, 1.06, !dark ? false : true);
  if (!dark && contrast(panel, ink) < 1.05) panel = mix(bg, '#ffffff', 0.5);
  let raised = dark ? c.lighter_background ?? mix(panel, '#ffffff', 0.05) : c.darker_background ?? mix(bg, '#000000', 0.08);
  if (dark && contrast(raised, panel) < 1.04) raised = separate(panel, panel, 1.08, true);
  const line = separate(c.selection ?? mix(panel, dark ? '#ffffff' : '#000000', 0.12), panel, 1.2, dark);
  const lineBright = separate(c.muted ?? line, line, 1.2, dark);

  const grounds = [ink, panel];
  const text = readable(c.bright_foreground ?? c.foreground, grounds, 7.5, dark);
  const dim = readable(c.light_foreground ?? mix(text, panel, 0.35), grounds, 4.8, dark);
  const faint = readable(c.dark_foreground ?? mix(text, panel, 0.55), grounds, 3.3, dark);
  const signal = readable(c.accent, grounds, 3.3, dark);

  // Take each hue from the theme when it actually has one; a grey "red" is not a red.
  const fallback = dark ? LAB_DARK : LAB_LIGHT;
  const hue = (keys, name) => {
    for (const k of keys) if (c[k] && chroma(c[k]) > 18) return c[k];
    return fallback[name];
  };
  const pick = (keys, name) => readable(hue(keys, name), [ink], 3.3, dark);

  const states = {
    'state-running': pick(['blue', 'bright_blue', 'cyan'], 'blue'),
    'state-completed': pick(['green', 'bright_green'], 'green'),
    'state-failed': pick(['red', 'bright_red'], 'red'),
    'state-cancelled': pick(['yellow', 'bright_yellow', 'orange'], 'yellow'),
    'state-waiting': pick(['magenta', 'bright_magenta'], 'magenta'),
  };
  // Six states must be told apart: anything too close to an earlier one takes the lab's hue.
  const order = ['state-running', 'state-completed', 'state-failed', 'state-cancelled', 'state-waiting'];
  const fbKey = { 'state-running': 'blue', 'state-completed': 'green', 'state-failed': 'red', 'state-cancelled': 'yellow', 'state-waiting': 'magenta' };
  const queued = readable(c.light_foreground ?? dim, [ink], 3.3, dark);
  const fixDistinct = (map, keys, fb, extra = []) => {
    for (let pass = 0; pass < 3; pass++) {
      for (const [i, k] of keys.entries()) {
        const others = [...extra, ...keys.filter((_, j) => j !== i).map((j) => map[j])];
        if (others.some((o) => dist(map[k], o) <= 16)) map[k] = readable(fb[k], [ink], 3.3, dark);
      }
    }
    // Last resort: spread the lab's hues further apart in lightness.
    for (const [i, k] of keys.entries()) {
      const others = [...extra, ...keys.filter((_, j) => j !== i).map((j) => map[j])];
      if (others.some((o) => dist(map[k], o) <= 16)) map[k] = readable(fb[k], [ink], 4.5, dark);
    }
  };
  fixDistinct(states, order, Object.fromEntries(order.map((k) => [k, fallback[fbKey[k]]])), [queued]);
  // Queued is the dim grey; if a state collided with it, push it a step.
  if (order.some((k) => dist(states[k], queued) <= 16)) {
    for (const k of order) if (dist(states[k], queued) <= 16) states[k] = readable(fallback[fbKey[k]], [ink], 4.5, dark);
  }

  const traces = {
    'trace-cpu': pick(['cyan', 'bright_cyan', 'blue'], 'cyan'),
    'trace-gpu': pick(['magenta', 'bright_magenta'], 'pink'),
    'trace-memory': pick(['green', 'yellow'], 'green'),
  };
  fixDistinct(traces, Object.keys(traces), { 'trace-cpu': fallback.cyan, 'trace-gpu': fallback.pink, 'trace-memory': fallback.yellow });

  // A node that has not started: lighter than the border on a dark ground, darker on a light one.
  let pending = mix(lineBright, faint, 0.5);
  for (let t = 0; t <= 1; t += 0.05) {
    pending = mix(lineBright, faint, 0.5 + t * 0.5);
    const ok = dark ? lum(pending) > lum(lineBright) : lum(pending) < lum(lineBright);
    if (ok && contrast(pending, panel) >= 2.1) break;
  }
  // When the border and the faint text are one colour (Ethereal), step toward the text instead.
  for (let t = 0.1; t <= 1 && !(dark ? lum(pending) > lum(lineBright) : lum(pending) < lum(lineBright)); t += 0.05) {
    pending = mix(lineBright, text, t);
  }

  // Categories stay muted: each hue pulled halfway to the text colour.
  const catSrc = {
    'category-ai': hue(['magenta'], 'magenta'),
    'category-generation': hue(['bright_magenta', 'red'], 'pink'),
    'category-media': hue(['green', 'cyan'], 'green'),
    'category-network': hue(['blue', 'cyan'], 'blue'),
    'category-document': dim,
    'category-publishing': hue(['orange', 'yellow'], 'yellow'),
    'category-browser': hue(['cyan', 'blue'], 'cyan'),
    'category-utility': faint,
  };
  const cats = Object.fromEntries(
    Object.entries(catSrc).map(([k, v]) => [k, readable(mix(v, text, 0.25), [panel], 3.3, dark)]),
  );

  return {
    id: `omarchy-${id}`,
    name: title(id),
    description: `Omarchy's ${title(id)}${dark ? '' : ', light'} — the same palette as the desktop.`,
    scheme: dark ? 'dark' : 'light',
    tokens: {
      ink, panel, 'panel-raised': raised, line, 'line-bright': lineBright,
      text, 'text-dim': dim, 'text-faint': faint,
      signal, 'signal-dim': mix(signal, ink, 0.6),
      ...traces,
      'state-queued': queued, ...states, 'state-pending': pending,
      ...cats,
    },
  };
}

const ids = readdirSync(root).filter((d) => existsSync(join(root, d, 'colors.toml'))).sort();
const themes = ids.map((id) => build(id, parse(join(root, id, 'colors.toml'))));

const ORDER = ['ink', 'panel', 'panel-raised', 'line', 'line-bright', 'text', 'text-dim', 'text-faint', 'signal', 'signal-dim',
  'trace-cpu', 'trace-gpu', 'trace-memory', 'state-queued', 'state-running', 'state-completed', 'state-failed',
  'state-cancelled', 'state-waiting', 'state-pending', 'category-ai', 'category-generation', 'category-media',
  'category-network', 'category-document', 'category-publishing', 'category-browser', 'category-utility'];

const body = themes.map((t) => `  {
    id: '${t.id}',
    name: '${t.name.replace(/'/g, "\\'")}',
    description: '${t.description.replace(/'/g, "\\'")}',
    scheme: '${t.scheme}',
    tokens: {
${ORDER.map((k) => `      ${/^[a-z]+$/.test(k) ? k : `'${k}'`}: '${t.tokens[k]}',`).join('\n')}
    },
  },`).join('\n');

writeFileSync(out, `/**
 * The Omarchy desktop themes, as lab themes. Generated by
 * \`node scripts/omarchy-themes.mjs\` from ~/.local/share/omarchy/themes — do not
 * edit by hand; re-run it. Ground, text and accent are Omarchy's own; a colour
 * is moved only where it would miss the bars in \`themes.test.ts\`.
 */
import type { Theme } from './themes.js';

export const OMARCHY_THEMES: readonly Theme[] = [
${body}
];
`);
console.log(`wrote ${themes.length} themes → ${out}`);
