import { z } from 'zod';

/**
 * The digital-product contract (docs/tools/product.md).
 *
 * One product flows through several nodes — problem, outline, document,
 * layout, quality, package, promo — and each binds to the one before. The
 * shapes live here, once, so a node's output schema and the next node's
 * reader cannot drift apart, and so `validateGraph` can check a binding's path
 * against a real field.
 *
 * **The model writes content; code draws the page.** A document is a list of
 * typed blocks, never HTML from the model, so every product prints with the
 * same careful layout, a theme is a switch rather than a regeneration, and the
 * quality checker can count exercises instead of guessing at markup.
 */

export const PRODUCT_FORMATS = ['workbook', 'template-pack', 'planner', 'ebook', 'checklist', 'guide', 'mini-app'] as const;
export const productFormatSchema = z.enum(PRODUCT_FORMATS);
export type ProductFormat = z.infer<typeof productFormatSchema>;

export const productProblemSchema = z.object({
  title: z.string(),
  problem: z.string(),
  who: z.string(),
  evidence: z.array(z.string()),
  sources: z.array(z.string()),
  currentSolutions: z.string(),
  /** 1–5: how much it hurts. */
  severity: z.number(),
  /** 1–5: how likely they are to pay for a fix. */
  willingnessToPay: z.number(),
  productAngles: z.array(z.string()),
  /** 0–100, from severity, willingness to pay and evidence. */
  score: z.number(),
});
export type ProductProblem = z.infer<typeof productProblemSchema>;

export const outlineSectionSchema = z.object({
  heading: z.string(),
  goal: z.string(),
  points: z.array(z.string()),
});

export const productOutlineSchema = z.object({
  title: z.string(),
  subtitle: z.string(),
  format: productFormatSchema,
  audience: z.string(),
  promise: z.string(),
  transformation: z.string(),
  sections: z.array(outlineSectionSchema),
  bonuses: z.array(z.string()),
  priceUsd: z.number(),
  priceReason: z.string(),
  language: z.string(),
});
export type ProductOutline = z.infer<typeof productOutlineSchema>;

/** The kinds of block a page is made of. The renderer draws each one. */
export const PRODUCT_BLOCK_TYPES = [
  'text',
  'list',
  'checklist',
  'exercise',
  'table',
  'tracker',
  'callout',
  'quote',
  'notes',
  'pagebreak',
] as const;

/**
 * One block. A flat object rather than a discriminated union so the JSON
 * Schema stays a plain object the binding picker can walk; `type` says which
 * fields matter:
 * text/callout/quote → `text`; list/checklist → `items`; exercise → `text`
 * (the prompt) + `lines`; table → `columns` + `rows`; tracker → `columns` +
 * `lines` (empty rows to fill in); notes → `lines`.
 */
export const productBlockSchema = z.object({
  type: z.enum(PRODUCT_BLOCK_TYPES),
  title: z.string().optional(),
  text: z.string().optional(),
  items: z.array(z.string()).optional(),
  columns: z.array(z.string()).optional(),
  rows: z.array(z.array(z.string())).optional(),
  lines: z.number().optional(),
});
export type ProductBlock = z.infer<typeof productBlockSchema>;

export const productSectionSchema = z.object({
  heading: z.string(),
  intro: z.string(),
  blocks: z.array(productBlockSchema),
});
export type ProductSection = z.infer<typeof productSectionSchema>;

export const productDocumentSchema = z.object({
  title: z.string(),
  subtitle: z.string(),
  author: z.string(),
  format: productFormatSchema,
  language: z.string(),
  /** A short welcome/how-to-use page before the first section. */
  introduction: z.string(),
  sections: z.array(productSectionSchema),
  /** A closing page — next steps, a thank-you. */
  closing: z.string(),
});
export type ProductDocument = z.infer<typeof productDocumentSchema>;

export const qualityIssueSchema = z.object({
  severity: z.enum(['critical', 'major', 'minor']),
  area: z.string(),
  where: z.string(),
  problem: z.string(),
  fix: z.string(),
});
export type QualityIssue = z.infer<typeof qualityIssueSchema>;

export const QUALITY_DECISIONS = ['PASS', 'REVISE'] as const;

export const qualityReportSchema = z.object({
  score: z.number(),
  decision: z.enum(QUALITY_DECISIONS),
  verdict: z.string(),
  strengths: z.array(z.string()),
  issues: z.array(qualityIssueSchema),
  checks: z.record(z.string(), z.number()),
});
export type QualityReport = z.infer<typeof qualityReportSchema>;

export const STOREFRONTS = ['gumroad', 'etsy', 'payhip', 'lemonsqueezy', 'shopify'] as const;
export const storefrontSchema = z.enum(STOREFRONTS);

export const productListingSchema = z.object({
  title: z.string(),
  subtitle: z.string(),
  description: z.string(),
  bullets: z.array(z.string()),
  includes: z.array(z.string()),
  faq: z.array(z.object({ question: z.string(), answer: z.string() })),
  tags: z.array(z.string()),
  category: z.string(),
  priceTiers: z.array(z.object({ name: z.string(), priceUsd: z.number(), includes: z.string() })),
  storefronts: z.array(
    z.object({ storefront: storefrontSchema, title: z.string(), description: z.string(), tags: z.array(z.string()) }),
  ),
});
export type ProductListing = z.infer<typeof productListingSchema>;
