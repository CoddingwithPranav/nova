import { z } from 'zod';
import { zipSync, strToU8 } from 'fflate';
import { artifactIdsOf, defineTool, fileReferenceList, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import {
  productListingSchema,
  STOREFRONTS,
  toolResult,
  uploadKitSchema,
  type ProductListing,
  type UploadKit,
} from '@homelab/shared';
import { extractJsonBy, jsonNumber, jsonStrings, jsonText, unprobedHealth } from '@homelab/antigravity';
import { documentFrom, fileOutputSchema, JSON_ONLY, outlineFrom, readArtifactBytes, saveFile, slugOf, unreadable, write, writerFields } from './common.js';

/**
 * Product Packaging: what a buyer downloads and the page that sells it.
 *
 * The listing — title, subtitle, description, bullets, what's included, FAQ,
 * tags, price tiers — is written once and adapted per storefront (Etsy's
 * thirteen tags, Gumroad's longer page). The files are zipped with a README
 * and a licence page, because a buyer who unzips a bare PDF does not know
 * what they may do with it. The storefront copy also comes out as an upload
 * kit, so the approval card can show it ready to paste (docs/upload-kit.md).
 */

const inputSchema = z.object({
  outline: ui(z.unknown().optional().describe('The product outline — bind to the Outline Generator.'), { control: 'json' }),
  document: ui(z.unknown().optional().describe('The finished document, for "what\'s included" (optional).'), { control: 'json' }),
  files: fileReferenceList({ describe: 'Everything the buyer gets — the PDF, spreadsheets, the app — in the order they should see them.' }),
  storefronts: ui(z.array(z.enum(STOREFRONTS)).min(1).default(['gumroad', 'etsy']).describe('Where it will be sold.'), {
    control: 'multi-select',
    options: STOREFRONTS.map((value) => ({ value, label: value === 'lemonsqueezy' ? 'Lemon Squeezy' : value[0]!.toUpperCase() + value.slice(1) })),
  }),
  licence: ui(z.enum(['personal', 'personal-and-commercial', 'resell-rights']).default('personal').describe('What the buyer may do with it.'), { control: 'select' }),
  brand: z.string().max(120).default('').describe('Your shop or brand name (optional).'),
  priceUsd: z.number().min(0).max(1000).optional().describe('The price, if you have decided it. Otherwise the outline\'s is used.'),
  ...writerFields,
});

const outputSchema = z.object({
  listing: productListingSchema,
  bundle: fileOutputSchema,
  kit: uploadKitSchema,
});

const LICENCE_TEXT: Record<'personal' | 'personal-and-commercial' | 'resell-rights', string> = {
  personal: 'Personal use licence\n\nYou may use this product for yourself. You may print it as many times as you need for your own use.\nYou may not share, resell, redistribute or claim it as your own.',
  'personal-and-commercial':
    'Personal and commercial use licence\n\nYou may use this product for yourself and in your own business, with your own clients.\nYou may not resell or redistribute the files themselves, alone or bundled, or claim them as your own.',
  'resell-rights': 'Resell rights licence\n\nYou may resell this product as it is, at any price.\nYou may not claim authorship or sell modified versions under your own name.',
};

const SYSTEM =
  'You write product listings for digital downloads that convert: specific, benefit-led, honest, scannable. You follow each storefront\'s conventions and limits — Etsy: title under 140 characters, exactly 13 tags of at most 20 characters each; Gumroad and Payhip: a longer page with headings and bullets. You never promise what the product does not contain.';

export function parseListing(reply: string, storefronts: readonly (typeof STOREFRONTS)[number][], fallbackPrice: number): ProductListing | null {
  const json = extractJsonBy(reply, ['title', 'description', 'bullets', 'tags', 'storefronts']);
  if (!json) return null;
  const title = jsonText(json['title'], 200);
  const description = jsonText(json['description'], 8000);
  if (!title || !description) return null;
  const tiers = (Array.isArray(json['priceTiers']) ? json['priceTiers'] : [])
    .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({ name: jsonText(entry['name'], 60) || 'Standard', priceUsd: Math.round(jsonNumber(entry['priceUsd'] ?? entry['price'], 0, 1000, fallbackPrice) * 100) / 100, includes: jsonText(entry['includes'], 400) }))
    .slice(0, 4);
  const perStore = (Array.isArray(json['storefronts']) ? json['storefronts'] : [])
    .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({ storefront: jsonText(entry['storefront'], 20).toLowerCase(), title: jsonText(entry['title'], 200), description: jsonText(entry['description'], 8000), tags: jsonStrings(entry['tags'], 20, 60) }))
    .filter((entry): entry is { storefront: (typeof STOREFRONTS)[number]; title: string; description: string; tags: string[] } => (storefronts as readonly string[]).includes(entry.storefront));
  const tags = jsonStrings(json['tags'], 20, 60);
  const storefrontsOut = storefronts.map((storefront) => {
    const found = perStore.find((entry) => entry.storefront === storefront);
    const own = found ?? { storefront, title, description, tags };
    // Etsy refuses a tag over 20 characters and a 14th tag.
    return storefront === 'etsy' ? { ...own, title: own.title.slice(0, 140), tags: own.tags.filter((tag) => tag.length <= 20).slice(0, 13) } : own;
  });
  return {
    title,
    subtitle: jsonText(json['subtitle'], 300),
    description,
    bullets: jsonStrings(json['bullets'], 10, 300),
    includes: jsonStrings(json['includes'], 20, 300),
    faq: (Array.isArray(json['faq']) ? json['faq'] : [])
      .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null))
      .filter((entry): entry is Record<string, unknown> => entry !== null)
      .map((entry) => ({ question: jsonText(entry['question'] ?? entry['q'], 300), answer: jsonText(entry['answer'] ?? entry['a'], 1000) }))
      .filter((entry) => entry.question && entry.answer)
      .slice(0, 8),
    tags,
    category: jsonText(json['category'], 120),
    priceTiers: tiers.length > 0 ? tiers : [{ name: 'Standard', priceUsd: fallbackPrice, includes: 'Everything' }],
    storefronts: storefrontsOut,
  };
}

export function readmeFor(listing: ProductListing, files: string[], brand: string): string {
  return [
    listing.title,
    listing.subtitle,
    '',
    'What is inside:',
    ...files.map((file) => `  - ${file}`),
    '',
    'How to use it:',
    '  - PDF files: open in any PDF reader, or print at 100% (no scaling) on A4 or US Letter.',
    '  - CSV files: import into Google Sheets (File → Import), Excel or Notion.',
    '  - HTML files: double-click to open in your browser. Works offline; your entries stay on your device.',
    '',
    brand ? `Thank you for supporting ${brand}.` : 'Thank you for your purchase.',
    '',
  ].join('\r\n');
}

async function packageProduct(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const outline = outlineFrom(input.outline);
  const document = documentFrom(input.document);
  const ids = artifactIdsOf(input.files);
  if (!outline && !document) throw new ToolPermanentError('There is nothing to describe', undefined, { remediation: 'Bind "outline" to the Outline Generator (and "document" if you have one).' });
  if (ids.length === 0) throw new ToolPermanentError('There are no files to package', undefined, { remediation: 'Add the PDF and any other deliverables to "files".' });

  await ctx.reportProgress(5, 'Reading the files');
  const files: { name: string; bytes: Buffer }[] = [];
  const used = new Set<string>();
  for (const id of ids.slice(0, 40)) {
    const artifact = await readArtifactBytes(ctx, id);
    let name = artifact.filename.replace(/[\\/:*?"<>|]+/g, '-');
    for (let copy = 2; used.has(name.toLowerCase()); copy += 1) name = name.replace(/(\.[^.]+)?$/, `-${copy}$1`);
    used.add(name.toLowerCase());
    files.push({ name, bytes: artifact.bytes });
  }

  const price = input.priceUsd ?? outline?.priceUsd ?? 9;
  const title = outline?.title ?? document!.title;
  await ctx.reportProgress(20, 'Writing the listing');
  const prompt = [
    `Write the sales listing for "${title}"${outline?.subtitle || document?.subtitle ? ` — ${outline?.subtitle || document?.subtitle}` : ''}.`,
    outline ? `Promise: ${outline.promise}\nFor: ${outline.audience}\nTransformation: ${outline.transformation}\nParts: ${outline.sections.map((section) => `${section.heading} — ${section.goal}`).join('; ')}\nBonuses: ${outline.bonuses.join('; ') || 'none'}` : null,
    document ? `Parts as written: ${document.sections.map((section) => section.heading).join('; ')}` : null,
    `Files the buyer gets: ${files.map((file) => file.name).join(', ')}`,
    `Licence: ${input.licence.replace(/-/g, ' ')}. Price around $${price}.${input.brand ? ` Shop: ${input.brand}.` : ''}`,
    `Storefronts: ${input.storefronts.join(', ')}. Write in ${input.language}.`,
    '',
    JSON_ONLY,
    `{"title": string, "subtitle": string, "description": the full sales description, blank lines between paragraphs, "bullets": [five to seven benefits], "includes": [each thing in the download], "faq": [{"question": string, "answer": string}], "tags": [search tags], "category": the storefront category, "priceTiers": [{"name": string, "priceUsd": number, "includes": string}], "storefronts": [{"storefront": one of ${input.storefronts.map((store) => `"${store}"`).join(', ')}, "title": string, "description": string, "tags": [strings]}]}`,
  ]
    .filter((line) => line !== null)
    .join('\n');
  const answer = await write(ctx, { system: SYSTEM, prompt, model: input.model, credentialId: input.credentialId, band: [20, 80] });
  const listing = parseListing(answer.text, input.storefronts, price);
  if (!listing) throw unreadable('a listing', answer.text);

  await ctx.reportProgress(85, 'Zipping the download');
  const slug = slugOf(title);
  const entries: Record<string, Uint8Array> = {};
  for (const file of files) entries[`${slug}/${file.name}`] = new Uint8Array(file.bytes);
  entries[`${slug}/README.txt`] = strToU8(readmeFor(listing, files.map((file) => file.name), input.brand));
  entries[`${slug}/LICENCE.txt`] = strToU8(`${LICENCE_TEXT[input.licence]}\r\n\r\n${input.brand ? `© ${new Date().getUTCFullYear()} ${input.brand}` : ''}\r\n`);
  // Level 6: PDFs and images are already compressed, so a higher level buys nothing but time.
  const zip = Buffer.from(zipSync(entries, { level: 6 }));
  const bundle = await saveFile(ctx, zip, { filename: `${slug}.zip`, mimeType: 'application/zip', kind: 'OTHER', metadata: { product: title, files: files.length } });

  const kit: UploadKit = listing.storefronts.map((store) => ({
    platform: store.storefront === 'gumroad' || store.storefront === 'etsy' || store.storefront === 'payhip' ? store.storefront : 'other',
    title: store.title,
    description: store.description,
    tags: store.tags,
    settings: {
      ...(store.storefront === 'lemonsqueezy' || store.storefront === 'shopify' ? { Storefront: store.storefront } : {}),
      Price: `$${listing.priceTiers[0]!.priceUsd}`,
      Licence: input.licence.replace(/-/g, ' '),
      ...(listing.category ? { Category: listing.category } : {}),
    },
    files: [bundle.artifactId],
  }));

  await ctx.reportProgress(100, `${files.length} files, ${listing.storefronts.length} listings`);
  return toolResult({ listing, bundle, kit }, { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel }, metrics: { files: files.length, bytes: bundle.size } });
}

export const packageTool = defineTool({
  id: 'product.package',
  name: 'Product Packaging',
  version: '1.0.0',
  description:
    'Packages a product for sale — a zip of every file with a README and licence, plus the listing (title, description, bullets, FAQ, tags, price tiers) adapted for Gumroad, Etsy, Payhip, Lemon Squeezy or Shopify, ready to paste.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 10 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  resources: { pool: 'antigravity', memoryMb: 400 },
  node: { icon: 'PackageCheck', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => packageProduct(input, ctx),
});
