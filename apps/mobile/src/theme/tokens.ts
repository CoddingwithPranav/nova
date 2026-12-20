import { contrastRatio, type Theme as LabTheme } from '@homelab/shared';

/**
 * A lab theme as React Native reads it.
 *
 * The dashboard turns each token into a CSS variable; a phone has no cascade,
 * so the same tokens become one object per theme. The names are the lab's own
 * in camelCase — `panel-raised` is `panelRaised` — so a component reads the
 * palette the operator already knows, and a theme added to `shared` reaches
 * the phone with no change here.
 */
export interface ThemeColors {
  ink: string;
  panel: string;
  panelRaised: string;
  line: string;
  lineBright: string;
  text: string;
  textDim: string;
  textFaint: string;
  signal: string;
  signalDim: string;
  /** Text drawn on a `signal` fill — whichever of ink and text reads better on it. */
  onSignal: string;
  trace: { cpu: string; gpu: string; memory: string };
  state: {
    queued: string;
    running: string;
    completed: string;
    failed: string;
    cancelled: string;
    waiting: string;
    pending: string;
  };
  category: {
    ai: string;
    generation: string;
    media: string;
    network: string;
    document: string;
    publishing: string;
    browser: string;
    utility: string;
  };
  /** A dark veil for sheets and lightboxes, from the theme's own ink. */
  scrim: string;
  /**
   * Translucent steps of the theme's own surfaces, for the glass look: a panel
   * the ambient glow shows through, a hairline that catches light, a tint of
   * the signal colour. Never a new colour — each is a token plus an alpha.
   */
  glass: { fill: string; fillRaised: string; border: string; tint: string; highlight: string };
}

/** `#rrggbb` + an alpha, for a translucent step of a token — never a new colour. */
export function withAlpha(hex: string, opacity: number): string {
  const clamped = Math.max(0, Math.min(1, opacity));
  return `${hex}${Math.round(clamped * 255)
    .toString(16)
    .padStart(2, '0')}`;
}

export function colorsOf(theme: LabTheme): ThemeColors {
  const t = theme.tokens;
  return {
    ink: t.ink,
    panel: t.panel,
    panelRaised: t['panel-raised'],
    line: t.line,
    lineBright: t['line-bright'],
    text: t.text,
    textDim: t['text-dim'],
    textFaint: t['text-faint'],
    signal: t.signal,
    signalDim: t['signal-dim'],
    onSignal: contrastRatio(t.signal, t.ink) >= contrastRatio(t.signal, t.text) ? t.ink : t.text,
    trace: { cpu: t['trace-cpu'], gpu: t['trace-gpu'], memory: t['trace-memory'] },
    state: {
      queued: t['state-queued'],
      running: t['state-running'],
      completed: t['state-completed'],
      failed: t['state-failed'],
      cancelled: t['state-cancelled'],
      waiting: t['state-waiting'],
      pending: t['state-pending'],
    },
    category: {
      ai: t['category-ai'],
      generation: t['category-generation'],
      media: t['category-media'],
      network: t['category-network'],
      document: t['category-document'],
      publishing: t['category-publishing'],
      browser: t['category-browser'],
      utility: t['category-utility'],
    },
    scrim: withAlpha(theme.scheme === 'dark' ? t.ink : t.text, 0.72),
    glass: {
      fill: withAlpha(t.panel, theme.scheme === 'dark' ? 0.62 : 0.74),
      fillRaised: withAlpha(t['panel-raised'], theme.scheme === 'dark' ? 0.78 : 0.86),
      border: withAlpha(t['line-bright'], theme.scheme === 'dark' ? 0.5 : 0.7),
      tint: withAlpha(t.signal, 0.16),
      highlight: withAlpha(t.text, theme.scheme === 'dark' ? 0.08 : 0.05),
    },
  };
}
