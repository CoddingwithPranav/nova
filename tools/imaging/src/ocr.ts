import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineTool, fileReference, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { fileOutput, fileOutputSchema, importHealth, modelsCacheDir, readImage, stemOf } from './common.js';

/**
 * Image → text with Tesseract.js, on the lab's CPU.
 *
 * Tesseract runs in its own worker thread, so a page does not hold the event
 * loop. Language data (2–15 MB each) is downloaded once from the jsdelivr CDN
 * into `MODELS_CACHE_DIR` — a fixed host the library chooses, never a URL a
 * caller supplies, which is the same exemption from `ctx.http` the embedder's
 * weights have (docs/http-safety.md).
 */

export const OCR_LANGUAGES = [
  ['eng', 'English'], ['hin', 'Hindi'], ['spa', 'Spanish'], ['fra', 'French'], ['deu', 'German'],
  ['ita', 'Italian'], ['por', 'Portuguese'], ['nld', 'Dutch'], ['rus', 'Russian'], ['ukr', 'Ukrainian'],
  ['pol', 'Polish'], ['tur', 'Turkish'], ['ara', 'Arabic'], ['ben', 'Bengali'], ['tam', 'Tamil'],
  ['tel', 'Telugu'], ['mar', 'Marathi'], ['guj', 'Gujarati'], ['urd', 'Urdu'], ['chi_sim', 'Chinese (Simplified)'],
  ['chi_tra', 'Chinese (Traditional)'], ['jpn', 'Japanese'], ['kor', 'Korean'], ['vie', 'Vietnamese'],
  ['tha', 'Thai'], ['ind', 'Indonesian'],
] as const;

type LanguageCode = (typeof OCR_LANGUAGES)[number][0];
const CODES = OCR_LANGUAGES.map(([code]) => code) as [LanguageCode, ...LanguageCode[]];
const languageOptions = OCR_LANGUAGES.map(([value, label]) => ({ value, label }));

/** Tesseract's page segmentation modes, as the numbers it takes. */
export const OCR_LAYOUTS = [
  { value: '3', label: 'Automatic — pages and documents' },
  { value: '6', label: 'A single block of text' },
  { value: '4', label: 'A single column' },
  { value: '7', label: 'A single line' },
  { value: '11', label: 'Sparse text — signs, screenshots' },
] as const;

const inputSchema = z.object({
  image: fileReference({ kinds: ['IMAGE'], describe: 'A photo, scan or screenshot with text in it' }),

  language: ui(z.enum(CODES).default('eng').describe('The language of the text'), {
    control: 'searchable-select',
    options: languageOptions,
  }),

  secondLanguage: ui(z.enum(CODES).optional().describe('A second language on the same page, e.g. English beside Hindi'), {
    control: 'searchable-select',
    options: languageOptions,
  }),

  layout: ui(
    z.enum(OCR_LAYOUTS.map((l) => l.value) as ['3', ...string[]]).default('3').describe('How the text is laid out'),
    { control: 'select', options: [...OCR_LAYOUTS] },
  ),

  preserveSpaces: z.boolean().default(false).describe('Keep runs of spaces, for tables and code'),

  saveText: z.boolean().default(false).describe('Also store the text as a .txt file'),
});

const outputSchema = z.object({
  text: z.string(),
  /** Tesseract's mean word confidence, 0–100. */
  confidence: z.number(),
  words: z.number().int(),
  languages: z.string(),
  file: fileOutputSchema.nullable(),
});

export const ocrTool = defineTool({
  id: 'image.ocr',
  name: 'Image to Text (OCR)',
  version: '1.0.0',
  description: 'Read the text in an image with Tesseract on the lab\'s CPU — 26 languages, two at once.',
  category: 'image',
  inputSchema,
  outputSchema,

  // A page is 0.1–1.3 s warm; the language data is the resident cost.
  resources: { cpuCores: 1, memoryMb: 600 },
  timeoutMs: 5 * 60_000,
  retry: { attempts: 2, backoffMs: 3000 },
  idempotent: true,
  node: { icon: 'ScanText', label: 'Image to Text' },

  healthCheck: () => importHealth(() => import('tesseract.js'), 'tesseract.js'),

  async execute(input, ctx) {
    const started = Date.now();
    const source = await readImage(input.image, ctx, 'image');
    const languages = [input.language, ...(input.secondLanguage && input.secondLanguage !== input.language ? [input.secondLanguage] : [])];

    // Upright and flattened: Tesseract ignores EXIF rotation and reads a
    // transparent screenshot's clear pixels as black.
    const sharp = (await import('sharp')).default;
    const page = await sharp(source.bytes)
      .rotate()
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer()
      .catch((error: Error) => {
        throw new ToolPermanentError(`That file could not be read as an image: ${error.message}`, error);
      });

    await ctx.reportProgress(15, `Loading ${languages.join(' + ')}`);
    const { createWorker } = await import('tesseract.js');
    // Never the default: tesseract.js writes `<lang>.traineddata` into the
    // process's working directory when it is given no cache path.
    const worker = await createWorker(languages, 1, {
      cachePath: join(modelsCacheDir() ?? tmpdir(), 'tesseract'),
      logger: (m: { status: string; progress: number }) => {
        if (m.status === 'recognizing text') void ctx.reportProgress(30 + Math.round(m.progress * 60), 'Reading');
      },
    });

    // Terminated on abort as well as at the end: the worker thread holds the
    // language data, and a cancelled job must give that memory back.
    const onAbort = () => void worker.terminate();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let text: string;
    let confidence: number;
    try {
      await worker.setParameters({
        tessedit_pageseg_mode: input.layout as never,
        preserve_interword_spaces: input.preserveSpaces ? '1' : '0',
        // Stops Tesseract guessing a resolution (and warning) for screenshots.
        user_defined_dpi: '300',
      });
      const { data } = await worker.recognize(page);
      text = data.text.trim();
      confidence = Math.round(data.confidence);
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      await worker.terminate().catch(() => {});
    }
    ctx.signal.throwIfAborted();

    const file = input.saveText && text
      ? fileOutput(
          await ctx.saveArtifact(Buffer.from(text, 'utf8'), {
            filename: `${stemOf(source.filename, 'image')}.txt`,
            kind: 'TEXT',
            mimeType: 'text/plain',
            metadata: { languages: languages.join('+'), confidence: String(confidence) },
          }),
        )
      : null;

    const words = text ? text.split(/\s+/).length : 0;
    await ctx.reportProgress(100, text ? `${words} words at ${confidence}% confidence` : 'No text found');
    return toolResult(
      { text, confidence, words, languages: languages.join('+'), file },
      {
        metadata: { languages, layout: input.layout },
        metrics: { durationMs: Date.now() - started, characters: text.length, confidence },
      },
    );
  },
});
