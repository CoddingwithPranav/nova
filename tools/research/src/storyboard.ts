import { z } from 'zod';
import { defineTool, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { CAMERA_PRESETS, IDEAS_STORYBOARD_TOOL_ID, storyboardShotSchema, toolResult, type Storyboard, type StoryboardShot } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonBy } from '@homelab/antigravity';

/**
 * Breaks one idea into shots before anything is generated (docs/ideas-studio.md)
 * — Higgsfield's storyboard step, done as a question to Antigravity. What comes
 * back is a plan the operator edits on the Ideas page and opens in the editor,
 * where each shot is a placeholder with its own Generate button. Nothing here
 * spends generation quota.
 */

const ASPECTS = ['9:16', '16:9', '1:1', '4:5'] as const;

const inputSchema = z.object({
  title: z.string().trim().min(3).max(200).describe('The idea, in a line.'),
  hook: ui(z.string().max(1000).optional().describe('The first two seconds — what stops the scroll.'), { control: 'textarea' }),
  story: ui(z.string().max(4000).optional().describe('What happens, beginning to end.'), { control: 'textarea' }),
  shots: z.number().int().min(2).max(12).default(5).describe('How many shots to plan.'),
  totalSeconds: z.number().int().min(5).max(180).default(30).describe('Roughly how long the finished video runs.'),
  aspect: ui(z.enum(ASPECTS).default('9:16').describe('The frame shape'), { control: 'select' }),
  style: ui(z.string().max(1000).optional().describe('A look every shot shares — lighting, palette, lens. Never a studio or artist name.'), { control: 'textarea' }),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  shots: z.array(storyboardShotSchema),
  style: z.string(),
  aspect: z.enum(ASPECTS),
  model: z.string().nullable(),
});

export const storyboardSystem = [
  'You are a short-form video director planning shots for an AI video generator.',
  'Each shot is generated on its own, so every prompt must stand alone: name the subject, the setting, the action and the light in plain film language.',
  'Never name a film studio, an animation house, an artist, a brand or a real person; never describe a child. Keep characters plainly adult.',
  'Answer with one JSON object and nothing else.',
].join(' ');

export function storyboardPrompt(input: z.infer<typeof inputSchema>): string {
  const cameras = CAMERA_PRESETS.map((p) => p.id).join(', ');
  return [
    `Plan ${input.shots} shots for a ${input.aspect} video of about ${input.totalSeconds} seconds.`,
    `Idea: ${input.title}`,
    input.hook ? `Hook: ${input.hook}` : '',
    input.story ? `Story: ${input.story}` : '',
    input.style ? `Look shared by every shot: ${input.style}` : 'Choose one consistent look for every shot and state it as "style".',
    'The first shot is the hook. The last shot pays off and, if it can, loops back to the first.',
    `Answer as {"style": string, "shots": [{"prompt": string, "camera": one of [${cameras}] or "", "durationSeconds": number 2-10, "caption": short on-screen words or "", "voice": one voiceover line or ""}]}.`,
  ]
    .filter(Boolean)
    .join('\n');
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The plan out of a model's reply, tolerating the usual drift: missing fields, a camera that is not a preset. */
export function parseStoryboard(reply: string, fallbackStyle = ''): Pick<Storyboard, 'shots' | 'style'> | null {
  const candidate = extractJsonBy(reply, ['shots', 'style']);
  const raw = Array.isArray(candidate?.['shots']) ? (candidate!['shots'] as unknown[]) : [];
  const cameras = new Set(CAMERA_PRESETS.map((p) => p.id));
  const shots: StoryboardShot[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const shot = entry as Record<string, unknown>;
    const prompt = text(shot['prompt'] ?? shot['description']);
    if (!prompt) continue;
    const seconds = Number(shot['durationSeconds'] ?? shot['duration']);
    const camera = text(shot['camera']);
    shots.push({
      prompt: prompt.slice(0, 2000),
      camera: cameras.has(camera) ? camera : '',
      durationSeconds: Number.isFinite(seconds) ? Math.min(20, Math.max(1, seconds)) : 6,
      caption: text(shot['caption']).slice(0, 300),
      voice: text(shot['voice'] ?? shot['voiceover']).slice(0, 600),
    });
  }
  if (shots.length === 0) return null;
  return { shots: shots.slice(0, 16), style: (text(candidate?.['style']) || fallbackStyle).slice(0, 1000) };
}

async function plan(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Planning the shots');
  const answer = await askAntigravity(ctx, {
    system: storyboardSystem,
    prompt: storyboardPrompt(input),
    model: input.model,
    credentialId: input.credentialId,
    onProgress: (percent, message) => ctx.reportProgress(10 + Math.round(percent * 0.8), message),
  });
  const parsed = parseStoryboard(answer.text, input.style ?? '');
  if (!parsed || parsed.shots.length < 2) {
    throw new ToolTransientError(`The model did not answer with a shot list. It said: ${answer.text.slice(0, 200)}`, undefined, {
      remediation: 'A retry usually resolves this.',
    });
  }
  await ctx.reportProgress(100, `${parsed.shots.length} shots`);
  return toolResult(
    { ...parsed, aspect: input.aspect, model: answer.effectiveModel ?? null },
    { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel }, metrics: { shots: parsed.shots.length } },
  );
}

export const storyboardTool = defineTool({
  id: IDEAS_STORYBOARD_TOOL_ID,
  name: 'Storyboard',
  version: '1.0.0',
  description: 'Breaks an idea into a shot list — a prompt, a camera move, a length, a caption and a voice line per shot — ready to open in the editor. Generates nothing.',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 3, backoffMs: 15_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'LayoutPanelTop', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => plan(input, ctx),
});
