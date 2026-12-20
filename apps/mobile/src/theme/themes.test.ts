import { DEFAULT_THEME_ID, THEMES, contrastRatio } from '@homelab/shared';

import { LAB_CHOICE, parseStoredChoice, resolveChoice, SYSTEM_CHOICE } from './choice';
import { colorsOf, withAlpha } from './tokens';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { BG_BASE } = require('./splashColors') as { BG_BASE: string };

describe('theme tokens', () => {
  it('maps every lab theme to a complete colour set', () => {
    expect(THEMES.length).toBeGreaterThanOrEqual(12);
    for (const theme of THEMES) {
      const colors = colorsOf(theme);
      const flat = [
        colors.ink,
        colors.panel,
        colors.panelRaised,
        colors.line,
        colors.lineBright,
        colors.text,
        colors.textDim,
        colors.textFaint,
        colors.signal,
        colors.signalDim,
        colors.onSignal,
        ...Object.values(colors.trace),
        ...Object.values(colors.state),
        ...Object.values(colors.category),
      ];
      for (const value of flat) expect(value).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it('puts readable text on the signal colour in every theme', () => {
    for (const theme of THEMES) {
      const colors = colorsOf(theme);
      expect(contrastRatio(colors.signal, colors.onSignal)).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps the splash on the default theme ink', () => {
    const fallback = THEMES.find((theme) => theme.id === DEFAULT_THEME_ID)!;
    expect(BG_BASE.toLowerCase()).toBe(fallback.tokens.ink.toLowerCase());
  });

  it('derives translucent glass steps from each theme’s own tokens', () => {
    for (const theme of THEMES) {
      const { glass, panel, panelRaised, lineBright, signal } = colorsOf(theme);
      for (const value of Object.values(glass)) {
        expect(value).toMatch(/^#[0-9a-fA-F]{8}$/);
        expect(value.slice(7).toLowerCase()).not.toBe('ff');
      }
      expect(glass.fill.slice(0, 7)).toBe(panel);
      expect(glass.fillRaised.slice(0, 7)).toBe(panelRaised);
      expect(glass.border.slice(0, 7)).toBe(lineBright);
      expect(glass.tint.slice(0, 7)).toBe(signal);
    }
  });

  it('appends alpha as two hex digits', () => {
    expect(withAlpha('#000000', 0.5)).toBe('#00000080');
    expect(withAlpha('#ffffff', 2)).toBe('#ffffffff');
  });
});

describe('theme choice', () => {
  it('follows the phone on system', () => {
    expect(resolveChoice(SYSTEM_CHOICE, 'dark').scheme).toBe('dark');
    expect(resolveChoice(SYSTEM_CHOICE, 'light').scheme).toBe('light');
  });

  // The lab's theme is the web's: one look across both, whatever the phone says.
  it('shows the lab\'s theme by default', () => {
    const light = THEMES.find((theme) => theme.scheme === 'light')!;
    expect(resolveChoice(LAB_CHOICE, 'dark', light.id).id).toBe(light.id);
    expect(resolveChoice(null, null, 'moss').id).toBe('moss');
    expect(resolveChoice(LAB_CHOICE, 'dark', null).id).toBe(DEFAULT_THEME_ID);
  });

  it('never blanks on an unknown or mangled value', () => {
    expect(resolveChoice(LAB_CHOICE, 'dark', 'no-such-theme').id).toBe(DEFAULT_THEME_ID);
    expect(parseStoredChoice('no-such-theme')).toBe(LAB_CHOICE);
    expect(parseStoredChoice(null)).toBe(LAB_CHOICE);
    expect(parseStoredChoice(SYSTEM_CHOICE)).toBe(SYSTEM_CHOICE);
  });
});
