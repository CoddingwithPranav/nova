import { describe, expect, it } from 'vitest';
import {
  colorDistance,
  contrastRatio,
  DEFAULT_THEME_ID,
  luminance,
  resolveThemeId,
  THEME_STORAGE_KEY,
  THEME_TOKENS,
  THEMES,
  themeById,
  themeBootScript,
  themesCss,
  type Theme,
  type ThemeToken,
} from './themes.js';

/** The six a job actually reports. `state-pending` is a node that has not started. */
const JOB_STATES = [
  'state-queued',
  'state-running',
  'state-completed',
  'state-failed',
  'state-cancelled',
  'state-waiting',
] as const satisfies readonly ThemeToken[];

const CATEGORIES = THEME_TOKENS.filter((token) => token.startsWith('category-'));
const TRACES = THEME_TOKENS.filter((token) => token.startsWith('trace-'));

/** Named so a failure says which theme and which token, not just a number. */
const each = (assert: (theme: Theme) => void) => () => {
  for (const theme of THEMES) assert(theme);
};

describe('colour maths', () => {
  it('is 21:1 for black on white and 1:1 for a colour on itself', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 1);
    expect(contrastRatio('#4cc9f0', '#4cc9f0')).toBeCloseTo(1, 5);
  });

  it('is symmetric', () => {
    expect(contrastRatio('#0a0e14', '#d8e1ec')).toBeCloseTo(contrastRatio('#d8e1ec', '#0a0e14'), 9);
  });

  it('orders luminance the way the eye does', () => {
    expect(luminance('#ffffff')).toBeCloseTo(1, 5);
    expect(luminance('#000000')).toBeCloseTo(0, 5);
    expect(luminance('#0a0e14')).toBeLessThan(luminance('#8593a5'));
  });

  it('separates two colours contrast cannot tell apart', () => {
    // A cyan and a green of near-identical lightness: ~1:1 by contrast,
    // obviously different to look at. This is why the state palette is
    // checked with a distance and not a ratio.
    expect(contrastRatio('#4cc9f0', '#52d9a0')).toBeLessThan(1.15);
    expect(colorDistance('#4cc9f0', '#52d9a0')).toBeGreaterThan(20);
    expect(colorDistance('#4cc9f0', '#4cc9f0')).toBe(0);
  });

  it('refuses a colour that is not #rrggbb', () => {
    expect(() => luminance('#fff')).toThrow();
    expect(() => luminance('rebeccapurple')).toThrow();
  });
});

describe('the theme registry', () => {
  it('is the nineteen lab themes plus the twenty-two Omarchy ones, ids and names unique', () => {
    expect(THEMES).toHaveLength(41);
    expect(THEMES.filter((theme) => theme.id.startsWith('omarchy-'))).toHaveLength(22);
    expect(new Set(THEMES.map((theme) => theme.id)).size).toBe(41);
    expect(new Set(THEMES.map((theme) => theme.name)).size).toBe(41);
  });

  it('gives every theme a kebab-case id, a name and a one-line description', () => {
    for (const theme of THEMES) {
      expect(theme.id).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
      expect(theme.name.length).toBeGreaterThan(0);
      expect(theme.description.length).toBeGreaterThan(0);
      // It goes on a card, not in a paragraph.
      expect(theme.description.length).toBeLessThanOrEqual(110);
    }
  });

  it('is thirty dark and eleven light', () => {
    const light = THEMES.filter((theme) => theme.scheme === 'light');
    expect(light).toHaveLength(11);
    expect(THEMES.filter((theme) => theme.scheme === 'dark')).toHaveLength(30);
  });

  it('starts with the default, the showreel look: paper, ink and a red-orange signal', () => {
    expect(THEMES[0]!.id).toBe(DEFAULT_THEME_ID);
    expect(themeById(DEFAULT_THEME_ID)?.scheme).toBe('light');
    // The selector renders in array order; the default belongs first.
    expect(themeById(DEFAULT_THEME_ID)!.tokens.panel).toBe('#fbfbf9');
    expect(themeById(DEFAULT_THEME_ID)!.tokens.signal).toBe('#d11f17');
    // The instrument panel the lab shipped as is still offered.
    expect(themeById('instrument')?.tokens.signal).toBe('#4cc9f0');
  });

  it(
    'sets every token and no others',
    each((theme) => {
      expect(Object.keys(theme.tokens).sort()).toEqual([...THEME_TOKENS].sort());
    }),
  );

  it(
    'writes every value as #rrggbb',
    each((theme) => {
      for (const token of THEME_TOKENS) {
        expect(theme.tokens[token], `${theme.id}.${token}`).toMatch(/^#[0-9a-f]{6}$/);
      }
    }),
  );

  it('gives no two themes the same palette', () => {
    const palettes = THEMES.map((theme) => JSON.stringify(theme.tokens));
    expect(new Set(palettes).size).toBe(THEMES.length);
  });
});

describe('every theme is readable', () => {
  it(
    'sets body text at 7:1 on both the page and a panel',
    each((theme) => {
      expect(contrastRatio(theme.tokens.text, theme.tokens.ink), `${theme.id} text/ink`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(theme.tokens.text, theme.tokens.panel), `${theme.id} text/panel`).toBeGreaterThanOrEqual(7);
    }),
  );

  it(
    'keeps dimmed text at 4.5:1 — it carries real prose',
    each((theme) => {
      expect(contrastRatio(theme.tokens['text-dim'], theme.tokens.ink), `${theme.id} dim/ink`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(theme.tokens['text-dim'], theme.tokens.panel), `${theme.id} dim/panel`).toBeGreaterThanOrEqual(4.5);
    }),
  );

  it(
    'keeps faint text at 3:1 — it labels, it does not explain',
    each((theme) => {
      expect(contrastRatio(theme.tokens['text-faint'], theme.tokens.ink), `${theme.id} faint/ink`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(theme.tokens['text-faint'], theme.tokens.panel), `${theme.id} faint/panel`).toBeGreaterThanOrEqual(3);
    }),
  );

  it(
    'clears 3:1 on the page for the accent, every job state and every trace',
    each((theme) => {
      for (const token of [...JOB_STATES, ...TRACES, 'signal'] as ThemeToken[]) {
        expect(contrastRatio(theme.tokens[token], theme.tokens.ink), `${theme.id}.${token}/ink`).toBeGreaterThanOrEqual(3);
      }
    }),
  );

  it(
    'clears 3:1 on a panel for every node category — the canvas draws them there',
    each((theme) => {
      for (const token of CATEGORIES) {
        expect(contrastRatio(theme.tokens[token], theme.tokens.panel), `${theme.id}.${token}/panel`).toBeGreaterThanOrEqual(3);
      }
    }),
  );

  it(
    'separates the surfaces enough for a border to be visible',
    each((theme) => {
      expect(contrastRatio(theme.tokens.line, theme.tokens.panel), `${theme.id} line/panel`).toBeGreaterThanOrEqual(1.15);
      expect(contrastRatio(theme.tokens['line-bright'], theme.tokens.line), `${theme.id} line-bright/line`).toBeGreaterThanOrEqual(1.15);
      expect(contrastRatio(theme.tokens.panel, theme.tokens.ink), `${theme.id} panel/ink`).toBeGreaterThanOrEqual(1.05);
    }),
  );
});

describe('every theme stays legible as an instrument', () => {
  it(
    'keeps the six job states tellable apart',
    each((theme) => {
      for (const [index, first] of JOB_STATES.entries()) {
        for (const second of JOB_STATES.slice(index + 1)) {
          expect(
            colorDistance(theme.tokens[first], theme.tokens[second]),
            `${theme.id}: ${first} vs ${second}`,
          ).toBeGreaterThan(15);
        }
      }
    }),
  );

  it(
    'keeps the three telemetry traces tellable apart',
    each((theme) => {
      for (const [index, first] of TRACES.entries()) {
        for (const second of TRACES.slice(index + 1)) {
          expect(
            colorDistance(theme.tokens[first], theme.tokens[second]),
            `${theme.id}: ${first} vs ${second}`,
          ).toBeGreaterThan(15);
        }
      }
    }),
  );

  it(
    'draws a pending node clear of a node border, which is what it sits next to',
    each((theme) => {
      const pending = luminance(theme.tokens['state-pending']);
      const border = luminance(theme.tokens['line-bright']);
      // Lighter than the border on a dark ground, darker on a light one —
      // the minimap paints it at 150 pixels wide under a translucent mask.
      if (theme.scheme === 'dark') expect(pending, theme.id).toBeGreaterThan(border);
      else expect(pending, theme.id).toBeLessThan(border);
      expect(contrastRatio(theme.tokens['state-pending'], theme.tokens.panel), theme.id).toBeGreaterThanOrEqual(2);
    }),
  );

  it(
    'points its scheme the way its ground points',
    each((theme) => {
      const ink = luminance(theme.tokens.ink);
      const text = luminance(theme.tokens.text);
      if (theme.scheme === 'dark') {
        expect(ink, theme.id).toBeLessThan(text);
        expect(ink, theme.id).toBeLessThan(0.15);
      } else {
        expect(ink, theme.id).toBeGreaterThan(text);
        expect(ink, theme.id).toBeGreaterThan(0.6);
      }
    }),
  );
});

describe('resolveThemeId', () => {
  it('returns each real id unchanged', () => {
    for (const theme of THEMES) expect(resolveThemeId(theme.id)).toBe(theme.id);
  });

  it('falls back to the default for anything else', () => {
    for (const value of [undefined, null, '', 'no-such-theme', 'Instrument', 42, {}, ['carbon']]) {
      expect(resolveThemeId(value)).toBe(DEFAULT_THEME_ID);
    }
  });

  it('always returns an id that is actually a theme', () => {
    expect(themeById(resolveThemeId('anything at all'))).toBeDefined();
  });
});

describe('themesCss', () => {
  const css = themesCss();

  it('declares the default on :root, so an un-themed first paint is right', () => {
    expect(css).toContain(':root {');
    const root = css.slice(css.indexOf(':root {'), css.indexOf('}'));
    const fallback = themeById(DEFAULT_THEME_ID)!;
    for (const token of THEME_TOKENS) {
      expect(root).toContain(`--color-${token}: ${fallback.tokens[token]};`);
    }
  });

  it('gives every theme a block declaring every token and its scheme', () => {
    for (const theme of THEMES) {
      const selector = `html[data-theme='${theme.id}'] {`;
      expect(css).toContain(selector);
      const start = css.indexOf(selector);
      const block = css.slice(start, css.indexOf('}', start));
      for (const token of THEME_TOKENS) {
        expect(block, `${theme.id}.${token}`).toContain(`--color-${token}: ${theme.tokens[token]};`);
      }
      expect(block).toContain(`color-scheme: ${theme.scheme};`);
    }
  });

  it('holds nothing undefined and nothing that could break out of a <style> tag', () => {
    expect(css).not.toMatch(/undefined|NaN|null/);
    expect(css).not.toMatch(/<\/?[a-z]/i);
  });
});

describe('themeBootScript', () => {
  const script = themeBootScript();

  it('reads the same key and default the module exports', () => {
    expect(script).toContain(JSON.stringify(THEME_STORAGE_KEY));
    expect(script).toContain(JSON.stringify(DEFAULT_THEME_ID));
  });

  it('accepts only ids that are themes', () => {
    for (const theme of THEMES) expect(script).toContain(`"${theme.id}"`);
  });

  it('survives a browser with site data blocked', () => {
    // The whole storage read is inside the try, and the attribute is written
    // outside it — a private window must still get a theme.
    const guarded = script.slice(script.indexOf('try{'), script.indexOf('catch'));
    expect(guarded).toContain('localStorage');
    expect(script.slice(script.indexOf('catch'))).toContain('d.dataset.theme=t');
  });

  it('closes over nothing and leaves no global behind', () => {
    expect(script.startsWith('(function(){')).toBe(true);
    expect(script.endsWith('})();')).toBe(true);
  });

  it('is safe to inline in a <script> tag', () => {
    expect(script).not.toContain('</');
  });
});
