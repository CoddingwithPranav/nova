import type { NovaState } from './state.js';

/**
 * The hologram's colours, read from the theme rather than baked in.
 *
 * The prototype hardcoded `#07db00` and cycled through four literal palettes.
 * A literal colour opts out of every theme — the exact bug CLAUDE.md records
 * about the canvas's category accents, which were invisible on a light ground.
 * So the orb reads the same CSS custom properties every other surface uses,
 * and follows all ten themes for nothing.
 *
 * WebGL cannot read a CSS variable, so they are resolved to numbers once at
 * mount and again whenever `data-theme` changes.
 */
export interface OrbPalette {
  bright: number;
  primary: number;
  dark: number;
  ground: number;
}

/** What the orb looks like in each state. */
export interface OrbLook {
  scale: number;
  spin: number;
  bloom: number;
  /** Which token drives the hologram, so state reads as colour. */
  token: string;
}

/**
 * **`spin` is the same in every state, and that is deliberate.**
 *
 * It used to run from 0.002 idle to 0.06 working — a thirty-fold jump — so
 * asking Nova anything sent the hologram into a visible spin. And `thinking`
 * and `working` carried different colour tokens, which makes `applyPalette`
 * dispose and rebuild every buffer mid-animation: the turn's first tool call
 * stuttered. State reads as **scale, bloom and the microphone's own pulse**,
 * which is plenty, and the ambient drift of the core and the tracks carries
 * the motion the prototype had.
 */
const SPIN = 0.002;

export const ORB_LOOKS: Record<NovaState, OrbLook> = {
  idle: { scale: 1, spin: SPIN, bloom: 1.6, token: '--color-signal' },
  listening: { scale: 1.08, spin: SPIN, bloom: 2.1, token: '--color-signal' },
  thinking: { scale: 1.02, spin: SPIN, bloom: 1.9, token: '--color-signal' },
  // The state the prototype had no concept of and the lab most needs: a run is
  // in flight and the answer is minutes away, not seconds.
  working: { scale: 1.15, spin: SPIN, bloom: 2.4, token: '--color-signal' },
  speaking: { scale: 1.1, spin: SPIN, bloom: 2.2, token: '--color-signal' },
};

/**
 * Resolves a palette from the document's current theme.
 *
 * `bright` and `dark` are derived from the one accent token rather than being
 * separate tokens, because the themes do not define a three-stop ramp per
 * state — and inventing one per theme by hand is how a palette drifts out of
 * step with the rest of the dashboard.
 */
export function readPalette(element: HTMLElement, token: string): OrbPalette {
  const styles = getComputedStyle(element);
  const accent = parseColor(styles.getPropertyValue(token)) ?? 0x07db00;
  const ground = parseColor(styles.getPropertyValue('--color-ink')) ?? 0x010603;

  return {
    bright: mix(accent, 0xffffff, 0.45),
    primary: accent,
    dark: mix(accent, ground, 0.55),
    ground,
  };
}

/**
 * The hologram's several colours: one hue per thing it shows.
 *
 * It was all `--color-signal`, a single-hue display of a memory that holds
 * three different kinds of thing. The kinds take the brain view's tokens
 * (`KIND_TOKENS` in `brain-meshes.ts`) so the two views agree on what a colour
 * means; the activity ring takes the theme's own signal, lightened (it took
 * `--color-trace-cpu`, blue in nearly every theme, so the orb's arcs stayed
 * blue on a gold or a green palette); each tool category takes
 * its own `--color-category-*`, the same accent the canvas gives it. Resolved
 * per *theme* only — never per state, which would rebuild mid-turn.
 */
export interface OrbColours extends OrbPalette {
  fact: number;
  tool: number;
  doc: number;
  activity: number;
  /** A tool category's accent, or the tool colour for one the theme does not name. */
  category(group: string): number;
}

export function readOrbColours(element: HTMLElement): OrbColours {
  const base = readPalette(element, '--color-signal');
  const styles = getComputedStyle(element);
  const token = (name: string, fallback: number) => parseColor(styles.getPropertyValue(name)) ?? fallback;
  const tool = token('--color-trace-gpu', base.bright);
  return {
    ...base,
    fact: base.bright,
    tool,
    doc: token('--color-trace-memory', base.primary),
    activity: base.bright,
    category: (group) => token(`--color-category-${group.toLowerCase()}`, tool),
  };
}

/**
 * A CSS colour to a packed integer.
 *
 * Handles the two forms the themes actually use — `#rrggbb` and
 * `oklch(...)`/`rgb(...)` as the browser resolves them. `getComputedStyle`
 * normalises most things to `rgb()`, but a custom property is returned *as
 * authored*, so the hex path is the common one.
 */
function parseColor(value: string): number | null {
  const text = value.trim();
  if (!text) return null;

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex) {
    const digits = hex[1] as string;
    const full =
      digits.length === 3
        ? digits
            .split('')
            .map((d) => d + d)
            .join('')
        : digits;
    return Number.parseInt(full, 16);
  }

  const rgb = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
  if (rgb) {
    const [r, g, b] = [rgb[1], rgb[2], rgb[3]].map((n) => Math.round(Number(n)));
    return ((r ?? 0) << 16) | ((g ?? 0) << 8) | (b ?? 0);
  }

  // Anything else (oklch, color-mix, a named colour) is resolved by letting
  // the browser do it: paint it onto a throwaway element and read it back.
  return resolveViaBrowser(text);
}

function resolveViaBrowser(value: string): number | null {
  if (typeof document === 'undefined') return null;
  const probe = document.createElement('span');
  probe.style.color = value;
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();

  const rgb = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(resolved);
  if (!rgb) return null;
  const [r, g, b] = [rgb[1], rgb[2], rgb[3]].map((n) => Math.round(Number(n)));
  return ((r ?? 0) << 16) | ((g ?? 0) << 8) | (b ?? 0);
}

function mix(a: number, b: number, amount: number): number {
  const channel = (shift: number) => {
    const from = (a >> shift) & 0xff;
    const to = (b >> shift) & 0xff;
    return Math.round(from + (to - from) * amount) & 0xff;
  };
  return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}
