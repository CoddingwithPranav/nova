import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  artifactAsDataUri,
  gatewayRequest,
  isImageToolUnavailable,
  isProviderHiccup,
  resolveGateway,
  storeGatewayAsset,
  withAccountFallback,
  type StoredMedia,
} from '@homelab/gateway-providers';
import {
  fileOutputSchema,
  gatewayCredentialField,
  gatewayMetadata,
  requireArtifact,
  sourceImageField,
  TOOL_TIMEOUT_MS,
  unprobedHealth,
  withOriginality,
} from './common.js';

/**
 * The character sheet a series draws once and every episode starts from
 * (docs/adr/0035).
 *
 * A fixed cast *described in words* kept the Sabzi Squad the same colour from
 * episode to episode and no more: a potato is a potato, but the face the
 * model drew on it was a new face each time. What a video generator can
 * actually hold constant is a *picture* — so this node draws the cast once as
 * a reference sheet, remembers where the file is under the series' name, and
 * hands the same sheet back on every later run without spending a generation.
 * The first frame of every episode is then drawn *from* the sheet by the
 * image node's edit route, and Flow animates that frame; the later scenes
 * chain from each one's last frame as they always did, so the picture the
 * sheet fixed is carried through the whole film.
 *
 * It lives in the gateway package rather than beside the idea node because
 * it draws through the Gemini image route and a tool may not depend on
 * another tool. It reuses `ctx.memory` (ADR 0029) for the "once per series"
 * — an append-only row that carries the artifact id, which is exactly what
 * the JSON column is for — and it marks the file `kept`, because nothing
 * downstream of a sheet reaches a review and the intermediate sweeper would
 * otherwise bin it ten minutes after the first episode completed.
 */

const inputSchema = z.object({
  name: ui(
    z
      .string()
      .trim()
      .max(60)
      .optional()
      .describe('What to call this character or cast — it names the sheet file and appears on the Files page. The series name when empty.'),
    { placeholder: 'Pip' },
  ),
  series: ui(
    z
      .string()
      .trim()
      .min(1)
      .max(80)
      .describe('The series this cast belongs to — the same name the idea node\'s Series field carries. The sheet is remembered under it.'),
    { placeholder: 'Sabzi Squad' },
  ),
  cast: ui(
    z
      .string()
      .trim()
      .min(20)
      .max(4000)
      .describe(
        'Every character and the art style, described exactly — this text is drawn as the sheet and handed downstream as the idea node\'s Cast, word for word. Change it and a new sheet is drawn.',
      ),
    { control: 'textarea', placeholder: 'Glossy 3D cartoon. Aloo: a round golden potato with a tiny moustache…' },
  ),
  image: sourceImageField(
    'A picture of the character to build the sheet from — a drawing, a render, a frame of an earlier episode. The sheet keeps this character and turns it into the views and expressions; the description above says what to keep and what to change. Pick it from the library, or upload one.',
  ).optional(),
  kind: ui(
    z
      .enum(['cast', 'place'])
      .default('cast')
      .describe('cast: the characters. place: a location map — a wide view of the place and a top-down plan with every object in its spot, so the scenes keep the set where it is.'),
    { label: 'Draw' },
  ),
  redesign: ui(
    z.boolean().default(false).describe('Draw the sheet again even though one is remembered — for when the last draw was not right. Untick it after one run.'),
    { label: 'Redraw the sheet' },
  ),
  credentialId: gatewayCredentialField,
});

const outputSchema = z.object({
  success: z.boolean(),
  /** The reference sheet — bind into the first frame's image node as its source image. */
  sheet: fileOutputSchema,
  artifactId: z.string(),
  /** What this character or cast is called. */
  name: z.string(),
  /** The cast text, exactly as given — bind into the idea node's `cast`. */
  cast: z.string(),
  /** Which drawing of this series' sheet this is; goes up when the cast changes or a redraw is asked. */
  version: z.number(),
  /** Whether a remembered sheet was handed back rather than drawn. */
  reused: z.boolean(),
});

interface GeminiImageResponse {
  text?: string | null;
  model?: string | null;
  assets?: { kind?: string | null; url: string }[];
}

/** `Sabzi Squad` and `sabzi-squad` are the same series — the idea node's rule. */
export function characterScope(series: string): string {
  return `character:${slug(series)}`;
}

function slug(value: string): string {
  return value.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'character';
}

/** What to call this sheet: the name when given, the series otherwise. */
function nameOf(input: { name?: string | undefined; series: string }): string {
  return input.name?.trim() || input.series;
}

/** What one sheet drawing leaves in the series' memory. */
interface SheetMemory {
  artifactId: string;
  cast: string;
  version: number;
  filename: string;
  mimeType: string;
  size: number;
  /** The reference picture it was built from, when it was built from one. */
  sourceArtifactId: string | null;
}

function sheetMemoryOf(value: Record<string, unknown>): SheetMemory | null {
  const artifactId = value['artifactId'];
  const cast = value['cast'];
  if (typeof artifactId !== 'string' || typeof cast !== 'string') return null;
  return {
    artifactId,
    cast,
    version: typeof value['version'] === 'number' ? value['version'] : 1,
    filename: typeof value['filename'] === 'string' ? value['filename'] : 'character-sheet.png',
    mimeType: typeof value['mimeType'] === 'string' ? value['mimeType'] : 'image/png',
    size: typeof value['size'] === 'number' ? value['size'] : 0,
    sourceArtifactId: typeof value['sourceArtifactId'] === 'string' ? value['sourceArtifactId'] : null,
  };
}

/**
 * A reel's set, drawn once (operator, 2026-10-17): with only words for the
 * place, a cup became two and the room changed between scenes. The plan is
 * what lets a scene say where the camera stands and keep every object put.
 */
const PLACE_LAYOUT =
  'Two panels side by side on a plain light-grey background. Left: one wide, evenly lit view of the place exactly as described, with no characters in it, every object listed drawn exactly once in its own spot. Right: a simple top-down floor plan of the same place, drawn as a clean diagram, showing the walls, doors, furniture and where each listed object sits, with small arrows marking a few camera positions. No text, no labels, no logos, no watermark.';

/** Drawing takes minutes on a driven web app. */
const SHEET_CALL_TIMEOUT_MS = 660_000;

const SHEET_LAYOUT =
  'Show every character in a full-body front view and a three-quarter view, plus three small facial expressions (happy, surprised, worried), all at the same scale and in the same art style, standing in a neat row on a plain, evenly lit, neutral light-grey background. No scene, no props beyond what the description names, no background detail, no text, no labels, no logos, no watermark.';

/**
 * The sheet to ask for — from a description, or from a picture.
 *
 * With a reference attached the instruction leads with *keep this character*:
 * the point of handing over a picture is that the face in it is the answer,
 * and a prompt that re-describes the character invites the model to draw a new
 * one that merely matches the words. The description then says what to keep
 * and what to change, which is what makes "the same puppy, but as a model
 * sheet" different from "a puppy".
 */
function sheetPrompt(cast: string, fromPicture: boolean, kind: 'cast' | 'place' = 'cast'): string {
  if (kind === 'place') return withOriginality(`Draw an illustration of this place, for reference. The place and its objects: ${cast} ${PLACE_LAYOUT}`, {});
  // Never "model sheet" / "animation studio" / "character reference sheet" as
  // a noun phrase — confirmed live (2026-10-14): Gemini answers those with
  // text advice ("paste this into Midjourney or DALL-E") instead of drawing,
  // while the identical subject phrased as a plain illustration request draws
  // normally. The layout constraints below are unchanged; only the framing is.
  return withOriginality(
    fromPicture
      ? `Draw the character in the attached picture again, unchanged, as a set of reference views. Keep the character exactly as it is: the same face, the same proportions, the same colours, the same clothing and markings. Do not redesign it and do not replace it with a different character. ${SHEET_LAYOUT} What the character is, for reference: ${cast}`
      : `Draw an illustration showing every character and object listed below, for reference, on a plain, evenly lit, neutral light-grey background. The cast: ${cast} ${SHEET_LAYOUT}`,
    // A picture the operator chose is the character; the originality rule
    // still goes on the wire, but "redesign" must never reach this route.
    {},
  );
}

async function draw(
  ctx: ToolContext,
  input: z.infer<typeof inputSchema>,
  version: number,
  sourceArtifactId: string | null,
): Promise<{ sheet: StoredMedia; account: string | null; model: string | null }> {
  const gateway = await resolveGateway(ctx, input.credentialId);
  await ctx.reportProgress(10, sourceArtifactId ? `Building the ${nameOf(input)} sheet from the picture (version ${version})` : `Drawing the ${nameOf(input)} sheet (version ${version})`);
  // Base64, capped at 32 MB: the gateway cannot fetch from this lab.
  const reference = sourceArtifactId ? await artifactAsDataUri(ctx, sourceArtifactId) : null;
  const hasImage = (body: GeminiImageResponse) => (body.assets ?? []).some((asset) => (asset.kind ?? 'image').toLowerCase() === 'image');
  // Per account, like the image node: an account whose image tool answers
  // "try again" is skipped for the next before this is called a failure.
  const { result: answer } = await withAccountFallback(ctx, gateway, {
    wrapper: 'gemini',
    label: 'Draw character sheet',
    run: (account) =>
      gatewayRequest<GeminiImageResponse>(ctx, gateway, {
        wrapper: 'gemini',
        path: '/v1/image',
        // `gemini-pro` is what invokes the account's image tool.
        body: {
          prompt: sheetPrompt(input.cast, reference !== null, input.kind),
          model: 'gemini-pro',
          ...(reference ? { image: reference } : {}),
          ...(account ? { account } : {}),
        },
        timeoutMs: SHEET_CALL_TIMEOUT_MS,
      }),
    isHiccup: (response) => !hasImage(response.data) && isProviderHiccup(response.data.text ?? ''),
    // Another account may draw what this one would not: an account not
    // entitled to images is the account's problem, not the sheet's.
    walkOn: (cause) =>
      (cause instanceof ToolTransientError && isProviderHiccup((cause as Error).message)) || isImageToolUnavailable((cause as Error).message),
  });
  const asset = (answer.data.assets ?? []).find((one) => (one.kind ?? 'image').toLowerCase() === 'image');
  if (!asset) {
    throw new ToolPermanentError(`Gemini answered without an image${answer.data.text ? `: ${answer.data.text}` : '.'}`, undefined, {
      remediation: reference
        ? 'The reference picture may not have been readable as a character. Try a clearer picture of one character, or leave the picture out and describe the cast instead.'
        : 'The cast may read as a question rather than a picture. Make it a visual description — species, colours, clothing, proportions — and run the node again.',
    });
  }
  await ctx.reportProgress(80, 'Storing the sheet');
  const sheet = await storeGatewayAsset(ctx, gateway, {
    wrapper: 'gemini',
    url: asset.url,
    kind: 'IMAGE',
    filename: `${slug(nameOf(input))}-sheet-v${version}`,
    // `kept` is the one flag the intermediate sweeper honours (ADR 0027): a
    // sheet reaches no review or publisher, and every episode after the
    // first needs it to still be here.
    metadata: {
      kept: true,
      keptAt: new Date().toISOString(),
      character: nameOf(input),
      series: input.series,
      cast: input.cast,
      version,
      provider: 'gemini',
      ...(sourceArtifactId ? { builtFrom: sourceArtifactId } : {}),
    },
  });
  return { sheet, account: answer.account, model: answer.data.model ?? null };
}

/** Whether a remembered sheet's file is still in storage — the Bin, or a person, may have taken it. */
async function stillThere(ctx: ToolContext, artifactId: string): Promise<boolean> {
  try {
    const opened = await ctx.readArtifact(artifactId);
    opened.stream.destroy();
    return true;
  } catch {
    return false;
  }
}

async function sheetFor(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  // A place has its own memory, so drawing a reel's set never replaces the
  // series' cast sheet — and a new episode's place redraws only the place.
  const scope = input.kind === 'place' ? `place:${input.series}` : characterScope(input.series);
  const remembered = (await ctx.memory.recent(scope, 1)).map((entry) => sheetMemoryOf(entry.value)).find((row) => row !== null) ?? null;
  const lastVersion = remembered?.version ?? 0;
  // A different reference picture is a different character, so it redraws —
  // exactly as changed cast text does.
  const sourceArtifactId = input.image ? requireArtifact(input.image, 'image') : null;
  const sameSource = (remembered?.sourceArtifactId ?? null) === sourceArtifactId;

  if (remembered && !input.redesign && remembered.cast === input.cast && sameSource) {
    if (await stillThere(ctx, remembered.artifactId)) {
      ctx.logger.info(`Reusing the ${input.series} sheet, version ${remembered.version} (${remembered.artifactId})`);
      await ctx.reportProgress(100, 'Sheet remembered');
      const sheet: StoredMedia = {
        type: 'file',
        artifactId: remembered.artifactId,
        filename: remembered.filename,
        mimeType: remembered.mimeType,
        size: remembered.size,
        previewable: true,
      };
      return toolResult(
        { success: true, sheet, artifactId: sheet.artifactId, name: nameOf(input), cast: input.cast, version: remembered.version, reused: true },
        { metadata: { provider: 'memory', character: nameOf(input), series: input.series, version: remembered.version, artifactId: remembered.artifactId } },
      );
    }
    ctx.logger.warn(`The remembered ${input.series} sheet (${remembered.artifactId}) is gone from storage; drawing it again`);
  } else if (remembered) {
    ctx.logger.info(
      input.redesign
        ? `Redrawing the ${nameOf(input)} sheet as asked`
        : !sameSource
          ? `The ${nameOf(input)} reference picture changed; building a new sheet`
          : `The ${nameOf(input)} cast changed; drawing a new sheet`,
    );
  }

  const version = lastVersion + 1;
  const drawn = await draw(ctx, input, version, sourceArtifactId);
  // Remembered once the file is stored. A run that later fails is skipped
  // when the next one reads this back (`node-memory.ts`) — and then the
  // sheet is drawn again, which is the right call for a run nobody saw.
  await ctx.memory.append(scope, {
    artifactId: drawn.sheet.artifactId,
    cast: input.cast,
    version,
    filename: drawn.sheet.filename,
    mimeType: drawn.sheet.mimeType,
    size: drawn.sheet.size,
    sourceArtifactId,
  });
  await ctx.reportProgress(100, 'Sheet drawn');
  return toolResult(
    { success: true, sheet: drawn.sheet, artifactId: drawn.sheet.artifactId, name: nameOf(input), cast: input.cast, version, reused: false },
    {
      metadata: gatewayMetadata({
        provider: 'gemini',
        route: 'POST /gemini/v1/image',
        account: drawn.account,
        model: drawn.model,
        extra: {
          character: nameOf(input),
          series: input.series,
          version,
          redesign: input.redesign,
          castChanged: remembered !== null && remembered.cast !== input.cast,
          ...(sourceArtifactId ? { builtFrom: sourceArtifactId } : {}),
        },
      }),
      metrics: { bytes: drawn.sheet.size },
    },
  );
}

export const characterTool = defineTool({
  id: 'apiwrapper.character',
  name: 'Character Sheet',
  version: '1.1.0',
  description:
    'Draws a series\' cast once as a reference sheet through Gemini — from a description, or from a picture you pick — remembers it under the series name, and hands the same sheet back on every later run, so the first frame of every episode is drawn from the same picture and the character stays the same.',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: TOOL_TIMEOUT_MS,
  // A drawing is quota; a memory hit is free. Two attempts cover the web
  // app's own hiccup without spending much on a run that will not draw.
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: false,
  resources: { pool: 'api-wrapper', lane: 'gemini' },
  node: { icon: 'UserRound', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => sheetFor(input, ctx),
});
