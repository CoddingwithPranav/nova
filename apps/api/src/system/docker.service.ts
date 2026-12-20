import { HttpException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DockerPruneResult, DockerUsage } from '@homelab/shared';
import { internalTokenOf } from '../auth/internal-token.js';

/**
 * What Docker is holding, and the one safe way to get some of it back.
 *
 * The API does not hold the Docker socket — a container that does can do
 * anything to the host, and this one already holds the credential vault's
 * key. It asks the **housekeeper** instead (`docker/housekeeper/server.mjs`),
 * whose whole vocabulary is "usage" and "prune build cache and dangling
 * images". Absent (a laptop, or a lab whose compose file predates it) is not
 * an error: the panel simply does not show the card.
 */
@Injectable()
export class DockerService {
  private readonly log = new Logger(DockerService.name);

  private get baseUrl(): string | null {
    const url = (process.env['HOUSEKEEPER_URL'] ?? '').trim().replace(/\/+$/, '');
    return url || null;
  }

  get configured(): boolean {
    return this.baseUrl !== null;
  }

  usage(): Promise<DockerUsage> {
    return this.call<DockerUsage>('GET', '/usage', 20_000);
  }

  async prune(): Promise<DockerPruneResult> {
    const result = await this.call<DockerPruneResult>('POST', '/prune', 300_000);
    this.log.log(`Docker reclaim freed ${Math.round(result.freed / 1024 / 1024)} MB`);
    return result;
  }

  /**
   * Restart the gateway container beside the housekeeper — running or not.
   * The housekeeper picks the container itself; nothing here names one.
   */
  async restartGateway(): Promise<{ restarted: string; at: string }> {
    const result = await this.call<{ restarted: string; at: string }>('POST', '/restart/gateway', 60_000);
    this.log.log(`Restarted ${result.restarted} for the operator`);
    return result;
  }

  private async call<T>(method: 'GET' | 'POST', path: string, timeoutMs: number): Promise<T> {
    const base = this.baseUrl;
    if (!base) throw new ServiceUnavailableException('No housekeeper is configured, so Docker cannot be read from here.');
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${internalTokenOf(process.env) ?? ''}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new ServiceUnavailableException(`The housekeeper did not answer: ${(cause as Error).message}`);
    }
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    if (!response.ok) {
      const message = body.message ?? `The housekeeper answered ${response.status}.`;
      // A refusal (a second press too soon, no gateway found) is the answer
      // to relay; anything else is the housekeeper being unwell.
      if (response.status === 429 || response.status === 404) throw new HttpException(message, response.status);
      throw new ServiceUnavailableException(message);
    }
    return body as T;
  }
}
