import { z } from 'zod';
import { artifactIdOf, ToolPermanentError, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { askAntigravity, antigravityCredentialField, jsonNumber, jsonStrings, jsonText, type AskAntigravityResult } from '@homelab/antigravity';
import {
  PRODUCT_BLOCK_TYPES,
  productFormatSchema,
  type ProductBlock,
  type ProductDocument,
  type ProductFormat,
  type ProductOutline,
  type ProductProblem,
  type ProductSection,
} from '@homelab/shared';

/**
 * What every product node shares: how it asks, how it stores, and how it reads
 * whatever the node before it handed over.
 *
 * Readers are lenient on purpose — a binding can carry the whole upstream
 * output (`{outline: {...}}`), the object itself, or a JSON string of either,
 * and an operator typing into the run form types prose. Each `…From` accepts
 * all of those rather than making the graph say it exactly one way.
 */

export const writerFields = {
  language: z.string().max(40).default('English').describe('The language the product is written in.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default. Model ids are not a stable contract.'), {
    control: 'searchable-select',
    optionsSource: 'antigravity-models',
  }),
  credentialId: antigravityCredentialField,
};

export const fileOutputSchema = z.object({
  type: z.literal('file'),
  artifactId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
});
export type FileOutput = z.infer<typeof fileOutputSchema>;

/** Antigravity, with the node's progress band and the raw reply logged. */
export async function write(
  ctx: ToolContext,
  request: {
    system: string;
    prompt: string;
    model?: string | undefined;
    credentialId?: string | undefined;
    webSearch?: boolean;
    images?: { type: 'image_url'; image_url: { url: string } }[];
    band: [number, number];
  },
): Promise<AskAntigravityResult> {
  const [from, to] = request.band;
  const answer = await askAntigravity(ctx, {
    system: request.system,
    prompt: request.prompt,
    model: request.model,
    webSearch: request.webSearch ?? false,
    credentialId: request.credentialId,
    ...(request.images?.length ? { images: request.images } : {}),
    onProgress: (percent, message) => ctx.reportProgress(from + Math.round((percent * (to - from)) / 100), message),
  });
  ctx.logger.debug(`Antigravity's raw reply: ${answer.text.slice(0, 20_000)}`);
  return answer;
}

/** A thin or malformed reply: transient, because the next one is routinely whole. */
export function unreadable(what: string, reply: string): ToolTransientError {
  return new ToolTransientError(`The model did not answer with ${what}. It said: ${reply.replace(/\s+/g, ' ').slice(0, 200)}`, undefined, {
    remediation: 'A retry usually resolves this. If it keeps happening, make the input more concrete or pick a more capable model on the node.',
  });
}

export const JSON_ONLY = 'Reply with ONLY a JSON object — no prose before or after it and no markdown fence.';

// ---- Storing ---------------------------------------------------------------

export async function saveFile(
  ctx: ToolContext,
  content: Buffer | string,
  file: { filename: string; mimeType: string; kind: 'TEXT' | 'JSON' | 'IMAGE' | 'OTHER'; metadata?: Record<string, unknown> },
): Promise<FileOutput> {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const stored = await ctx.saveArtifact(bytes, {
    filename: file.filename,
    kind: file.kind,
    mimeType: file.mimeType,
    ...(file.metadata ? { metadata: file.metadata } : {}),
  });
  return { type: 'file', artifactId: stored.id, filename: stored.filename, mimeType: file.mimeType, size: stored.bytes };
}

export async function readArtifactText(ctx: ToolContext, reference: unknown, field: string): Promise<{ text: string; filename: string; mimeType: string }> {
  const id = artifactIdOf(reference);
  if (!id) throw new ToolPermanentError(`"${field}" is not a file`, undefined, { remediation: `Pick a file for "${field}", or bind it to an upstream node's file output.` });
  const artifact = await ctx.readArtifact(id);
  const chunks: Buffer[] = [];
  for await (const chunk of artifact.stream) chunks.push(chunk as Buffer);
  return { text: Buffer.concat(chunks).toString('utf8'), filename: artifact.filename, mimeType: artifact.mimeType };
}

export async function readArtifactBytes(ctx: ToolContext, id: string): Promise<{ bytes: Buffer; filename: string; mimeType: string }> {
  const artifact = await ctx.readArtifact(id);
  const chunks: Buffer[] = [];
  for await (const chunk of artifact.stream) chunks.push(chunk as Buffer);
  return { bytes: Buffer.concat(chunks), filename: artifact.filename, mimeType: artifact.mimeType };
}

/** A file name from a title: lowercase, dashed, never empty. */
export function slugOf(title: string, fallback = 'product'): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || fallback;
}

// ---- Reading what the node before handed over ------------------------------

function unwrap(value: unknown, key: string): unknown {
  let raw = value;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        raw = JSON.parse(trimmed);
      } catch {
        return value;
      }
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && key in raw) return (raw as Record<string, unknown>)[key];
  return raw;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** A problem from a problem object, `{problem}`, `{top}`, `{problems: [...]}` (the first), or prose. */
export function problemFrom(value: unknown): ProductProblem | null {
  let raw = unwrap(value, 'top');
  if (record(raw) && Array.isArray(record(raw)!['problems'])) raw = (record(raw)!['problems'] as unknown[])[0];
  if (Array.isArray(raw)) raw = raw[0];
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    return {
      title: text.split(/[.\n]/)[0]!.slice(0, 120),
      problem: text.slice(0, 2000),
      who: '',
      evidence: [],
      sources: [],
      currentSolutions: '',
      severity: 3,
      willingnessToPay: 3,
      productAngles: [],
      score: 50,
    };
  }
  const object = record(raw);
  if (!object) return null;
  return normaliseProblem(object);
}

export function normaliseProblem(object: Record<string, unknown>): ProductProblem | null {
  const problem = jsonText(object['problem'] ?? object['description'], 2000);
  const title = jsonText(object['title'], 160) || problem.split(/[.\n]/)[0]!.slice(0, 120);
  if (!title && !problem) return null;
  const severity = jsonNumber(object['severity'], 1, 5, 3);
  const willingnessToPay = jsonNumber(object['willingnessToPay'] ?? object['willingness'], 1, 5, 3);
  const evidence = jsonStrings(object['evidence'], 6, 500);
  const sources = jsonStrings(object['sources'], 8, 500).filter((source) => /^https?:\/\//i.test(source));
  return {
    title,
    problem: problem || title,
    who: jsonText(object['who'] ?? object['audience'], 400),
    evidence,
    sources,
    currentSolutions: jsonText(object['currentSolutions'] ?? object['alternatives'], 800),
    severity,
    willingnessToPay,
    productAngles: jsonStrings(object['productAngles'] ?? object['angles'], 6, 300),
    score: problemScore(severity, willingnessToPay, evidence.length + sources.length),
  };
}

/** Pain and payment weigh most; evidence breaks ties, and a problem nobody wrote about is worth less. */
export function problemScore(severity: number, willingnessToPay: number, evidenceCount: number): number {
  const pain = (severity - 1) / 4;
  const pay = (willingnessToPay - 1) / 4;
  const proof = Math.min(1, evidenceCount / 4);
  return Math.round(100 * (0.4 * pain + 0.4 * pay + 0.2 * proof));
}

export function outlineFrom(value: unknown): ProductOutline | null {
  const object = record(unwrap(value, 'outline'));
  return object ? normaliseOutline(object, null) : null;
}

export function normaliseOutline(object: Record<string, unknown>, fallbackFormat: ProductFormat | null): ProductOutline | null {
  const title = jsonText(object['title'], 160);
  const rawSections = Array.isArray(object['sections']) ? object['sections'] : [];
  const sections = rawSections
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({
      heading: jsonText(entry['heading'] ?? entry['title'], 160),
      goal: jsonText(entry['goal'] ?? entry['outcome'], 600),
      points: jsonStrings(entry['points'] ?? entry['topics'], 12, 300),
    }))
    .filter((section) => section.heading !== '')
    .slice(0, 20);
  if (!title || sections.length === 0) return null;
  const format = productFormatSchema.safeParse(object['format']);
  return {
    title,
    subtitle: jsonText(object['subtitle'], 240),
    format: format.success ? format.data : (fallbackFormat ?? 'workbook'),
    audience: jsonText(object['audience'], 600),
    promise: jsonText(object['promise'], 600),
    transformation: jsonText(object['transformation'], 600),
    sections,
    bonuses: jsonStrings(object['bonuses'], 6, 300),
    priceUsd: Math.round(jsonNumber(object['priceUsd'] ?? object['price'], 0, 500, 9) * 100) / 100,
    priceReason: jsonText(object['priceReason'], 600),
    language: jsonText(object['language'], 40) || 'English',
  };
}

export function documentFrom(value: unknown): ProductDocument | null {
  const object = record(unwrap(value, 'document'));
  if (!object) return null;
  const sections = (Array.isArray(object['sections']) ? object['sections'] : [])
    .map((entry) => (record(entry) ? normaliseSection(record(entry)!) : null))
    .filter((entry): entry is ProductSection => entry !== null);
  const title = jsonText(object['title'], 160);
  if (!title || sections.length === 0) return null;
  const format = productFormatSchema.safeParse(object['format']);
  return {
    title,
    subtitle: jsonText(object['subtitle'], 240),
    author: jsonText(object['author'], 120),
    format: format.success ? format.data : 'workbook',
    language: jsonText(object['language'], 40) || 'English',
    introduction: jsonText(object['introduction'], 6000),
    sections,
    closing: jsonText(object['closing'], 4000),
  };
}

export function normaliseSection(object: Record<string, unknown>): ProductSection | null {
  const heading = jsonText(object['heading'] ?? object['title'], 160);
  const blocks = (Array.isArray(object['blocks']) ? object['blocks'] : [])
    .map((entry) => (record(entry) ? normaliseBlock(record(entry)!) : null))
    .filter((entry): entry is ProductBlock => entry !== null)
    .slice(0, 60);
  if (!heading || blocks.length === 0) return null;
  return { heading, intro: jsonText(object['intro'], 3000), blocks };
}

const BLOCK_TYPES = new Set<string>(PRODUCT_BLOCK_TYPES);
const BLOCK_ALIASES: Record<string, ProductBlock['type']> = {
  paragraph: 'text',
  bullets: 'list',
  bullet: 'list',
  steps: 'list',
  checkbox: 'checklist',
  worksheet: 'exercise',
  prompt: 'exercise',
  question: 'exercise',
  tip: 'callout',
  note: 'callout',
  journal: 'notes',
  log: 'tracker',
};

/** One block, forgiving of aliases and of fields in the wrong shape; null when it would draw nothing. */
export function normaliseBlock(object: Record<string, unknown>): ProductBlock | null {
  const rawType = jsonText(object['type'], 30).toLowerCase();
  const type = (BLOCK_TYPES.has(rawType) ? rawType : BLOCK_ALIASES[rawType]) as ProductBlock['type'] | undefined;
  if (!type) return null;
  const title = jsonText(object['title'], 200) || undefined;
  const text = jsonText(object['text'] ?? object['prompt'] ?? object['content'], 6000) || undefined;
  const items = jsonStrings(object['items'], 40, 500);
  const columns = jsonStrings(object['columns'], 8, 60);
  const rows = (Array.isArray(object['rows']) ? object['rows'] : [])
    .map((row) => (Array.isArray(row) ? row.map((cell) => jsonText(cell, 300)) : null))
    .filter((row): row is string[] => row !== null)
    .slice(0, 40);
  const lines = Math.round(jsonNumber(object['lines'], 0, 40, type === 'exercise' ? 4 : type === 'notes' ? 8 : type === 'tracker' ? 10 : 0));
  const block: ProductBlock = { type, ...(title ? { title } : {}) };
  switch (type) {
    case 'text':
    case 'callout':
    case 'quote':
      return text ? { ...block, text } : null;
    case 'list':
    case 'checklist':
      return items.length > 0 ? { ...block, items } : null;
    case 'exercise':
      return text ? { ...block, text, lines } : null;
    case 'table':
      return columns.length > 0 && rows.length > 0 ? { ...block, columns, rows } : null;
    case 'tracker':
      return columns.length > 0 ? { ...block, columns, lines: Math.max(1, lines) } : null;
    case 'notes':
      return { ...block, lines: Math.max(1, lines) };
    case 'pagebreak':
      return block;
  }
}

/** The document as compact text, for a prompt — what a reviewer would read. */
export function documentAsText(document: ProductDocument, maxChars = 60_000): string {
  const lines: string[] = [`# ${document.title}`, document.subtitle, '', document.introduction];
  document.sections.forEach((section, index) => {
    lines.push('', `## ${index + 1}. ${section.heading}`, section.intro);
    for (const block of section.blocks) {
      const head = block.title ? `[${block.type}: ${block.title}]` : `[${block.type}]`;
      if (block.text) lines.push(`${head} ${block.text}`);
      else if (block.items) lines.push(head, ...block.items.map((item) => `- ${item}`));
      else if (block.columns) lines.push(`${head} columns: ${block.columns.join(' | ')}${block.rows ? `; ${block.rows.length} rows` : `; ${block.lines ?? 0} blank rows`}`);
      else lines.push(head);
    }
  });
  lines.push('', '## Closing', document.closing);
  const text = lines.join('\n');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…(truncated)`;
}

/** Counts a buyer notices: how much there is to *do*, not only to read. */
export function documentStats(document: ProductDocument): Record<string, number> {
  let words = document.introduction.split(/\s+/).length + document.closing.split(/\s+/).length;
  let exercises = 0;
  let checklists = 0;
  let trackers = 0;
  let tables = 0;
  for (const section of document.sections) {
    words += section.intro.split(/\s+/).length;
    for (const block of section.blocks) {
      if (block.text) words += block.text.split(/\s+/).length;
      if (block.items) words += block.items.join(' ').split(/\s+/).length;
      if (block.type === 'exercise') exercises += 1;
      if (block.type === 'checklist') checklists += 1;
      if (block.type === 'tracker') trackers += 1;
      if (block.type === 'table') tables += 1;
    }
  }
  return { sections: document.sections.length, words, exercises, checklists, trackers, tables };
}

// ---- Memory ----------------------------------------------------------------

/** Where lessons from every quality check and improvement live — read by the writers, so the next product starts better. */
export const LESSONS_SCOPE = 'product:lessons';

export function problemsScope(niche: string): string {
  return `product:problems:${slugOf(niche, 'general')}`;
}

export async function recentLessons(ctx: ToolContext, limit = 12): Promise<string[]> {
  const entries = await ctx.memory.recent(LESSONS_SCOPE, limit).catch(() => []);
  const lessons: string[] = [];
  for (const entry of entries) {
    for (const lesson of jsonStrings(entry.value['lessons'], 10, 300)) if (!lessons.includes(lesson)) lessons.push(lesson);
  }
  return lessons.slice(-20);
}

export function lessonsLine(lessons: string[]): string | null {
  return lessons.length > 0
    ? `Lessons from checking earlier products — apply every one:\n${lessons.map((lesson) => `- ${lesson}`).join('\n')}`
    : null;
}
