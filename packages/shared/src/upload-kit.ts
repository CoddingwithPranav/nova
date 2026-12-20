import { z } from 'zod';

/**
 * An upload kit: everything a person needs to post by hand (docs/upload-kit.md).
 *
 * The operator uploads to the platforms themselves, so an approval card must
 * carry the words and the settings, not only the file: a title, a caption, a
 * description, tags, hashtags and each platform's switches, ready to copy.
 * Produced by the idea node's captions (`kitFromIdea`) and by `product.promo`;
 * carried on `ApprovalRequest.kit`; drawn by the dashboard and the phone.
 *
 * Wider than `SOCIAL_PLATFORMS` on purpose: a person can post where the lab
 * has no publisher — Pinterest, X, a storefront — and the kit is just text.
 */
export const KIT_PLATFORMS = [
  'youtube',
  'instagram',
  'facebook',
  'tiktok',
  'pinterest',
  'x',
  'linkedin',
  'threads',
  'gumroad',
  'etsy',
  'payhip',
  'other',
] as const;
export const kitPlatformSchema = z.enum(KIT_PLATFORMS);
export type KitPlatform = z.infer<typeof kitPlatformSchema>;

export const KIT_PLATFORM_LABELS: Record<KitPlatform, string> = {
  youtube: 'YouTube',
  instagram: 'Instagram',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  pinterest: 'Pinterest',
  x: 'X',
  linkedin: 'LinkedIn',
  threads: 'Threads',
  gumroad: 'Gumroad',
  etsy: 'Etsy',
  payhip: 'Payhip',
  other: 'Other',
};

export const uploadKitEntrySchema = z.object({
  platform: kitPlatformSchema,
  title: z.string().max(300).optional(),
  caption: z.string().max(5000).optional(),
  description: z.string().max(10_000).optional(),
  tags: z.array(z.string().max(100)).max(60).optional(),
  hashtags: z.array(z.string().max(100)).max(60).optional(),
  /** Platform switches to set by hand, as label → value ("Privacy" → "Public"). */
  settings: z.record(z.string().max(60), z.string().max(300)).optional(),
  /** The files to upload for this platform, first is the main one. */
  files: z.array(z.string().min(1)).max(20).optional(),
  link: z.string().max(2048).optional(),
});
export type UploadKitEntry = z.infer<typeof uploadKitEntrySchema>;

export const uploadKitSchema = z.array(uploadKitEntrySchema).max(20);
export type UploadKit = z.infer<typeof uploadKitSchema>;

/** The kit with a chapter list added to its YouTube description — or a YouTube entry made for it. */
export function withChapters(kit: UploadKit, chapters: string, heading = 'Chapters'): UploadKit {
  const block = `${heading}\n${chapters}`;
  if (!kit.some((entry) => entry.platform === 'youtube')) return [...kit, { platform: 'youtube', description: block }];
  return kit.map((entry) =>
    entry.platform === 'youtube' ? { ...entry, description: entry.description ? `${entry.description}\n\n${block}` : block } : entry,
  );
}

/**
 * A kit from whatever an upstream node handed over — a kit, `{kit}`, one
 * entry, or a JSON string of any of those — keeping only entries that parse.
 * Lenient because it is bound from other nodes' outputs; a bad entry is
 * dropped rather than failing the approval it decorates.
 */
export function normaliseUploadKit(value: unknown): UploadKit {
  let raw: unknown = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'kit' in raw) raw = (raw as { kit: unknown }).kit;
  // A list binding of several kits (`list(from(a,'kit'), from(b,'kit'))`) arrives nested; one level is flattened.
  const items = Array.isArray(raw) ? raw.flatMap((item: unknown) => (Array.isArray(item) ? item : [item])) : raw && typeof raw === 'object' ? [raw] : [];
  const kit: UploadKit = [];
  for (const item of items) {
    const parsed = uploadKitEntrySchema.safeParse(item);
    if (parsed.success) kit.push(parsed.data);
  }
  return kit.slice(0, 20);
}

/** One platform's kit as plain text — the "Copy all" button, and Discord's message. */
export function kitEntryText(entry: UploadKitEntry): string {
  const lines: string[] = [];
  if (entry.title) lines.push(entry.title);
  if (entry.caption) lines.push('', entry.caption);
  if (entry.description && entry.description !== entry.caption) lines.push('', entry.description);
  if (entry.hashtags?.length) lines.push('', entry.hashtags.map((tag) => (tag.startsWith('#') ? tag : `#${tag}`)).join(' '));
  if (entry.tags?.length) lines.push('', `Tags: ${entry.tags.join(', ')}`);
  if (entry.link) lines.push('', entry.link);
  return lines.join('\n').trim();
}
