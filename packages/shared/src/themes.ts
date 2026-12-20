/**
 * The dashboard's palettes.
 *
 * Every colour the operations console draws is a `--color-*` custom property,
 * and a Tailwind v4 utility compiles to `background-color: var(--color-panel)`
 * rather than to a literal — so redefining these properties under an
 * `html[data-theme]` selector re-skins the whole app without touching a
 * component. That is why a theme is *data* and why it lives here rather than
 * in `globals.css`: the dashboard has no test runner, and a palette with a
 * near-invisible state colour is exactly the sort of thing a test should
 * catch before a person does (the same reason `ui-hints.ts` holds the form
 * rules).
 *
 * The platform brand colours are deliberately *not* themeable. A brand colour
 * is an identity, not a state — YouTube is red on every ground.
 */

import { OMARCHY_THEMES } from './omarchy-themes.js';

/**
 * Every token a theme must set. A theme sets all of them: inheritance is how
 * a light ground ends up with text tuned for a dark one.
 */
export const THEME_TOKENS = [
  // Surfaces, back to front.
  'ink',
  'panel',
  'panel-raised',
  'line',
  'line-bright',

  // Text, in descending emphasis.
  'text',
  'text-dim',
  'text-faint',

  // The one accent. Everything else on screen is a state or a measurement.
  'signal',
  'signal-dim',

  // Telemetry series. A measurement is not a state, so these are their own
  // family and must stay separable from each other.
  'trace-cpu',
  'trace-gpu',
  'trace-memory',

  // One colour per job state, used identically wherever a state appears.
  'state-queued',
  'state-running',
  'state-completed',
  'state-failed',
  'state-cancelled',
  'state-waiting',
  /**
   * A node that has not started. Drawn over `panel` and under the minimap's
   * translucent mask, so it is deliberately lighter than `line-bright` on a
   * dark theme (and darker on a light one) — a token that reads correctly at
   * full size disappears at 150 pixels wide.
   */
  'state-pending',

  /**
   * A node's category, on the canvas. Muted on purpose: the saturated colours
   * belong to execution state, and a category must never compete with whether
   * something is running.
   */
  'category-ai',
  'category-generation',
  'category-media',
  'category-network',
  'category-document',
  'category-publishing',
  'category-browser',
  'category-utility',
] as const;

export type ThemeToken = (typeof THEME_TOKENS)[number];

export interface Theme {
  id: string;
  name: string;
  /** One line for the selector card. */
  description: string;
  /**
   * Sets `color-scheme`, so the browser's own scrollbars, form controls and
   * autofill follow the theme instead of staying dark on a white page.
   */
  scheme: 'dark' | 'light';
  tokens: Record<ThemeToken, string>;
}

/** Where the choice is kept. Per browser, like the sidebar's collapsed flag. */
export const THEME_STORAGE_KEY = 'homelab.theme';

/**
 * What an unknown id becomes: the showreel's paper, ink and red-orange signal,
 * so the console and the film read as one brand. Instrument, the dark panel
 * this lab started as, is still the first dark choice.
 */
export const DEFAULT_THEME_ID = 'film';

const LAB_THEMES: readonly Theme[] = [
  {
    id: 'film',
    name: 'Film',
    description: 'Off-white paper, near-black ink and one red-orange signal: the look of the showreel.',
    scheme: 'light',
    tokens: {
      ink: '#f1f1ee',
      panel: '#fbfbf9',
      'panel-raised': '#e9e9e5',
      line: '#d6d6d2',
      'line-bright': '#b4b4af',
      text: '#0e0e0e',
      'text-dim': '#4a4a4a',
      'text-faint': '#6e6e6a',
      signal: '#d11f17',
      'signal-dim': '#f6d5d2',
      'trace-cpu': '#1f5fb0',
      'trace-gpu': '#9c3a86',
      'trace-memory': '#2f7d43',
      'state-queued': '#5e5e5e',
      'state-running': '#1f5fb0',
      'state-completed': '#2d7d50',
      'state-failed': '#a3122f',
      'state-cancelled': '#9a6408',
      'state-waiting': '#7046c4',
      'state-pending': '#85857f',
      'category-ai': '#6f5f96',
      'category-generation': '#9a4f6c',
      'category-media': '#3d7f6b',
      'category-network': '#3c6e9c',
      'category-document': '#5f6b7c',
      'category-publishing': '#8a5a2e',
      'category-browser': '#4c6f8c',
      'category-utility': '#676d76',
    },
  },
  {
    id: 'instrument',
    name: 'Instrument',
    description: 'Cold slate and signal cyan. Built to be read at night, beside the machine.',
    scheme: 'dark',
    tokens: {
      ink: '#0a0e14',
      panel: '#111722',
      'panel-raised': '#161e2b',
      line: '#1f2937',
      'line-bright': '#2b3a4d',
      text: '#d8e1ec',
      'text-dim': '#8593a5',
      'text-faint': '#58657c',
      signal: '#4cc9f0',
      'signal-dim': '#1d5e75',
      'trace-cpu': '#3f90dd',
      'trace-gpu': '#c6589c',
      'trace-memory': '#4ea954',
      'state-queued': '#8593a5',
      'state-running': '#4cc9f0',
      'state-completed': '#52d9a0',
      'state-failed': '#ff6b6b',
      'state-cancelled': '#d9a441',
      'state-waiting': '#a78bfa',
      'state-pending': '#6b7d94',
      'category-ai': '#b0a0c8',
      'category-generation': '#c98fa6',
      'category-media': '#8fc9b4',
      'category-network': '#7fb3d5',
      'category-document': '#a8b8c8',
      'category-publishing': '#c9a17f',
      'category-browser': '#9fb8cc',
      'category-utility': '#98a4b6',
    },
  },
  {
    id: 'carbon',
    name: 'Carbon',
    description: 'Neutral near-black with an amber accent. No colour cast on photographs.',
    scheme: 'dark',
    tokens: {
      ink: '#0c0c0d',
      panel: '#161617',
      'panel-raised': '#1d1d1f',
      line: '#2a2a2c',
      'line-bright': '#3c3c3f',
      text: '#e8e8e8',
      'text-dim': '#a2a2a4',
      'text-faint': '#737376',
      signal: '#f0b429',
      'signal-dim': '#6a5114',
      'trace-cpu': '#6aa6e8',
      'trace-gpu': '#e07ba8',
      'trace-memory': '#66bd6e',
      'state-queued': '#a2a2a4',
      'state-running': '#6aa6e8',
      'state-completed': '#5ecf92',
      'state-failed': '#ff7b72',
      'state-cancelled': '#f0b429',
      'state-waiting': '#b49bfb',
      'state-pending': '#86868a',
      'category-ai': '#b9a8d4',
      'category-generation': '#d79bb0',
      'category-media': '#93cfb8',
      'category-network': '#86b9de',
      'category-document': '#b3b3b6',
      'category-publishing': '#d4a985',
      'category-browser': '#a6c0d2',
      'category-utility': '#9d9da0',
    },
  },
  {
    id: 'nocturne',
    name: 'Nocturne',
    description: 'Deep indigo under violet. The quietest of the dark set.',
    scheme: 'dark',
    tokens: {
      ink: '#0b0a16',
      panel: '#141327',
      'panel-raised': '#1b1933',
      line: '#262343',
      'line-bright': '#35315c',
      text: '#e0dcf2',
      'text-dim': '#9b95c0',
      'text-faint': '#6a6490',
      signal: '#a78bfa',
      'signal-dim': '#3f3470',
      'trace-cpu': '#6d8cf0',
      'trace-gpu': '#d472d4',
      'trace-memory': '#57c08a',
      'state-queued': '#9b95c0',
      'state-running': '#7aa2f7',
      'state-completed': '#58d39b',
      'state-failed': '#ff7a92',
      'state-cancelled': '#e3b341',
      'state-waiting': '#c4a7fd',
      'state-pending': '#7e77a8',
      'category-ai': '#c0aee8',
      'category-generation': '#dfa0c8',
      'category-media': '#8fd0b8',
      'category-network': '#93b4ee',
      'category-document': '#b2aed0',
      'category-publishing': '#d9ae8a',
      'category-browser': '#a4b0e0',
      'category-utility': '#a09ac2',
    },
  },
  {
    id: 'moss',
    name: 'Moss',
    description: 'Green-grey ground and a lime accent. Easy on a long watch.',
    scheme: 'dark',
    tokens: {
      ink: '#0a0f0c',
      panel: '#121a15',
      'panel-raised': '#18231d',
      line: '#223029',
      'line-bright': '#32463a',
      text: '#dbe7de',
      'text-dim': '#8ba393',
      'text-faint': '#5c7466',
      signal: '#9fd356',
      'signal-dim': '#40632a',
      'trace-cpu': '#4fa3c7',
      'trace-gpu': '#c479b0',
      'trace-memory': '#78c46a',
      'state-queued': '#8ba393',
      'state-running': '#5fc0d0',
      'state-completed': '#7ad17e',
      'state-failed': '#f0736f',
      'state-cancelled': '#d9a441',
      'state-waiting': '#a992e8',
      'state-pending': '#6f8a78',
      'category-ai': '#b3a5d0',
      'category-generation': '#cf9aa8',
      'category-media': '#8fcfa8',
      'category-network': '#85bcd2',
      'category-document': '#aab8ae',
      'category-publishing': '#cda77f',
      'category-browser': '#9ec4b4',
      'category-utility': '#9aa89e',
    },
  },
  {
    id: 'ember',
    name: 'Ember',
    description: 'Warm charcoal lit orange. The only theme with no blue in the ground.',
    scheme: 'dark',
    tokens: {
      ink: '#120e0b',
      panel: '#1c1613',
      'panel-raised': '#241d19',
      line: '#322822',
      'line-bright': '#463830',
      text: '#efe3da',
      'text-dim': '#ab998c',
      'text-faint': '#7a6a5f',
      signal: '#ff8c42',
      'signal-dim': '#6e3a17',
      'trace-cpu': '#5fa8d8',
      'trace-gpu': '#d874a8',
      'trace-memory': '#74bd6a',
      'state-queued': '#ab998c',
      'state-running': '#64b0e0',
      'state-completed': '#5fcf8f',
      'state-failed': '#ff6f61',
      'state-cancelled': '#e8b13c',
      'state-waiting': '#b294f0',
      'state-pending': '#8d7c6f',
      'category-ai': '#bda8d8',
      'category-generation': '#dc9ba6',
      'category-media': '#93cdae',
      'category-network': '#8cbcd8',
      'category-document': '#c0b0a4',
      'category-publishing': '#dca878',
      'category-browser': '#a8bccd',
      'category-utility': '#ab9c90',
    },
  },
  {
    id: 'abyss',
    name: 'Abyss',
    description: 'True black for an OLED panel, with the signal cyan kept bright.',
    scheme: 'dark',
    tokens: {
      ink: '#000000',
      panel: '#0b0b0d',
      'panel-raised': '#131316',
      line: '#1e1e22',
      'line-bright': '#303036',
      text: '#eaeaee',
      'text-dim': '#9ea0a8',
      'text-faint': '#6e707a',
      signal: '#22d3ee',
      'signal-dim': '#10606e',
      'trace-cpu': '#4d9dea',
      'trace-gpu': '#d269ab',
      'trace-memory': '#55c266',
      'state-queued': '#9ea0a8',
      'state-running': '#22d3ee',
      'state-completed': '#34d399',
      'state-failed': '#fb7185',
      'state-cancelled': '#fbbf24',
      'state-waiting': '#a78bfa',
      'state-pending': '#7e8089',
      'category-ai': '#b6a6d8',
      'category-generation': '#d497b4',
      'category-media': '#8ed2b6',
      'category-network': '#86bce0',
      'category-document': '#b0b2ba',
      'category-publishing': '#d6a882',
      'category-browser': '#a2bcd4',
      'category-utility': '#9fa1aa',
    },
  },
  {
    id: 'plum',
    name: 'Plum',
    description: 'Dark mauve and pink. The loudest accent in the set.',
    scheme: 'dark',
    tokens: {
      ink: '#130b13',
      panel: '#1e131e',
      'panel-raised': '#271a27',
      line: '#352435',
      'line-bright': '#4a344a',
      text: '#f0e2ee',
      'text-dim': '#b193ad',
      'text-faint': '#7f677c',
      signal: '#f472b6',
      'signal-dim': '#6d2f50',
      'trace-cpu': '#6fa6e2',
      'trace-gpu': '#e07cc4',
      'trace-memory': '#6cc07a',
      'state-queued': '#b193ad',
      'state-running': '#62b6e0',
      'state-completed': '#5fd095',
      'state-failed': '#ff7183',
      'state-cancelled': '#e6b04a',
      'state-waiting': '#b98cf5',
      'state-pending': '#937890',
      'category-ai': '#c4a9e0',
      'category-generation': '#e79eb9',
      'category-media': '#92cfb2',
      'category-network': '#93bade',
      'category-document': '#bcadba',
      'category-publishing': '#dcaa84',
      'category-browser': '#a9bcd6',
      'category-utility': '#ae9caa',
    },
  },
  {
    id: 'harbor',
    name: 'Harbor',
    description: 'Teal-navy and sky. Slate with the cold taken out of it.',
    scheme: 'dark',
    tokens: {
      ink: '#07131a',
      panel: '#0f1e28',
      'panel-raised': '#142733',
      line: '#1d3542',
      'line-bright': '#2b4a5c',
      text: '#d9e8ef',
      'text-dim': '#8aa4b1',
      'text-faint': '#5d7581',
      signal: '#38bdf8',
      'signal-dim': '#17576f',
      'trace-cpu': '#4f9fe0',
      'trace-gpu': '#cd6fa8',
      'trace-memory': '#4fb672',
      'state-queued': '#8aa4b1',
      'state-running': '#38bdf8',
      'state-completed': '#4ed19a',
      'state-failed': '#ff7a7a',
      'state-cancelled': '#e0ad45',
      'state-waiting': '#a68df8',
      'state-pending': '#6f8b99',
      'category-ai': '#b0a6d4',
      'category-generation': '#cf95b0',
      'category-media': '#8bcdb4',
      'category-network': '#82bcda',
      'category-document': '#a9bcc6',
      'category-publishing': '#cfa783',
      'category-browser': '#9cc0cf',
      'category-utility': '#99aab4',
    },
  },
  {
    id: 'aurora',
    name: 'Aurora',
    description: 'Deep teal with a mint signal — the northern sky over a quiet machine.',
    scheme: 'dark',
    tokens: {
      ink: '#071311',
      panel: '#0d1d1a',
      'panel-raised': '#122622',
      line: '#1b3531',
      'line-bright': '#294a43',
      text: '#d6efe8',
      'text-dim': '#87aba1',
      'text-faint': '#628a80',
      signal: '#3ee6b0',
      'signal-dim': '#145a47',
      'trace-cpu': '#4a9be0',
      'trace-gpu': '#c96bb9',
      'trace-memory': '#e0b04a',
      'state-queued': '#87aba1',
      'state-running': '#3ee6b0',
      'state-completed': '#9be36a',
      'state-failed': '#ff6f7d',
      'state-cancelled': '#e3a946',
      'state-waiting': '#b39cff',
      'state-pending': '#6f948a',
      'category-ai': '#b3a6d1',
      'category-generation': '#d199b3',
      'category-media': '#8fd1bb',
      'category-network': '#82b8db',
      'category-document': '#a9c2bf',
      'category-publishing': '#d1aa82',
      'category-browser': '#9fc4d1',
      'category-utility': '#9fb3ae',
    },
  },
  {
    id: 'rose',
    name: 'Rosé',
    description: 'Warm berry dark with a rose signal. Soft on the eyes, never pink-on-pink.',
    scheme: 'dark',
    tokens: {
      ink: '#140b0f',
      panel: '#1f1218',
      'panel-raised': '#28171f',
      line: '#3a2230',
      'line-bright': '#523245',
      text: '#f3dde6',
      'text-dim': '#b8919f',
      'text-faint': '#946b7b',
      signal: '#ff7aa8',
      'signal-dim': '#6b2a44',
      'trace-cpu': '#5aa0e6',
      'trace-gpu': '#c58cff',
      'trace-memory': '#6cc48a',
      'state-queued': '#b8919f',
      'state-running': '#ff7aa8',
      'state-completed': '#63d6a0',
      'state-failed': '#ff5a4f',
      'state-cancelled': '#e6b04f',
      'state-waiting': '#9d9bff',
      'state-pending': '#8f7180',
      'category-ai': '#c2a8d6',
      'category-generation': '#e0a3bb',
      'category-media': '#9ccfb8',
      'category-network': '#94b8dc',
      'category-document': '#c9b3bd',
      'category-publishing': '#d9ae8c',
      'category-browser': '#a9c0d6',
      'category-utility': '#b9a6ae',
    },
  },
  {
    id: 'midnight',
    name: 'Midnight',
    description: 'Deep indigo and a periwinkle signal, for the hours nobody else is up.',
    scheme: 'dark',
    tokens: {
      ink: '#070a1a',
      panel: '#0e1330',
      'panel-raised': '#141a3d',
      line: '#1f2852',
      'line-bright': '#2e3a6b',
      text: '#dde3ff',
      'text-dim': '#949fd4',
      'text-faint': '#6c77ad',
      signal: '#7c8cff',
      'signal-dim': '#2c357a',
      'trace-cpu': '#46b3e6',
      'trace-gpu': '#e06fb0',
      'trace-memory': '#5cc78a',
      'state-queued': '#949fd4',
      'state-running': '#4fd0ff',
      'state-completed': '#5fe0a8',
      'state-failed': '#ff6b81',
      'state-cancelled': '#f0b44c',
      'state-waiting': '#e08bff',
      'state-pending': '#727db3',
      'category-ai': '#b8adf0',
      'category-generation': '#e09cc4',
      'category-media': '#8fd4c0',
      'category-network': '#8fb8f0',
      'category-document': '#adb8dc',
      'category-publishing': '#dcb08c',
      'category-browser': '#9fc0e6',
      'category-utility': '#a8b0d4',
    },
  },
  {
    id: 'graphite',
    name: 'Graphite',
    description: 'Neutral graphite with a lime signal. Nothing tinted but the thing that matters.',
    scheme: 'dark',
    tokens: {
      ink: '#0e1012',
      panel: '#171a1d',
      'panel-raised': '#1d2125',
      line: '#2a2f34',
      'line-bright': '#3b4249',
      text: '#e2e6ea',
      'text-dim': '#9aa3ab',
      'text-faint': '#737c85',
      signal: '#c6f24e',
      'signal-dim': '#4a5c1a',
      'trace-cpu': '#4b9fe1',
      'trace-gpu': '#d16ba5',
      'trace-memory': '#e0a84a',
      'state-queued': '#9aa3ab',
      'state-running': '#c6f24e',
      'state-completed': '#4fd6a0',
      'state-failed': '#ff6b6b',
      'state-cancelled': '#e5a94b',
      'state-waiting': '#ab8dff',
      'state-pending': '#79838c',
      'category-ai': '#b6aad0',
      'category-generation': '#d19fb6',
      'category-media': '#95ccb8',
      'category-network': '#8db8d8',
      'category-document': '#b2bcc4',
      'category-publishing': '#d0ae8a',
      'category-browser': '#a4bfd2',
      'category-utility': '#a8b0b8',
    },
  },
  {
    id: 'paper',
    name: 'Paper',
    description: 'Unbleached paper, sumi-ink text and a vermilion signal — a printed page in daylight.',
    scheme: 'light',
    tokens: {
      ink: '#ebe5da',
      panel: '#f4f0e8',
      'panel-raised': '#e3ddd0',
      line: '#d6cdbc',
      'line-bright': '#bbae98',
      text: '#1f1c17',
      'text-dim': '#4d4840',
      'text-faint': '#6f675b',
      signal: '#c2410c',
      'signal-dim': '#f7d6c4',
      'trace-cpu': '#1f63b8',
      'trace-gpu': '#9c3a86',
      'trace-memory': '#2f7d43',
      'state-queued': '#5e584f',
      'state-running': '#1f63b8',
      'state-completed': '#2d7d50',
      'state-failed': '#c21e3a',
      'state-cancelled': '#9a6408',
      'state-waiting': '#7046c4',
      'state-pending': '#857a6b',
      'category-ai': '#6f5f96',
      'category-generation': '#9a4f6c',
      'category-media': '#3d7f6b',
      'category-network': '#3c6e9c',
      'category-document': '#5f6b7c',
      'category-publishing': '#8a5a2e',
      'category-browser': '#4c6f8c',
      'category-utility': '#676d76',
    },
  },
  {
    id: 'daylight',
    name: 'Daylight',
    description: 'Bright cool white and a violet signal — the lightest, for a screen under a window.',
    scheme: 'light',
    tokens: {
      ink: '#e7eaf1',
      panel: '#f1f3f8',
      'panel-raised': '#dfe3ec',
      line: '#d0d5e0',
      'line-bright': '#b5bccc',
      text: '#161922',
      'text-dim': '#444a5a',
      'text-faint': '#676d7f',
      signal: '#6d3fd8',
      'signal-dim': '#ddd2f8',
      'trace-cpu': '#1f6fbf',
      'trace-gpu': '#b13c86',
      'trace-memory': '#2b8048',
      'state-queued': '#555c6e',
      'state-running': '#1f6fbf',
      'state-completed': '#1f7f55',
      'state-failed': '#c8243f',
      'state-cancelled': '#9c6206',
      'state-waiting': '#6d3fd8',
      'state-pending': '#7d8396',
      'category-ai': '#6a5ca6',
      'category-generation': '#a04f78',
      'category-media': '#3a7f6c',
      'category-network': '#3b6ea6',
      'category-document': '#5c6a80',
      'category-publishing': '#8c5d34',
      'category-browser': '#4b6f93',
      'category-utility': '#666d7b',
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    description: 'Warm drafting paper under an engineering grid, with forest green for the action.',
    scheme: 'light',
    tokens: {
      ink: '#e6e8dc',
      panel: '#f0f2ea',
      'panel-raised': '#dde1d1',
      line: '#ccd2c0',
      'line-bright': '#aab29b',
      text: '#151d17',
      'text-dim': '#454f44',
      'text-faint': '#687165',
      signal: '#13693f',
      'signal-dim': '#bfdcc8',
      'trace-cpu': '#24639e',
      'trace-gpu': '#9a3f7c',
      'trace-memory': '#1f7a3d',
      'state-queued': '#545d52',
      'state-running': '#24639e',
      'state-completed': '#13693f',
      'state-failed': '#bd2338',
      'state-cancelled': '#946309',
      'state-waiting': '#6a4bb8',
      'state-pending': '#7b8473',
      'category-ai': '#665c92',
      'category-generation': '#934d68',
      'category-media': '#3a7a62',
      'category-network': '#386c94',
      'category-document': '#5d6a72',
      'category-publishing': '#83592f',
      'category-browser': '#4a6d85',
      'category-utility': '#656c66',
    },
  },
  {
    id: 'antigravity-ink',
    name: 'Antigravity Ink',
    description: 'The Antigravity rail: near-black green lit by acid lime.',
    scheme: 'dark',
    tokens: {
      ink: '#131a15',
      panel: '#1a221c',
      'panel-raised': '#222c24',
      line: '#2b352d',
      'line-bright': '#46514a',
      text: '#e9eee9',
      'text-dim': '#96a298',
      'text-faint': '#72806f',
      signal: '#dff463',
      'signal-dim': '#4f5c22',
      'trace-cpu': '#6fb4e8',
      'trace-gpu': '#e087b8',
      'trace-memory': '#6fd48f',
      'state-queued': '#8f9b91',
      'state-running': '#7cc4f5',
      'state-completed': '#42d486',
      'state-failed': '#f07a6c',
      'state-cancelled': '#e0b64a',
      'state-waiting': '#b49bf5',
      'state-pending': '#6b776d',
      'category-ai': '#b9a6dc',
      'category-generation': '#dd9ab4',
      'category-media': '#8fd0b4',
      'category-network': '#8fbfe0',
      'category-document': '#b3bfb4',
      'category-publishing': '#d8ad7e',
      'category-browser': '#a3c0cc',
      'category-utility': '#a2ae9d',
    },
  },
  {
    id: 'linen',
    name: 'Linen',
    description: 'Warm sand and soft linen with a plum signal — calm, and a little luxurious.',
    scheme: 'light',
    tokens: {
      ink: '#eae2d7',
      panel: '#f3ede5',
      'panel-raised': '#e1d8ca',
      line: '#d4c8b7',
      'line-bright': '#b9aa93',
      text: '#221a1d',
      'text-dim': '#554948',
      'text-faint': '#786b64',
      signal: '#9b2c6c',
      'signal-dim': '#f1d2e3',
      'trace-cpu': '#2a649f',
      'trace-gpu': '#9b2c6c',
      'trace-memory': '#3a7c46',
      'state-queued': '#62585a',
      'state-running': '#2a649f',
      'state-completed': '#2f7c54',
      'state-failed': '#c0263c',
      'state-cancelled': '#9a620b',
      'state-waiting': '#7348c0',
      'state-pending': '#887b70',
      'category-ai': '#6e5d96',
      'category-generation': '#9b4f72',
      'category-media': '#3f7d6a',
      'category-network': '#3d6c99',
      'category-document': '#636a78',
      'category-publishing': '#8a5c33',
      'category-browser': '#4f6e8b',
      'category-utility': '#6a6c72',
    },
  },
  {
    id: 'frost',
    name: 'Frost',
    description: 'Blue-white like a winter morning and a clear blue signal. Crisp in a bright room.',
    scheme: 'light',
    tokens: {
      ink: '#e2e9f1',
      panel: '#edf2f8',
      'panel-raised': '#d9e1eb',
      line: '#c8d3df',
      'line-bright': '#aabacb',
      text: '#112030',
      'text-dim': '#44556a',
      'text-faint': '#65778c',
      signal: '#0b6ec4',
      'signal-dim': '#cde2f6',
      'trace-cpu': '#0b6ec4',
      'trace-gpu': '#aa3d84',
      'trace-memory': '#2a7f48',
      'state-queued': '#4f5f73',
      'state-running': '#0b6ec4',
      'state-completed': '#16805a',
      'state-failed': '#c92f45',
      'state-cancelled': '#9e6309',
      'state-waiting': '#6a49cc',
      'state-pending': '#7a8a9d',
      'category-ai': '#6a5fa3',
      'category-generation': '#9c5277',
      'category-media': '#3c8070',
      'category-network': '#3b70a6',
      'category-document': '#5c6e83',
      'category-publishing': '#8a6140',
      'category-browser': '#4c7499',
      'category-utility': '#67717d',
    },
  },
];

/** The lab's own palettes, then the Omarchy desktop's (`omarchy-themes.ts`, generated). */
export const THEMES: readonly Theme[] = [...LAB_THEMES, ...OMARCHY_THEMES];

export function themeById(id: string): Theme | undefined {
  return THEMES.find((theme) => theme.id === id);
}

/**
 * Anything that is not one of the twelve becomes the default — a stored value
 * from a theme that was renamed, a hand-edited `localStorage`, `null` on a
 * browser with site data blocked.
 */
export function resolveThemeId(value: unknown): string {
  return typeof value === 'string' && themeById(value) ? value : DEFAULT_THEME_ID;
}

/**
 * The whole stylesheet, injected once in the root layout.
 *
 * `:root` carries the default so an un-themed first paint is the instrument
 * panel; each `html[data-theme]` block outranks it on specificity, which is
 * what makes switching a single attribute write.
 */
export function themesCss(): string {
  const declarations = (theme: Theme) =>
    [
      ...THEME_TOKENS.map((token) => `  --color-${token}: ${theme.tokens[token]};`),
      `  color-scheme: ${theme.scheme};`,
    ].join('\n');

  const fallback = themeById(DEFAULT_THEME_ID);
  if (!fallback) throw new Error(`DEFAULT_THEME_ID '${DEFAULT_THEME_ID}' is not a theme`);

  return [
    `:root {\n${declarations(fallback)}\n}`,
    ...THEMES.map((theme) => `html[data-theme='${theme.id}'] {\n${declarations(theme)}\n}`),
  ].join('\n\n');
}

/**
 * Applies the stored theme before the first paint.
 *
 * Every other persisted preference in the dashboard is restored in a mount
 * effect, because reading `localStorage` during render makes the server and
 * client markup disagree. A theme cannot wait that long: the effect runs
 * after paint, so the operator would see the dark palette flash on every
 * navigation to a light one. Hence a blocking inline script — and hence
 * `suppressHydrationWarning` on `<html>`, since this writes the attribute
 * React is about to check.
 */
export function themeBootScript(): string {
  const ids = JSON.stringify(THEMES.map((theme) => theme.id));
  return (
    `(function(){var d=document.documentElement;var t=${JSON.stringify(DEFAULT_THEME_ID)};` +
    `try{var s=window.localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});` +
    `if(${ids}.indexOf(s)>-1)t=s;}catch(e){}d.dataset.theme=t;})();`
  );
}

/* ------------------------------------------------------------------------ *
 * Colour maths. Here rather than in the tests because the theme selector
 * renders a preview and the tests assert the palettes, and both need to agree
 * on what "readable" means.
 * ------------------------------------------------------------------------ */

function channels(hex: string): [number, number, number] {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`Not a #rrggbb colour: ${hex}`);
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

/** WCAG 2.1 relative luminance. */
export function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.1 contrast, 1 (identical) to 21 (black on white). */
export function contrastRatio(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * CIE76 colour difference. Contrast alone cannot tell two colours apart —
 * a cyan and a green of the same lightness have a ratio near 1 and are
 * plainly different — and telling one job state from another is exactly that
 * problem.
 */
export function colorDistance(a: string, b: string): number {
  const [l1, a1, b1] = lab(a);
  const [l2, a2, b2] = lab(b);
  return Math.sqrt((l1 - l2) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2);
}

function lab(hex: string): [number, number, number] {
  const [r, g, b] = channels(hex).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];

  // sRGB to CIE XYZ, then XYZ to L*a*b* against the D65 white point.
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;

  const f = (value: number) => (value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
