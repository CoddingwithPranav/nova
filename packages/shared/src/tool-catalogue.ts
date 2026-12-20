import { UI_CONTROLS, controlFor } from './ui-hints.js';

/**
 * The phone's Tools tab (docs/mobile.md, Tools): which tools it offers, how it
 * groups and colours them — derived from the same manifests the Automation
 * palette reads, never a hand-kept list (CLAUDE.md: nodes are derived).
 */

/** What of a manifest these rules read. */
export interface CatalogueTool {
  id: string;
  category: string;
  node: { hidden: boolean };
  trigger?: unknown;
  approval?: boolean;
  social?: unknown;
}

/**
 * Tools that only make sense inside a workflow, named with the reason — the
 * phone runs a tool on its own, so these would do nothing useful or harm.
 */
export const WORKFLOW_ONLY_TOOLS: Readonly<Record<string, string>> = {
  'ideas.next': "Takes an automated topic's next idea — run on its own it would use one up.",
  'series.collect': "Decides whether a series' arc is complete — it reads a run's own parts.",
};

/**
 * Whether the phone offers this tool. No social tool — publishing, stats and
 * deleting posts belong to workflows and their reviews — no trigger, no
 * approval gate, nothing hidden from the palette, and nothing workflow-only.
 */
export function isPhoneTool(tool: CatalogueTool): boolean {
  if (tool.social) return false;
  if (tool.category === 'publishing' || tool.category === 'analytics' || tool.category === 'trigger') return false;
  if (tool.trigger) return false;
  if (tool.approval) return false;
  if (tool.node.hidden) return false;
  return !(tool.id in WORKFLOW_ONLY_TOOLS);
}

/** The category colour token each tool is drawn in — the palette's accents, shared by both apps. */
export type CategoryToken = 'ai' | 'generation' | 'media' | 'network' | 'document' | 'publishing' | 'browser' | 'utility';

const CATEGORY_TOKENS: Record<string, CategoryToken> = {
  ai: 'ai',
  generation: 'generation',
  image: 'generation',
  coding: 'generation',
  media: 'media',
  audio: 'media',
  trigger: 'media',
  network: 'network',
  data: 'network',
  document: 'document',
  product: 'document',
  publishing: 'publishing',
  communication: 'publishing',
  analytics: 'publishing',
  browser: 'browser',
  utility: 'utility',
};

/** The colour token for a category; unknown ones are `utility`. */
export function categoryToken(category: string): CategoryToken {
  return CATEGORY_TOKENS[category] ?? 'utility';
}

/** The phone's sections, in order, each a set of categories. */
export const TOOL_GROUPS = [
  { id: 'create', label: 'Create', categories: ['generation', 'image'] },
  { id: 'write', label: 'Write & think', categories: ['ai', 'product'] },
  { id: 'audio', label: 'Audio', categories: ['audio'] },
  { id: 'media', label: 'Video & media', categories: ['media'] },
  { id: 'web', label: 'Research & web', categories: ['network', 'browser'] },
  { id: 'data', label: 'Data', categories: ['data'] },
  { id: 'documents', label: 'Documents', categories: ['document'] },
  { id: 'code', label: 'Code', categories: ['coding'] },
  { id: 'email', label: 'Email', categories: ['communication'] },
  { id: 'utility', label: 'Utility', categories: ['utility'] },
] as const;
export type ToolGroupId = (typeof TOOL_GROUPS)[number]['id'];

/** Which section a category belongs to; anything unlisted is Utility. */
export function groupOf(category: string): ToolGroupId {
  return TOOL_GROUPS.find((group) => (group.categories as readonly string[]).includes(category))?.id ?? 'utility';
}

/**
 * The form's order: required fields first (they must be filled), then the
 * optional ones behind "More options" — a phone screen is short, and most
 * runs change only what is required.
 */
export function splitFields(schema: { properties?: Record<string, unknown>; required?: readonly string[] } | null | undefined): { main: string[]; more: string[] } {
  const names = Object.keys(schema?.properties ?? {});
  const required = new Set(schema?.required ?? []);
  return { main: names.filter((name) => required.has(name)), more: names.filter((name) => !required.has(name)) };
}

/** Every `x-ui` control a schema uses — for the test that holds the phone to rendering them all. */
export function controlsUsed(schema: { properties?: Record<string, unknown> } | null | undefined): string[] {
  const out = new Set<string>();
  for (const property of Object.values(schema?.properties ?? {})) {
    out.add(controlFor(property));
  }
  return [...out];
}

/**
 * The controls the phone's form renders (`apps/mobile/src/components/tools`).
 * Listed, not derived: a control added to `UI_CONTROLS` fails the catalogue
 * test until the phone handles it, rather than rendering as a text box.
 */
export const PHONE_CONTROLS: readonly string[] = [
  'text',
  'textarea',
  'number',
  'duration',
  'checkbox',
  'select',
  'searchable-select',
  'multi-select',
  'credential',
  'file',
  'file-list',
  'url',
  'datetime',
  'timezone',
  'code',
  'json',
];

/** Controls in `UI_CONTROLS` the phone does not render yet — empty is the goal. */
export function unsupportedControls(): string[] {
  return UI_CONTROLS.filter((control) => !PHONE_CONTROLS.includes(control));
}
