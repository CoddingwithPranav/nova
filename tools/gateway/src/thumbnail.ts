import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { gatewayCredentialField, sourceImageField, unprobedHealth } from './common.js';
import { generate, imageOutputSchema } from './image.js';

/**
 * A YouTube thumbnail, designed by ChatGPT's image model (operator, 2026-10-03:
 * "the thumbnails are really bad design — use ChatGPT image gen to make them
 * catchy and clickable").
 *
 * What it replaced was the video's own still with its title typed on a dark
 * plate by code — legible, and nothing anyone clicks. ChatGPT's image model
 * sets type well, so the words are drawn into the design here; the brief
 * below is what a clickable thumbnail is made of: one face with one strong
 * emotion, one curiosity hook, two to five huge words, bold saturated
 * contrast, readable at the size of a phone's search result. The video's own
 * frame goes in as the reference, so the face on the thumbnail is the one in
 * the video. `thumbnail.build` then only crops it to exactly 1280×720.
 */

const inputSchema = z.object({
  text: z.string().trim().min(1).max(60).describe('The words on the thumbnail, exactly — two to five, the hook (often the title or a punchier cut of it).'),
  subject: ui(z.string().trim().min(5).max(1500).describe('What the video is about — the title and its logline or premise.'), { control: 'textarea' }),
  image: sourceImageField("The video's own frame or cast sheet — the thumbnail keeps its character and look.").optional(),
  style: ui(z.string().trim().max(600).optional().describe('Optional: the look to keep (the video\'s art style).'), { control: 'textarea' }),
  aspect: z.enum(['16:9', '9:16']).default('16:9').describe('16:9 for a video, 9:16 for a Short cover.'),
  credentialId: gatewayCredentialField,
});

/** The design brief: what a thumbnail people click is made of. */
export function thumbnailPrompt(input: { text: string; subject: string; style?: string | undefined; aspect: '16:9' | '9:16'; hasReference: boolean }): string {
  const frame = input.aspect === '16:9' ? 'a wide 16:9 landscape YouTube thumbnail (1280×720)' : 'a tall 9:16 YouTube Shorts cover (1080×1920)';
  return [
    `Design ${frame} for this video: ${input.subject}`,
    input.hasReference
      ? 'Use the attached picture as the reference: keep its main character exactly as they look there (face, fur or skin, clothes, colours) and its art style, but compose a NEW, bolder picture — do not just copy the frame.'
      : '',
    input.style ? `Art style: ${input.style}` : '',
    // The operator, 2026-10-04: "attractive, with an interactive visual — not just a random caption on an image".
    'Make a picture that TELLS THE STORY at a glance — a scene caught at its most dramatic instant, not a frame with words pasted on it:',
    '- ACTION: the main character mid-movement, reacting to something big — leaning in, reaching, recoiling, running — with an exaggerated, readable emotion (shock, delight, suspicion) and eyes toward the viewer or the hook.',
    '- A VISUAL HOOK the eye jumps to: the key object, threat or mystery of the story, large and glowing or spotlit, placed so the character\'s gaze or gesture leads to it — the viewer must want to know what happens next.',
    '- DEPTH like a movie poster: something sharp in the foreground, the character in the middle, a simple blurred background; a low or dynamic camera angle; dramatic rim light, light rays, sparks or motion streaks that make it feel alive.',
    `- Words are an accent, not the picture: "${input.text}" in bold, playful 3D display type with a thick outline, on one or two lines in a free corner, never over a face — spelled exactly, letter for letter. No other text, letters or numbers anywhere.`,
    '- Bright, saturated, high-contrast colour, warm against cool; readable at the size of a phone search result — nothing small, no clutter, no thin lines.',
    '- No logos, watermark, play button, YouTube interface or borders.',
  ]
    .filter(Boolean)
    .join('\n');
}

async function design(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const prompt = thumbnailPrompt({ ...input, hasReference: Boolean(input.image) });
  return generate({ provider: 'chatgpt', prompt, ...(input.image ? { image: input.image } : {}), ...(input.credentialId ? { credentialId: input.credentialId } : {}) }, ctx, { chatgptOnly: true });
}

export const thumbnailDesignTool = defineTool({
  id: 'apiwrapper.thumbnail',
  name: 'Design a YouTube thumbnail',
  description:
    "Designs a catchy, clickable YouTube thumbnail with ChatGPT's image model — one expressive face, one curiosity hook, two to five huge words — keeping the video's own character from its frame. Crop it to size with Thumbnail.",
  version: '1.0.0',
  category: 'generation',
  inputSchema,
  outputSchema: imageOutputSchema,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: false,
  resources: { pool: 'api-wrapper', lane: 'chatgpt' },
  healthCheck: unprobedHealth,
  node: { icon: 'ImagePlay', brand: 'chatgpt' },
  execute: design,
});
