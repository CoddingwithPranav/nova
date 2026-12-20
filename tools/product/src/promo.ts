import { z } from 'zod';
import { artifactIdOf, defineTool, fileReference, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { KIT_PLATFORM_LABELS, toolResult, uploadKitSchema, type UploadKit } from '@homelab/shared';
import { screenshotHtml } from '@homelab/browser';
import { extractJsonBy, jsonStrings, jsonText } from '@homelab/antigravity';
import { fileOutputSchema, JSON_ONLY, outlineFrom, readArtifactBytes, saveFile, slugOf, unreadable, write, writerFields, type FileOutput } from './common.js';
import { escapeHtml, FONT_PAIRS, FONTS, paletteOf, PRINT_THEMES, type FontPair, type PrintTheme } from './print.js';

/**
 * Thumbnail / Post Generator: the pictures and the words that sell a product.
 *
 * The *copy* is the model's — a headline per format, a caption per platform.
 * The *pictures* are drawn here as HTML and photographed by Chromium at each
 * platform's exact size, because an image model still misspells the title it
 * was asked to print, and a thumbnail whose headline is wrong is worse than
 * none. An image from the generators (`image.generate`, `apiwrapper.image`)
 * or the product's cover can sit behind the text. The result is also an
 * upload kit — per platform, the picture, title, caption, hashtags and
 * settings — for the approval card, since posting is done by hand.
 */

export const PROMO_FORMATS = {
  thumbnail: { width: 1280, height: 720, label: 'YouTube thumbnail 16:9' },
  square: { width: 1080, height: 1080, label: 'Square post 1:1' },
  portrait: { width: 1080, height: 1350, label: 'Portrait post 4:5' },
  story: { width: 1080, height: 1920, label: 'Story / Reel cover 9:16' },
  pin: { width: 1000, height: 1500, label: 'Pinterest pin 2:3' },
} as const;
export type PromoFormat = keyof typeof PROMO_FORMATS;
const FORMAT_KEYS = Object.keys(PROMO_FORMATS) as PromoFormat[];

export const PROMO_PLATFORMS = ['youtube', 'instagram', 'tiktok', 'facebook', 'pinterest', 'x', 'linkedin', 'threads'] as const;
type PromoPlatform = (typeof PROMO_PLATFORMS)[number];

/** Which picture each platform gets, best first; the first one rendered wins. */
const PLATFORM_FORMATS: Record<PromoPlatform, PromoFormat[]> = {
  youtube: ['thumbnail'],
  instagram: ['portrait', 'square'],
  tiktok: ['story', 'portrait'],
  facebook: ['square', 'portrait', 'thumbnail'],
  pinterest: ['pin', 'portrait'],
  x: ['thumbnail', 'square'],
  linkedin: ['square', 'thumbnail'],
  threads: ['portrait', 'square'],
};

const PLATFORM_SETTINGS: Partial<Record<PromoPlatform, Record<string, string>>> = {
  youtube: { Privacy: 'Public', 'Made for kids': 'No', 'Altered or synthetic content': 'Yes, if any AI visuals are realistic' },
  instagram: { 'Share to Facebook': 'Optional', 'AI label': 'On, if images were AI-made' },
  tiktok: { 'Who can view': 'Everyone', 'AI-generated content': 'On, if any visuals are AI-made' },
  pinterest: { Board: 'Your product board', Link: 'Your product page' },
};

const inputSchema = z.object({
  outline: ui(z.unknown().optional().describe('The product outline — its title and promise are what the pictures sell.'), { control: 'json' }),
  listing: ui(z.unknown().optional().describe('The Packaging node\'s listing, for price and benefits (optional).'), { control: 'json' }),
  title: z.string().max(200).default('').describe('The product name, if no outline is bound.'),
  background: fileReference({ kinds: ['IMAGE'], describe: 'A picture behind the text — the product cover, a mockup, or an image node\'s output (optional).' }).optional(),
  formats: ui(z.array(z.enum(FORMAT_KEYS as [PromoFormat, ...PromoFormat[]])).min(1).default(['thumbnail', 'portrait', 'story', 'pin']).describe('Which pictures to make.'), {
    control: 'multi-select',
    options: FORMAT_KEYS.map((value) => ({ value, label: PROMO_FORMATS[value].label })),
  }),
  platforms: ui(z.array(z.enum(PROMO_PLATFORMS)).min(1).default(['youtube', 'instagram', 'tiktok', 'pinterest']).describe('Where you will post — each gets its own caption.'), {
    control: 'multi-select',
    options: PROMO_PLATFORMS.map((value) => ({ value, label: KIT_PLATFORM_LABELS[value] })),
  }),
  theme: ui(z.enum(PRINT_THEMES).default('bold').describe('Colours.'), { control: 'select' }),
  fonts: ui(z.enum(FONT_PAIRS).default('friendly').describe('Fonts.'), { control: 'select' }),
  accent: ui(z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('Your brand colour (#RRGGBB).'), { control: 'text', placeholder: '#e0245e' }),
  link: z.string().max(500).default('').describe('Where to buy it — added to captions and the kit (optional).'),
  ...writerFields,
});

const designSchema = z.object({ format: z.string(), headline: z.string(), subline: z.string(), badge: z.string(), cta: z.string() });

const outputSchema = z.object({
  images: z.array(fileOutputSchema),
  /** The main picture — the first format made — for a node that takes one image. */
  image: fileOutputSchema,
  designs: z.array(designSchema),
  kit: uploadKitSchema,
});

type Design = z.infer<typeof designSchema>;

/** One post picture. Pure — the screenshot is the only side effect, and it is outside. */
export function renderPromoCard(design: Design, size: { width: number; height: number }, look: { theme: PrintTheme; fonts: FontPair; accent?: string | undefined; background?: string | undefined }): string {
  const palette = paletteOf(look.theme, look.accent);
  const fonts = FONTS[look.fonts];
  const short = Math.min(size.width, size.height);
  const tall = size.height > size.width * 1.1;
  const headline = Math.round(short * (design.headline.length > 40 ? 0.085 : 0.11));
  const background = look.background
    ? `background-image:linear-gradient(${tall ? '180deg' : '90deg'},rgba(0,0,0,.72) 0%,rgba(0,0,0,.35) 55%,rgba(0,0,0,.05) 100%),url('${escapeHtml(look.background)}');background-size:cover;background-position:center;`
    : `background:radial-gradient(circle at 85% 15%,${palette.soft} 0 22%,transparent 23%),linear-gradient(135deg,${palette.paper} 0%,${palette.soft} 100%);`;
  const ink = look.background ? '#ffffff' : palette.ink;
  const sub = look.background ? 'rgba(255,255,255,.88)' : palette.muted;
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${fonts.google}&display=block"><style>
*{box-sizing:border-box;margin:0}
html,body{width:${size.width}px;height:${size.height}px;overflow:hidden}
body{${background}font-family:${fonts.body};color:${ink};display:flex;flex-direction:column;justify-content:${tall ? 'center' : 'center'};padding:${Math.round(short * 0.08)}px;gap:${Math.round(short * 0.035)}px}
.badge{align-self:flex-start;background:${palette.accent};color:#fff;font-weight:800;font-size:${Math.round(short * 0.032)}px;letter-spacing:.08em;text-transform:uppercase;padding:${Math.round(short * 0.012)}px ${Math.round(short * 0.025)}px;border-radius:999px}
h1{font-family:${fonts.heading};font-weight:800;font-size:${headline}px;line-height:1.02;max-width:${tall ? '100%' : '72%'};text-wrap:balance}
h1 em{font-style:normal;color:${palette.accent}}
p{font-size:${Math.round(short * 0.042)}px;line-height:1.25;color:${sub};max-width:${tall ? '100%' : '65%'}}
.cta{align-self:flex-start;margin-top:${Math.round(short * 0.02)}px;border:${Math.max(3, Math.round(short * 0.005))}px solid ${palette.accent};color:${look.background ? '#fff' : palette.accent};font-weight:800;font-size:${Math.round(short * 0.036)}px;padding:${Math.round(short * 0.014)}px ${Math.round(short * 0.03)}px;border-radius:${Math.round(short * 0.02)}px}
</style></head><body>${design.badge ? `<div class="badge">${escapeHtml(design.badge)}</div>` : ''}<h1>${emphasise(design.headline)}</h1>${design.subline ? `<p>${escapeHtml(design.subline)}</p>` : ''}${design.cta ? `<div class="cta">${escapeHtml(design.cta)}</div>` : ''}</body></html>`;
}

/** `*word*` in a headline is drawn in the accent colour. */
function emphasise(headline: string): string {
  return escapeHtml(headline).replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

export function parsePromo(reply: string, formats: PromoFormat[], platforms: PromoPlatform[]): { designs: Design[]; posts: Map<PromoPlatform, { title: string; caption: string; description: string; hashtags: string[]; tags: string[] }> } | null {
  const json = extractJsonBy(reply, ['designs', 'posts']);
  if (!json) return null;
  const list = (value: unknown) => (Array.isArray(value) ? value : []).map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null)).filter((entry): entry is Record<string, unknown> => entry !== null);
  const designs: Design[] = [];
  for (const format of formats) {
    const entry = list(json['designs']).find((candidate) => jsonText(candidate['format'], 20).toLowerCase() === format) ?? list(json['designs'])[0];
    if (!entry) continue;
    const headline = jsonText(entry['headline'], 90);
    if (!headline) continue;
    designs.push({ format, headline, subline: jsonText(entry['subline'], 140), badge: jsonText(entry['badge'], 24), cta: jsonText(entry['cta'], 30) });
  }
  const posts = new Map<PromoPlatform, { title: string; caption: string; description: string; hashtags: string[]; tags: string[] }>();
  for (const entry of list(json['posts'])) {
    const platform = jsonText(entry['platform'], 20).toLowerCase() as PromoPlatform;
    if (!platforms.includes(platform) || posts.has(platform)) continue;
    posts.set(platform, {
      title: jsonText(entry['title'], 150),
      caption: jsonText(entry['caption'], 2200),
      description: jsonText(entry['description'], 5000),
      hashtags: jsonStrings(entry['hashtags'], 30, 60).map((tag) => (tag.startsWith('#') ? tag : `#${tag.replace(/\s+/g, '')}`)),
      tags: jsonStrings(entry['tags'], 30, 60),
    });
  }
  return designs.length > 0 && posts.size > 0 ? { designs, posts } : null;
}

async function promo(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const outline = outlineFrom(input.outline);
  const listing = input.listing && typeof input.listing === 'object' ? ((input.listing as Record<string, unknown>)['listing'] ?? input.listing) : null;
  const title = outline?.title || input.title.trim() || jsonText((listing as Record<string, unknown> | null)?.['title'], 200);
  if (!title) throw new ToolPermanentError('There is no product to promote', undefined, { remediation: 'Bind "outline" to the Outline Generator, or type the product\'s title.' });

  await ctx.reportProgress(5, 'Writing the headlines and captions');
  const prompt = [
    `Promote the digital product "${title}".`,
    outline ? `Promise: ${outline.promise}\nFor: ${outline.audience}\nTransformation: ${outline.transformation}\nPrice: $${outline.priceUsd}` : null,
    listing ? `Its listing: ${JSON.stringify(listing).slice(0, 4000)}` : null,
    input.link ? `Where to buy: ${input.link}` : null,
    `Write in ${input.language}.`,
    '',
    `Pictures to design, one each: ${input.formats.map((format) => `${format} (${PROMO_FORMATS[format].label})`).join(', ')}. A headline is at most 7 words, readable at a glance on a phone; wrap one or two key words in *asterisks* to colour them.`,
    `Posts to write, one each: ${input.platforms.join(', ')} — follow each platform's style and limits (YouTube: title under 70 characters and a description with the link; Instagram and TikTok: a hook first line, short caption, 5–10 hashtags; Pinterest: keyword-rich title and description; X: under 280 characters; LinkedIn: professional).`,
    '',
    JSON_ONLY,
    '{"designs": [{"format": string, "headline": string, "subline": one short line, "badge": two or three words like "NEW" or "PRINTABLE" or empty, "cta": two to four words}], "posts": [{"platform": string, "title": string or empty, "caption": string, "description": string or empty, "hashtags": [strings], "tags": [search tags, YouTube only]}]}',
  ]
    .filter((line) => line !== null)
    .join('\n');
  const answer = await write(ctx, { system: 'You write short, scroll-stopping promotional copy for digital products, honest about what the product is.', prompt, model: input.model, credentialId: input.credentialId, band: [5, 45] });
  const parsed = parsePromo(answer.text, input.formats, input.platforms);
  if (!parsed) throw unreadable('headlines and captions', answer.text);

  const backgroundId = artifactIdOf(input.background);
  const background = backgroundId ? await readArtifactBytes(ctx, backgroundId) : null;
  const backgroundUrl = background && background.mimeType.startsWith('image/') ? `data:${background.mimeType};base64,${background.bytes.toString('base64')}` : undefined;

  const images: FileOutput[] = [];
  const byFormat = new Map<PromoFormat, FileOutput>();
  for (const [index, design] of parsed.designs.entries()) {
    const format = design.format as PromoFormat;
    const size = PROMO_FORMATS[format];
    await ctx.reportProgress(50 + Math.round((index * 40) / parsed.designs.length), `Drawing the ${size.label}`);
    const png = await screenshotHtml(renderPromoCard(design, size, { theme: input.theme, fonts: input.fonts, accent: input.accent, background: backgroundUrl }), { width: size.width, height: size.height, type: 'png' });
    const file = await saveFile(ctx, png, { filename: `${slugOf(title)}-${format}.png`, mimeType: 'image/png', kind: 'IMAGE', metadata: { product: title, format, width: size.width, height: size.height } });
    images.push(file);
    byFormat.set(format, file);
  }

  const kit: UploadKit = input.platforms.flatMap((platform) => {
    const post = parsed.posts.get(platform);
    if (!post) return [];
    const picture = PLATFORM_FORMATS[platform].map((format) => byFormat.get(format)).find(Boolean) ?? images[0];
    return [
      {
        platform,
        ...(post.title ? { title: post.title } : {}),
        caption: input.link && platform !== 'youtube' && !post.caption.includes(input.link) && platform !== 'instagram' && platform !== 'tiktok' ? `${post.caption}\n\n${input.link}` : post.caption,
        ...(post.description ? { description: post.description } : {}),
        ...(post.hashtags.length ? { hashtags: post.hashtags } : {}),
        ...(post.tags.length ? { tags: post.tags } : {}),
        ...(PLATFORM_SETTINGS[platform] ? { settings: PLATFORM_SETTINGS[platform] } : {}),
        ...(picture ? { files: [picture.artifactId] } : {}),
        ...(input.link ? { link: input.link } : {}),
      },
    ];
  });

  await ctx.reportProgress(100, `${images.length} pictures, ${kit.length} posts`);
  return toolResult({ images, image: images[0]!, designs: parsed.designs, kit }, { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel }, metrics: { images: images.length, posts: kit.length } });
}

export const promoTool = defineTool({
  id: 'product.promo',
  name: 'Thumbnail / Post Generator',
  version: '1.0.0',
  description:
    'Makes the pictures and posts that sell a product — a YouTube thumbnail, Instagram, Story, Pinterest and square images at exact sizes with crisp, correctly spelled headlines, and a caption per platform — as an upload kit ready to post by hand.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 8 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  resources: { pool: 'antigravity', memoryMb: 700, cpuCores: 1 },
  node: { icon: 'Megaphone', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => promo(input, ctx),
});
