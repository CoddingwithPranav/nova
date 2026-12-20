import {
  Controller,
  Delete,
  Get,
  Head,
  Headers,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  artifactIdSchema,
  bulkDeleteArtifactsSchema,
  keepArtifactsSchema,
  type KeepArtifactsInput,
  listArtifactsQuerySchema,
  renameArtifactSchema,
  storageCleanupSchema,
  type StorageCleanupInput,
  type BulkDeleteArtifactsInput,
  type ListArtifactsQuery,
  type RenameArtifactInput,
} from '@homelab/shared';
import { verifyShare } from '@homelab/storage';
import { ZodBody, ZodParam, ZodQuery } from '../common/zod-validation.pipe.js';
import { Public } from '../auth/public.decorator.js';
import { internalTokenOf } from '../auth/internal-token.js';
import { readUploadPart } from './upload.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { ArtifactsService } from './artifacts.service.js';
import { PostersService } from './posters.service.js';
import { MediaInfoService } from './media-info.service.js';
import { StorageCleanupService } from './storage-cleanup.service.js';
import {
  contentDisposition,
  contentTypeFor,
  etagFor,
  inlineSafeForSharing,
  isFresh,
  parseRange,
} from './content-headers.js';

/** A year. Artifact bytes are not rewritten in place, so this is safe. */
const IMMUTABLE_CACHE = 'private, max-age=31536000, immutable';

/**
 * The upload ceiling, matching the worker's `ARTIFACT_MAX_BYTES` default so a
 * file an operator can upload is a file a tool could have written.
 */
const UPLOAD_MAX_BYTES = Number(process.env['ARTIFACT_MAX_BYTES'] ?? 1024 * 1024 * 1024);

@ApiTags('artifacts')
@Controller('artifacts')
export class ArtifactsController {
  constructor(
    private readonly artifacts: ArtifactsService,
    private readonly posters: PostersService,
    private readonly mediaInfo: MediaInfoService,
    private readonly cleanup: StorageCleanupService,
  ) {}

  @Get()
  list(@ZodQuery(listArtifactsQuerySchema) query: ListArtifactsQuery) {
    return this.artifacts.list(query);
  }

  /**
   * The one way bytes enter storage without a job having produced them.
   *
   * Multipart is parsed on this route only — see `upload.ts`. Declared before
   * `:id`, or the param route swallows it.
   */
  @Post('upload')
  async upload(@Req() req: Request, @CurrentUser() user?: AuthenticatedUser) {
    const actor = describeActor(user);
    const part = await readUploadPart(req, UPLOAD_MAX_BYTES);
    return this.artifacts.upload(part, actor, UPLOAD_MAX_BYTES);
  }

  // Declared before `:id`, or the param route swallows it.
  @Post('bulk-delete')
  removeMany(
    @ZodBody(bulkDeleteArtifactsSchema) body: BulkDeleteArtifactsInput,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.artifacts.removeMany(body.ids, describeActor(user));
  }

  @Post('keep')
  keep(@ZodBody(keepArtifactsSchema) body: KeepArtifactsInput, @CurrentUser() user?: AuthenticatedUser) {
    return this.artifacts.keep(body.ids, body.kept, describeActor(user));
  }

  /**
   * Settings → Storage → Clean up. Preview says what would go and how many
   * bytes it frees; the purge takes the same filter. The same two-step as
   * `POST /jobs/purge`, because nobody has seen the rows.
   */
  @Post('cleanup/preview')
  cleanupPreview(@ZodBody(storageCleanupSchema) body: StorageCleanupInput) {
    return this.cleanup.preview(body);
  }

  @Post('cleanup')
  cleanupPurge(@ZodBody(storageCleanupSchema) body: StorageCleanupInput, @CurrentUser() user?: AuthenticatedUser) {
    describeActor(user);
    return this.cleanup.purge(body);
  }

  @Get(':id')
  findOne(@ZodParam('id', artifactIdSchema) id: string) {
    return this.artifacts.findOne(id);
  }

  @Post(':id/refresh')
  refresh(@ZodParam('id', artifactIdSchema) id: string) {
    return this.artifacts.refresh(id);
  }

  @Patch(':id')
  rename(
    @ZodParam('id', artifactIdSchema) id: string,
    @ZodBody(renameArtifactSchema) body: RenameArtifactInput,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.artifacts.rename(id, body.filename, describeActor(user));
  }

  @Delete(':id')
  remove(@ZodParam('id', artifactIdSchema) id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.artifacts.remove(id, describeActor(user));
  }

  /**
   * Headers without the bytes, so a previewer can learn a file's real size and
   * entity tag before deciding whether to fetch it.
   */
  @Head(':id/content')
  async describeContent(
    @ZodParam('id', artifactIdSchema) id: string,
    @Query('download') download: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const meta = await this.artifacts.openContent(id);
    const disposition = download === '1' ? 'attachment' : 'inline';

    applyCommonHeaders(res, {
      id,
      ...meta,
      disposition,
    });
    res.setHeader('Content-Length', String(meta.size));
    res.status(200).end();
  }

  /**
   * Streams artifact bytes.
   *
   * Range support is what lets a video seek without refetching from byte zero,
   * and what caps a text preview at its first page. `nosniff` plus a sandbox
   * CSP inline, and a forced `application/octet-stream` on download, are what
   * keep a stored `text/html` or `image/svg+xml` artifact from executing on the
   * API's own origin.
   */
  /**
   * A poster frame for a video, made on first request and kept beside the
   * file. 404 for anything that is not a ready video, so the Files page can
   * fall back to its glyph by the image failing to load.
   */
  @Get(':id/poster')
  async poster(@ZodParam('id', artifactIdSchema) id: string, @Res() res: Response): Promise<void> {
    const poster = await this.posters.open(id);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    if (poster.size !== null) res.setHeader('Content-Length', String(poster.size));
    if (Buffer.isBuffer(poster.body)) {
      res.end(poster.body);
      return;
    }
    poster.body.pipe(res);
  }

  /** Length, size and streams of a video, audio or image — the editor's placement data (docs/editor.md). */
  @Get(':id/probe')
  async probe(@ZodParam('id', artifactIdSchema) id: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return this.mediaInfo.probe(id);
  }

  /** Peak magnitudes for a timeline clip's waveform; empty for a video with no sound. */
  @Get(':id/waveform')
  async waveform(@ZodParam('id', artifactIdSchema) id: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return this.mediaInfo.waveform(id);
  }

  /** `frames` thumbnails in one JPEG strip, for a timeline clip. */
  @Get(':id/filmstrip')
  async filmstrip(
    @ZodParam('id', artifactIdSchema) id: string,
    @Query('frames') frames: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const bytes = await this.mediaInfo.filmstrip(id, Number(frames) || 10);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Length', String(bytes.length));
    res.end(bytes);
  }

  @Get(':id/content')
  async content(
    @ZodParam('id', artifactIdSchema) id: string,
    @Query('download') download: string | undefined,
    @Headers('range') rangeHeader: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.serve(id, download === '1' ? 'attachment' : 'inline', { rangeHeader, ifNoneMatch, req, res });
  }

  /**
   * The same bytes, for a link the worker signed (`ctx.shareArtifact`).
   *
   * Public by design and the only unauthenticated read of an artifact: a
   * provider that will only fetch — Instagram Login's Reels API — has no
   * session to present. What stands in for one is an HMAC over the id and
   * an expiry under the worker/API shared token, checked in constant time;
   * an expired or altered link is a 404, indistinguishable from no artifact.
   * Served as an attachment with the same range support as `/content`, since
   * a video fetcher asks for ranges.
   */
  @Public()
  @Get(':id/shared')
  async shared(
    @ZodParam('id', artifactIdSchema) id: string,
    @Query('exp') exp: string | undefined,
    @Query('sig') sig: string | undefined,
    @Query('view') view: string | undefined,
    @Headers('range') rangeHeader: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const secret = internalTokenOf(process.env);
    if (!secret || !exp || !sig || !verifyShare({ id, exp: Number(exp), sig }, secret)) {
      res.status(404).json({ statusCode: 404, message: 'Not found' });
      return;
    }
    // `attachment` by default: Instagram's fetcher wants a file, and that is
    // the route's first caller. `?view=1` is the approval card's Watch link —
    // a phone tapping it should get a player, not a download prompt.
    //
    // Honoured only for a type a phone plays (`inlineSafeForSharing`). This
    // route has no session, so a leaked link is an anonymous visitor on the
    // API's origin, and serving a stored `text/html` or SVG inline to one
    // would run it as script there. Anything not on that list downloads as
    // before whatever the query says. The signature does not cover `view`,
    // deliberately: it changes how the same bytes are shown, never which.
    await this.serve(id, view === '1' ? 'inline-if-safe' : 'attachment', { rangeHeader, ifNoneMatch, req, res });
  }

  private async serve(
    id: string,
    /**
     * `inline-if-safe` is the anonymous share link's "please play this": it
     * becomes `inline` only for a type a phone plays, and `attachment` for
     * everything else. The signed-in `/content` route asks for `inline`
     * outright, as it always has.
     */
    requested: 'inline' | 'attachment' | 'inline-if-safe',
    { rangeHeader, ifNoneMatch, req, res }: {
      rangeHeader: string | undefined;
      ifNoneMatch: string | undefined;
      req: Request;
      res: Response;
    },
  ): Promise<void> {
    // One lookup for the whole request: the handle carries the metadata that
    // decides the range and the conditional, and opens the bytes only if it
    // turns out they are needed.
    const content = await this.artifacts.openContent(id);
    const meta = content;
    const disposition: 'inline' | 'attachment' =
      requested === 'inline-if-safe' ? (inlineSafeForSharing(meta.mimeType) ? 'inline' : 'attachment') : requested;
    const etag = etagFor(id, meta.size, meta.modifiedAt);

    // The client already holds this exact entity.
    if (isFresh(ifNoneMatch, etag)) {
      applyCommonHeaders(res, { id, ...meta, disposition });
      res.status(304).end();
      return;
    }

    const range = parseRange(rangeHeader, meta.size);
    if (range.kind === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${meta.size}`);
      res.status(416).end();
      return;
    }

    const slice = range.kind === 'partial' ? range.range : undefined;
    const stream = await content.open(slice);

    applyCommonHeaders(res, { id, ...meta, disposition });

    if (slice) {
      res.setHeader('Content-Range', `bytes ${slice.start}-${slice.end}/${meta.size}`);
      res.setHeader('Content-Length', String(slice.end - slice.start + 1));
      res.status(206);
    } else {
      res.setHeader('Content-Length', String(meta.size));
      res.status(200);
    }

    // A client that walks away mid-download must not leave the descriptor open.
    req.on('close', () => stream.destroy());
    stream.on('error', (cause: Error) => {
      // Headers are already sent, so there is no status left to change; the
      // only honest move is to break the response rather than hang it.
      res.destroy(cause);
    });

    stream.pipe(res);
  }
}

interface CommonHeaderInput {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  modifiedAt: Date;
  disposition: 'inline' | 'attachment';
}

function applyCommonHeaders(res: Response, input: CommonHeaderInput): void {
  res.setHeader('Content-Type', contentTypeFor(input.mimeType, input.disposition));
  res.setHeader('Content-Disposition', contentDisposition(input.disposition, input.filename));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etagFor(input.id, input.size, input.modifiedAt));
  res.setHeader('Last-Modified', input.modifiedAt.toUTCString());
  res.setHeader('Cache-Control', IMMUTABLE_CACHE);
  // Never let the browser second-guess the type it was given.
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (input.disposition === 'inline') {
    // An artifact rendered inline is untrusted content on a trusted origin.
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  }
}

/**
 * How the actor is named in the audit line. JobEvent has no actor column, so
 * this string is the whole of the attribution.
 */
function describeActor(user: AuthenticatedUser | undefined): string {
  if (!user) throw new UnauthorizedException();
  return `${user.email} (${user.via})`;
}
