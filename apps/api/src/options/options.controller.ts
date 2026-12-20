import { Controller, Get, NotFoundException, Param, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import { LabSettingsService } from '../settings/lab-settings.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import {
  isDynamicOptionSet,
  optionSetNames,
  resolveOptions,
  type Option,
  type OptionParams,
  type OptionSetDeps,
} from './option-sets.js';

/**
 * The option sets behind searchable selects in the run form and the node
 * inspector. Behind the global AuthGuard like everything else — these are not
 * secret, but there is no reason for an unauthenticated route to exist.
 */
@ApiTags('options')
@Controller('options')
export class OptionsController {
  /**
   * The same guarded client the worker gives every tool.
   *
   * A model list is fetched from a URL this process chose, not one a user
   * supplied, so SSRF is not the pressing risk here — but there is no reason
   * for the API to hold a second, unguarded HTTP stack, and the size cap and
   * timeout are worth having on any outbound call.
   */
  private readonly http = new GuardedHttpClient({ policy: loadSsrfPolicy() });

  constructor(
    private readonly credentials: CredentialsService,
    private readonly lab: LabSettingsService,
  ) {}

  @Get()
  list() {
    return { sets: optionSetNames() };
  }

  @Get(':name')
  async get(
    @Param('name') name: string,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ options: Option[]; notice?: string }> {
    const { q, ...params } = query;

    const result = await resolveOptions(name, params as OptionParams, this.deps());
    if (!result) throw new NotFoundException(`No option set "${name}"`);

    // Per set, not per route. A static set is derived from ICU data that
    // cannot change while the process lives and may be held for the session; a
    // provider's model list is a live fact about an account, and the same
    // header on both would pin a stale model list into the browser for an hour.
    response.setHeader(
      'Cache-Control',
      isDynamicOptionSet(name) ? 'no-store' : 'private, max-age=3600',
    );

    if (!q?.trim()) return result;

    // Filtered server-side as well as client-side so a set too large to ship
    // whole can use the same contract later without it changing.
    const needle = q.trim().toLowerCase();
    return {
      ...result,
      options: result.options.filter(
        (option) =>
          option.label.toLowerCase().includes(needle) ||
          option.value.toLowerCase().includes(needle),
      ),
    };
  }

  private deps(): OptionSetDeps {
    return {
      http: this.http,
      resolveCredential: (id) => this.credentials.resolve(id),
      listCredentials: (type) => this.credentials.idsOfType(type),
      listPlaces: async () => (await this.lab.get()).places,
    };
  }
}