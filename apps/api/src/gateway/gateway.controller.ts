import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { BadRequestException, Controller, Delete, Get, Header, NotFoundException, Param, Patch, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { addGatewayChannelsSchema, checkGatewayAccountSchema, clearMissingSchema, createGatewayChannelSchema, type AddGatewayChannels, type CreateGatewayChannel, openGatewaySessionSchema, renameGatewayAccountSchema, setGatewayAccountAutoSchema, type GatewayProvider, type OpenGatewaySessionInput } from '@homelab/shared';
import { z } from 'zod';
import { Public } from '../auth/public.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { ZodBody, ZodParam } from '../common/zod-validation.pipe.js';
import { GatewayService } from './gateway.service.js';
import { vncTickets } from './vnc-tickets.js';

const idSchema = z.string().min(1).max(64);
/** A profile directory name — the gateway's own rule. */
const accountIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
/** Which "Create your own" card to capture — position, not identity; see `GatewayService.captureInspiration`. */
// eslint-disable-next-line no-useless-assignment -- read inside a parameter decorator, which the rule cannot see
const captureInspirationSchema = z.object({ index: z.coerce.number().int().min(0).default(0) });

/**
 * Settings → Gateway. Behind the global AuthGuard like everything else, with
 * two deliberate exceptions: the exporter script (code the operator is about
 * to run and can read; it holds no secret) and the import itself, whose
 * one-time token *is* its authentication — the desktop that runs the
 * one-liner has no session cookie.
 */
@ApiTags('gateway')
@Controller('gateway')
export class GatewayController {
  constructor(private readonly gateway: GatewayService) {}

  /** The gateway the operator should start with. */
  @Get('default')
  async defaultCredential(): Promise<{ credentialId: string | null }> {
    return { credentialId: await this.gateway.defaultCredentialId() };
  }

  @Public()
  @Get('exporter.py')
  @Header('Content-Type', 'text/x-python; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async exporter(): Promise<string> {
    return readFile(fileURLToPath(new URL('../../src/gateway/exporter.py', import.meta.url)), 'utf8');
  }

  @Public()
  @Post('import')
  async importBundle(@Req() req: Request, @Query('token') token?: string, @Query('replace_all') replaceAll?: string) {
    const grant = await this.gateway.consumeImportToken(token ?? '');
    if (!grant) throw new UnauthorizedException('This import link has expired or was already used. Make a new one in Settings → Gateway.');
    const type = req.headers['content-type'] ?? '';
    if (!type.startsWith('application/gzip') && !type.startsWith('application/x-gzip') && !type.startsWith('application/octet-stream')) {
      throw new BadRequestException('Send the bundle as the request body with Content-Type: application/gzip.');
    }
    return this.gateway.forwardImport(grant.credentialId, req, replaceAll === 'true');
  }

  @Get(':credentialId/accounts')
  accounts(@ZodParam('credentialId', idSchema) credentialId: string) {
    return this.gateway.accounts(credentialId);
  }

  /**
   * A one-time, 60-second ticket for this sign-in session's viewer — for the
   * phone, whose WebView cannot send the login header on a socket.
   */
  @Post(':credentialId/sessions/:id/ticket')
  async ticket(@ZodParam('credentialId', idSchema) credentialId: string, @Param('id') sessionId: string, @CurrentUser() user?: AuthenticatedUser) {
    if (!user) throw new UnauthorizedException();
    // Only for the sign-in session that is actually open on this gateway: a
    // ticket names a live display, never a guessed or finished one.
    if (!(await this.gateway.vncTarget(credentialId, sessionId))) throw new NotFoundException('No such sign-in session is open');
    const { ticket, expiresAt } = vncTickets.mint(credentialId, sessionId, user.id);
    return { ticket, expiresAt, path: `/gateway/${credentialId}/sessions/${sessionId}/vnc?ticket=${ticket}` };
  }

  /**
   * Every gateway account's standing — signed out, flagged, cooling, ready —
   * and the fix for each (docs/flow-accounts.md, One status). The Overview,
   * Settings → Gateway and the phone read this one route.
   */
  @Get('account-status')
  accountStatus(@Query('fresh') fresh?: string) {
    return this.gateway.accountStatus(fresh === '1' || fresh === 'true');
  }

  /** The nightly account check's latest answer for every account, and when it last ran. */
  @Get('account-checks')
  accountChecks() {
    return this.gateway.accountChecks();
  }

  /** Every YouTube channel and Facebook Page the signed-in profiles can post to. */
  @Get(':credentialId/channels')
  channels(@ZodParam('credentialId', idSchema) credentialId: string) {
    return this.gateway.channels(credentialId);
  }

  /** A channel credential (youtube-studio / facebook-studio) for each picked channel. */
  @Post(':credentialId/channels')
  addChannels(@ZodBody(addGatewayChannelsSchema) body: AddGatewayChannels, @CurrentUser() user?: AuthenticatedUser) {
    return this.gateway.addChannels(body, user?.id);
  }

  /**
   * Creates a brand-new channel/Page inside an already-connected gateway
   * account. Answers whatever the gateway's own create route answers —
   * today that is "not yet built" (`501`/`502`), until a live discovery
   * pass against Studio/Business Suite's creation flow exists.
   */
  @Post(':credentialId/channels/create')
  createChannel(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @ZodBody(createGatewayChannelSchema) body: CreateGatewayChannel,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.gateway.createChannel(credentialId, body, user?.id);
  }

  /** Flow's accounts: ready, resting, flagged (until when), clips today. */
  @Get(':credentialId/flow-limits')
  flowLimits(@ZodParam('credentialId', idSchema) credentialId: string) {
    return this.gateway.flowLimits(credentialId);
  }

  /** Forget that an account cannot make `kind` (its image or music tool did not run) — the operator fixed it. */
  @Post(':credentialId/accounts/:accountId/capable')
  capable(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @Param('accountId') accountId: string,
    @ZodBody(clearMissingSchema) body: z.infer<typeof clearMissingSchema>,
  ) {
    return this.gateway.capable(credentialId, accountId, body.provider, body.kind);
  }

  /** Clear a flag on an account before its bench ends — after signing it in again. */
  @Post(':credentialId/accounts/:accountId/unflag')
  unflag(@ZodParam('credentialId', idSchema) credentialId: string, @Param('accountId') accountId: string) {
    return this.gateway.unflag(credentialId, accountId);
  }

  /**
   * Actually try every account. `GET accounts` above is a cached read — the
   * gateway builds it without doing any work — so it is the only route that
   * can say which account is really signed out.
   */
  @Post(':credentialId/verify')
  startVerify(@ZodParam('credentialId', idSchema) credentialId: string) {
    return this.gateway.startVerify(credentialId);
  }

  @Get(':credentialId/verify/:passId')
  readVerify(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @ZodParam('passId', idSchema) passId: string,
  ) {
    return this.gateway.readVerify(credentialId, passId);
  }

  @Delete(':credentialId/verify/:passId')
  stopVerify(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @ZodParam('passId', idSchema) passId: string,
  ) {
    return this.gateway.stopVerify(credentialId, passId);
  }

  @Post(':credentialId/import-tokens')
  importToken(@ZodParam('credentialId', idSchema) credentialId: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.gateway.mintImportToken(credentialId, user?.id ?? 'unknown');
  }

  /** Try one account now and record what it found — after a sign-in, say. */
  @Post(':credentialId/accounts/:accountId/check')
  checkAccount(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @ZodParam('accountId', accountIdSchema) accountId: string,
    @ZodBody(checkGatewayAccountSchema) body: { provider: GatewayProvider },
  ) {
    return this.gateway.checkAccount(credentialId, body.provider, accountId);
  }

  /** One account's Auto switch for the automatic checks; null follows its provider's. */
  @Patch(':credentialId/accounts/:accountId/recovery')
  setAccountAuto(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @ZodParam('accountId', accountIdSchema) accountId: string,
    @ZodBody(setGatewayAccountAutoSchema) body: { provider: GatewayProvider; auto: boolean | null },
  ) {
    return this.gateway.setAccountAuto(credentialId, accountId, body.provider, body.auto);
  }

  /** Whether Restart can reach this gateway: only the container beside the API. */
  @Get(':credentialId/restartable')
  restartable(@ZodParam('credentialId', idSchema) credentialId: string) {
    return this.gateway.restartable(credentialId);
  }

  /** Restart the gateway container, through the housekeeper. */
  @Post(':credentialId/restart')
  restart(@ZodParam('credentialId', idSchema) credentialId: string) {
    return this.gateway.restart(credentialId);
  }

  /** Name an account, or clear the name with an empty one. */
  @Patch(':credentialId/accounts/:accountId')
  renameAccount(
    @Param('credentialId') credentialId: string,
    @Param('accountId') accountId: string,
    @ZodBody(renameGatewayAccountSchema) body: { label: string },
  ) {
    return this.gateway.renameAccount(credentialId, accountId, body.label);
  }

  /** Sign one account out of one provider; the profile stays for the others. */
  @Post(':credentialId/accounts/:accountId/sign-out')
  signOut(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @Param('accountId') accountId: string,
    @ZodBody(checkGatewayAccountSchema) body: { provider: GatewayProvider },
  ) {
    return this.gateway.signOut(credentialId, accountId, body.provider);
  }

  /** Delete an imported profile. Irreversible: the cookies go with it. */
  @Delete(':credentialId/accounts/:accountId')
  forgetAccount(
    @Param('credentialId') credentialId: string,
    @Param('accountId') accountId: string,
  ) {
    return this.gateway.forgetAccount(credentialId, accountId);
  }

  @Post(':credentialId/sessions')
  openSession(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @ZodBody(openGatewaySessionSchema) body: OpenGatewaySessionInput,
  ) {
    return this.gateway.openSession(credentialId, body);
  }

  @Get(':credentialId/sessions/current')
  async currentSession(@ZodParam('credentialId', idSchema) credentialId: string) {
    return { session: await this.gateway.currentSession(credentialId) };
  }

  @Post(':credentialId/sessions/:id/extend')
  extend(@ZodParam('credentialId', idSchema) credentialId: string, @Param('id') id: string) {
    if (!idSchema.safeParse(id).success) throw new NotFoundException('No such session');
    return this.gateway.extendSession(credentialId, id);
  }

  @Post(':credentialId/sessions/:id/finish')
  finish(@ZodParam('credentialId', idSchema) credentialId: string, @Param('id') id: string) {
    if (!idSchema.safeParse(id).success) throw new NotFoundException('No such session');
    return this.gateway.finishSession(credentialId, id);
  }

  /**
   * The operator counted a card's position while browsing "Browse
   * Inspiration" live; this drives a separate, automated pass to open and
   * capture that same card. Not synchronized with the live noVNC view — see
   * `GatewayService.captureInspiration`'s docstring for why that is not
   * possible today.
   */
  @Post(':credentialId/tiktok-ads/inspiration/capture')
  captureInspiration(
    @ZodParam('credentialId', idSchema) credentialId: string,
    @ZodBody(captureInspirationSchema) body: { index: number },
  ) {
    return this.gateway.captureInspiration(credentialId, body.index);
  }
}
